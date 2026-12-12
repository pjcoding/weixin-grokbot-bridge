import {ATTACHMENT_TTL_MS,MAX_INBOUND_ATTACHMENTS,downloadAttachment,type MediaReference} from './image-inbound';
import {decodeOutboundImage,MAX_IMAGE_BYTES} from './image-outbound';
import {decodeOutboundFile,MAX_FILE_BYTES} from './file-outbound';
import { EventStore } from './event-store';
import {sha256,type OAuthGrant} from './oauth-crypto';
import type { EventSubscribeParams, EventUnsubscribeParams } from './events';
import { DurableObject } from 'cloudflare:workers';
import { WeixinClient, WeixinError, validateWeixinBaseUrl } from './weixin';
import {CREATE_GROK_OUTBOX,GROK_MAX_ATTEMPTS,GROK_RETENTION_MS,backoffMs,grokWebhookConfig,messageBody,postGrok,testBody} from './grok-webhook';

type Binding = { token:string; baseUrl:string; owner:string; generation:string; cursor:string };
type Login = { id:string; qrcode?:string; expires:number };
type Row = { id:string; sender:string; text:string; context:string; state:string; reply:string|null; client_id:string|null; created:number };
const CREATE_MESSAGES = 'CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY,sender TEXT,text TEXT,context TEXT,state TEXT,reply TEXT,client_id TEXT,created INTEGER)';
const CREATE_ATTACHMENTS = 'CREATE TABLE IF NOT EXISTS attachments (message_id TEXT PRIMARY KEY, entries TEXT NOT NULL, expires INTEGER NOT NULL)';
const CREATE_REPLY_DIGESTS = 'CREATE TABLE IF NOT EXISTS reply_digests (message_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(message_id,digest))';
const PUSH_CONTEXT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PUSH_RECORD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const CREATE_PUSHES = 'CREATE TABLE IF NOT EXISTS pushes (id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL, client_id TEXT NOT NULL, created INTEGER NOT NULL)';
export class WeixinAccount extends DurableObject<Env> {
 constructor(ctx:DurableObjectState, env:Env) {
  super(ctx,env);
  ctx.storage.sql.exec(CREATE_MESSAGES);
  ctx.storage.sql.exec(CREATE_PUSHES);
  ctx.storage.sql.exec(CREATE_REPLY_DIGESTS);
  ctx.storage.sql.exec(CREATE_ATTACHMENTS);
  ctx.storage.sql.exec(CREATE_GROK_OUTBOX);
 }
 private events() { return new EventStore(this.ctx,(this.env.CALLBACK_HOSTS ?? '').split(',').map(x=>x.trim()).filter(Boolean)); }
 async subscribe(params:EventSubscribeParams,oauthGrant?:string) { return this.events().subscribe(params,oauthGrant); }
 async setOAuthGrant(grant:OAuthGrant|null) {
  return this.ctx.blockConcurrencyWhile(async()=>{
   const old=await this.ctx.storage.get<OAuthGrant|null>('oauthGrant');
   if(grant && old?.id===grant.id)return;
   this.events();
   this.ctx.storage.transactionSync(()=>{
    this.ctx.storage.sql.exec('DELETE FROM subscriptions');
    this.ctx.storage.sql.exec('DELETE FROM outbox');
    this.ctx.storage.sql.exec('DELETE FROM event_revisions');
   });
   await this.ctx.storage.put('oauthGrant',grant);
   const binding=await this.ctx.storage.get<Binding>('binding');
   if(binding){
    await this.ctx.storage.put('binding',{...binding,generation:crypto.randomUUID()});
    await this.ctx.storage.setAlarm(Date.now()+1000);
   }
  });
 }
 async unsubscribe(params:EventUnsubscribeParams) { return this.events().unsubscribe(params); }
 async startLogin() {
  // Reserve before network I/O. A second request must not replace an in-flight QR.
  const id=crypto.randomUUID();
  const reservationError=await this.ctx.blockConcurrencyWhile(async()=>{
   if(await this.ctx.storage.get('binding'))return 'Disconnect before rebinding';
   const existing=await this.ctx.storage.get<Login>('login');
   if(existing && existing.expires>Date.now())return 'Login already pending; check its status or disconnect first';
   await this.ctx.storage.put('login',{id,expires:Date.now()+300000} satisfies Login);
   return null;
  });
  if(reservationError)throw new Error(reservationError);
  try {
   const result=await new WeixinClient().createLogin();
   const committed=await this.ctx.blockConcurrencyWhile(async()=>{
    const current=await this.ctx.storage.get<Login>('login');
    if(current?.id!==id || current.expires<Date.now())return null;
    await this.ctx.storage.put('login',{...current,qrcode:result.qrcode});
    return {qrcode_img_content:result.qrcode_img_content};
   });
   if(!committed)throw new Error('Login cancelled or expired');
   return committed;
  }catch(error){
   await this.ctx.blockConcurrencyWhile(async()=>{
    if((await this.ctx.storage.get<Login>('login'))?.id===id)await this.ctx.storage.delete('login');
   });
   throw error;
  }
 }
 async pollLogin() {
  const login=await this.ctx.storage.get<Login>('login');
  if(!login || login.expires<Date.now())return {status:'expired'};
  if(!login.qrcode)return {status:'preparing'};
  const result=await new WeixinClient().pollLogin(login.qrcode);
  if(result.status==='confirmed' && (!result.bot_token || !result.ilink_user_id))throw new Error('Incomplete login response');
  const baseUrl=result.status==='confirmed'?validateWeixinBaseUrl(result.baseurl ?? 'https://ilinkai.weixin.qq.com'):undefined;
  return this.ctx.blockConcurrencyWhile(async()=>{
   const current=await this.ctx.storage.get<Login>('login');
   if(current?.id!==login.id || current.expires<Date.now())return {status:'cancelled'};
   if(result.status==='confirmed'){
    if(await this.ctx.storage.get('binding'))return {status:'cancelled'};
    const binding:Binding={token:result.bot_token!,owner:result.ilink_user_id!,baseUrl:baseUrl!,generation:crypto.randomUUID(),cursor:''};
    await this.ctx.storage.put('binding',binding);
    await this.ctx.storage.delete('login');
    await this.ctx.storage.setAlarm(Date.now()+1000);
   }
   return {status:result.status};
  });
 }
 async recordCallbackAttempt(hostname:string) {
  // Never accept a URL, path, query, port, or signing material into diagnostics.
  const safe=hostname.length<=253 && hostname.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  await this.ctx.storage.put('lastCallbackAttempt',{hostname:safe?hostname:null,at:new Date().toISOString()});
 }
 async getCallbackDiagnostics() {
  const messageCounts={pending:0,sending:0,sent:0,uncertain:0};
  for(const row of this.ctx.storage.sql.exec<{state:string;n:number}>('SELECT state,COUNT(*) AS n FROM messages GROUP BY state').toArray()){
   if(Object.hasOwn(messageCounts,row.state))messageCounts[row.state as keyof typeof messageCounts]=row.n;
  }
  return {accountCodeRevision:'message-diagnostics-v3',lastCallbackAttempt:await this.ctx.storage.get('lastCallbackAttempt')??null,messageCounts,lastNonEmptyBatch:await this.ctx.storage.get('lastNonEmptyBatch')??null};
 }
 async status(includeDiagnostics=false) {
  const b=await this.ctx.storage.get<Binding>('binding');
  return {...(includeDiagnostics?{lastCallbackAttempt:await this.ctx.storage.get('lastCallbackAttempt')??null}:{}),...await this.events().summary(),connected:!!b,multiReply:true,...this.grokSummary(),imageReply:true,fileReply:true,fileMaxBytes:MAX_FILE_BYTES,mediaInbox:true,imageMaxBytes:MAX_IMAGE_BYTES,pending:this.ctx.storage.sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM messages WHERE state='pending'").one().n,lastPoll:await this.ctx.storage.get('lastPoll') ?? null,lastError:await this.ctx.storage.get('lastError') ?? null};
 }
 async alarm() {
  const grant=await this.ctx.storage.get<OAuthGrant>('oauthGrant');
  if(grant && (grant.expires<=Date.now() || grant.ownerHash!==await sha256(this.env.BRIDGE_TOKEN ?? '')))await this.setOAuthGrant(null);
  const b=await this.ctx.blockConcurrencyWhile(async()=>{
   const binding=await this.ctx.storage.get<Binding>('binding');
   if(binding)await this.ctx.storage.setAlarm(Date.now()+45000);
   return binding;
  });
  if(!b)return;
  let delay=1000;
  try {
   const updates=await new WeixinClient({token:b.token,baseUrl:b.baseUrl,timeoutMs:25000}).getUpdates(b.cursor);
   await this.ctx.blockConcurrencyWhile(async()=>{
    const active=await this.ctx.storage.get<Binding>('binding');
    if(active?.generation!==b.generation)return;
    // Storage writes and validation are gated together; disconnect cannot interleave
    // between validating this binding and committing a cursor from its network call.
    const events=this.events();
    const grok=grokWebhookConfig(this.env);
    const batch={at:new Date().toISOString(),total:updates.msgs.length,accepted:0,inserted:0,duplicates:0,skipped:{type:0,owner:0,id:0,context:0,no_text:0}};
    this.ctx.storage.transactionSync(()=>{
     for(const msg of updates.msgs){
      if(msg.message_type!==1){batch.skipped.type++;continue;}
      if(msg.from_user_id!==b.owner){batch.skipped.owner++;continue;}
      if(!msg.message_id){batch.skipped.id++;continue;}
      const items=msg.item_list??[];
      const attachments=items.flatMap(i=>i.attachment?[i.attachment]:[]).slice(0,MAX_INBOUND_ATTACHMENTS);
      const text=items.filter(i=>i.type===1).map(i=>i.text_item?.text??'').join('\n');
      if(!msg.context_token&&!attachments.length){batch.skipped.context++;continue;}
      if(!text.trim()&&!attachments.length){batch.skipped.no_text++;continue;}
      const label=attachments.length?'[微信附件：'+attachments.map(i=>i.kind==='image'?'图片':'文件').join('、')+']':'';
      const visible=(attachments.length?(text.trim()?text.slice(0,15900)+'\n'+label:label):text.slice(0,16000));
      batch.accepted++;
      const now=Date.now();
      const inserted=this.ctx.storage.sql.exec("INSERT OR IGNORE INTO messages VALUES(?,?,?,?,'pending',NULL,NULL,?) RETURNING id",msg.message_id,msg.from_user_id,visible,msg.context_token??'',now).toArray();
      if(inserted.length){
       batch.inserted++;
       if(attachments.length)this.ctx.storage.sql.exec('INSERT INTO attachments VALUES (?,?,?)',msg.message_id,JSON.stringify(attachments),now+ATTACHMENT_TTL_MS);
       events.enqueue({messageId:msg.message_id,senderId:msg.from_user_id,text:visible},now);
       // Only bound-owner messages reach this point. The webhook is queued durably here and
       // delivered after the poll commits, so a failing endpoint can never block ingestion.
       if(grok)this.ctx.storage.sql.exec('INSERT OR IGNORE INTO grok_outbox VALUES(?,?,0,?,?)',msg.message_id,messageBody({messageId:msg.message_id,text:visible,attachments,createdAt:now}),now,now);
      }else batch.duplicates++;
     }
     // Never delete an uncertain/sending outcome automatically: doing so would
     // remove the only durable evidence preventing a duplicate reply after replay.
     this.ctx.storage.sql.exec("DELETE FROM messages WHERE created < ? AND state='pending'",Date.now()-86400000);
     this.ctx.storage.sql.exec('DELETE FROM attachments WHERE expires <= ?',Date.now());
     this.ctx.storage.sql.exec('DELETE FROM grok_outbox WHERE created < ?',Date.now()-GROK_RETENTION_MS);
    });
    if(batch.total>0)await this.ctx.storage.put('lastNonEmptyBatch',batch);
    await this.ctx.storage.put('binding',{...active,cursor:updates.get_updates_buf});
    await this.ctx.storage.put('lastPoll',Date.now());await this.ctx.storage.delete('lastError');
   });
  }catch(error){
   if(!(error instanceof WeixinError && error.code==='timeout')){
    delay=30000;
    await this.ctx.blockConcurrencyWhile(async()=>{
     if((await this.ctx.storage.get<Binding>('binding'))?.generation===b.generation)
      await this.ctx.storage.put('lastError',error instanceof WeixinError ? error.code : 'poll_failed');
    });
   }
  }finally{
   if((await this.ctx.storage.get<Binding>('binding'))?.generation===b.generation)await this.events().flush();
   try{if((await this.ctx.storage.get<Binding>('binding'))?.generation===b.generation)await this.flushGrok(b.generation);}catch{/* Webhook trouble must never affect polling. */}
   await this.ctx.blockConcurrencyWhile(async()=>{
    if((await this.ctx.storage.get<Binding>('binding'))?.generation===b.generation)
     await this.ctx.storage.setAlarm(Date.now()+delay);
   });
  }
 }
 private grokSummary() {
  const sql=this.ctx.storage.sql;
  const n=(where:string)=>sql.exec<{n:number}>('SELECT COUNT(*) AS n FROM grok_outbox WHERE '+where,GROK_MAX_ATTEMPTS).one().n;
  return {grokWebhookConfigured:grokWebhookConfig(this.env)!==null,grokWebhookPending:n('attempts<?'),grokWebhookFailed:n('attempts>=?')};
 }
 /** At-least-once delivery, bounded exponential backoff; the receiver must dedupe on messageId. */
 private async flushGrok(generation:string) {
  const cfg=grokWebhookConfig(this.env);if(!cfg)return;
  for(let count=0;count<3;count++){
   const row=this.ctx.storage.sql.exec<{id:string;body:string;attempts:number}>(
    'SELECT id,body,attempts FROM grok_outbox WHERE next<=? AND attempts<? ORDER BY created LIMIT 1',Date.now(),GROK_MAX_ATTEMPTS).toArray()[0];
   if(!row)return;
   // Count the attempt before any I/O so a crash cannot create an unbounded retry loop.
   this.ctx.storage.sql.exec('UPDATE grok_outbox SET attempts=attempts+1,next=? WHERE id=?',Date.now()+60_000,row.id);
   const result=await postGrok(cfg,row.id,row.body);
   if((await this.ctx.storage.get<Binding>('binding'))?.generation!==generation)return;
   if(result.ok)this.ctx.storage.sql.exec('DELETE FROM grok_outbox WHERE id=?',row.id);
   else{
    await this.ctx.storage.put('lastGrokWebhookError',{at:new Date().toISOString(),status:result.status,error:result.error??null});
    this.ctx.storage.sql.exec('UPDATE grok_outbox SET next=? WHERE id=?',Date.now()+backoffMs(row.attempts+1),row.id);
   }
  }
 }
 /** Owner-only connectivity test. Sends one clearly labelled test event and re-arms failed deliveries on success. */
 async testGrokWebhook() {
  const cfg=grokWebhookConfig(this.env);
  if(!cfg)return {configured:false,ok:false};
  const body=testBody(Date.now());
  const result=await postGrok(cfg,'test-webhook',body);
  if(result.ok)this.ctx.storage.sql.exec('UPDATE grok_outbox SET attempts=0,next=? WHERE attempts>=?',Date.now(),GROK_MAX_ATTEMPTS);
  return {configured:true,ok:result.ok,status:result.status,...(result.error?{error:result.error}:{}),
   lastError:await this.ctx.storage.get('lastGrokWebhookError')??null,...this.grokSummary()};
 }
 async receive(waitSeconds:number) {
  const deadline=Date.now()+Math.max(0,Math.min(20,waitSeconds))*1000;
  do {
   const rows=this.ctx.storage.sql.exec<Row>("SELECT * FROM messages WHERE state='pending' ORDER BY created LIMIT 20").toArray();
   if(rows.length || Date.now()>=deadline)return {messages:rows.map(r=>({messageId:r.id,senderId:r.sender,text:r.text})),delivery:'at-least-once-until-replied'};
   await new Promise(resolve=>setTimeout(resolve,Math.min(500,deadline-Date.now())));
  }while(true);
 }
 async getAttachment(messageId:string,index:number,oauthGrant?:string) {
  const active=async()=>{
   if(oauthGrant){
    const g=await this.ctx.storage.get<OAuthGrant|null>('oauthGrant');
    if(g?.id!==oauthGrant||g.expires<=Date.now())return null;
   }
   return await this.ctx.storage.get<Binding>('binding')??null;
  };
  const b=await active();
  if(!b||!Number.isInteger(index)||index<0||index>=MAX_INBOUND_ATTACHMENTS)throw new Error('Attachment not available');
  const row=this.ctx.storage.sql.exec<{entries:string}>(
   'SELECT a.entries FROM attachments a JOIN messages m ON m.id=a.message_id WHERE a.message_id=? AND m.sender=? AND a.expires>?',
   messageId,b.owner,Date.now()).toArray()[0];
  const entry=row?(JSON.parse(row.entries) as MediaReference[])[index]:undefined;
  if(!entry)throw new Error('Attachment not available');
  const attachment=await downloadAttachment(entry);
  if((await active())?.generation!==b.generation)throw new Error('Attachment not available');
  return attachment;
 }
 async reply(messageId:string,text:string) {
  if(!text.trim() || text.length>4000 || text.includes('\u0000'))throw new Error('Invalid reply');
  return this.sendReply(messageId,text,(client,b,row,clientId)=>client.sendText({toUserId:row.sender,text,contextToken:row.context,clientId}));
 }
 async replyImage(messageId:string,imageBase64:string,oauthGrant?:string) {
  const image=decodeOutboundImage(imageBase64);
  const fingerprint=await crypto.subtle.digest('SHA-256',image.bytes);
  const marker='\u0000image:'+Array.from(new Uint8Array(fingerprint),n=>n.toString(16).padStart(2,'0')).join('');
  return this.sendReply(messageId,marker,(client,b,row,clientId)=>client.sendImage({
   toUserId:row.sender,image,contextToken:row.context,clientId,
  },async()=>((await this.ctx.storage.get<Binding>('binding'))?.generation===b.generation)),oauthGrant);
 }
 async replyFile(messageId:string,fileName:string,fileBase64:string,oauthGrant?:string) {
  const file=decodeOutboundFile(fileName,fileBase64);
  const fingerprint=await crypto.subtle.digest('SHA-256',file.bytes);
  const marker='\u0000file:'+JSON.stringify([file.name,Array.from(new Uint8Array(fingerprint),n=>n.toString(16).padStart(2,'0')).join('')]);
  return this.sendReply(messageId,marker,(client,b,row,clientId)=>client.sendFile({
   toUserId:row.sender,file,contextToken:row.context,clientId,
  },async()=>{
   if(oauthGrant){const grant=await this.ctx.storage.get<OAuthGrant|null>('oauthGrant');if(grant?.id!==oauthGrant||grant.expires<=Date.now())return false;}
   return (await this.ctx.storage.get<Binding>('binding'))?.generation===b.generation;
  }),oauthGrant);
 }
 private async sendReply(messageId:string,text:string,send:(client:WeixinClient,b:Binding,row:Row,clientId:string)=>Promise<unknown>,oauthGrant?:string) {
  const digest=await sha256(text);
  const reservation=await this.ctx.blockConcurrencyWhile(async()=>{
   if(oauthGrant){
    const grant=await this.ctx.storage.get<OAuthGrant|null>('oauthGrant');
    if(grant?.id!==oauthGrant||grant.expires<=Date.now())return {kind:'error' as const,error:'Authorization revoked'};
   }
   const b=await this.ctx.storage.get<Binding>('binding');if(!b)return {kind:'error' as const,error:'Not connected'};
   const sql=this.ctx.storage.sql;
   const row=sql.exec<Row>('SELECT * FROM messages WHERE id=?',messageId).toArray()[0];
   if(!row || row.sender!==b.owner || !row.context)return {kind:'error' as const,error:'Message or reply context not found'};
   // The row also covers older deployments, where each message had one reply.
   if((row.state==='sent' && row.reply===text) ||
      sql.exec('SELECT 1 FROM reply_digests WHERE message_id=? AND digest=?',messageId,digest).toArray().length)
    return {kind:'sent' as const};
   // Send in order: an in-flight or uncertain reply blocks follow-up parts.
   if(row.state!=='pending' && row.state!=='sent')return {kind:'unknown' as const};
   const clientId=crypto.randomUUID();
   const previousDigest=row.state==='sent' && row.reply!==null?await sha256(row.reply):null;
   this.ctx.storage.transactionSync(()=>{
    if(previousDigest!==null)
     sql.exec('INSERT OR IGNORE INTO reply_digests VALUES (?,?)',messageId,previousDigest);
    sql.exec("UPDATE messages SET state='sending',reply=?,client_id=? WHERE id=?",text,clientId,messageId);
   });
   // Persist the non-retryable reservation before any external send. Restarting
   // while sending is treated as unknown, never as permission to resend.
   await this.ctx.storage.sync();
   return {kind:'send' as const,b,row,clientId};
  });
  if(reservation.kind==='error')throw new Error(reservation.error);
  if(reservation.kind==='sent')return {status:'sent',duplicateSuppressed:true};
  if(reservation.kind==='unknown')return {status:'outcome_unknown',retryAllowed:false};
  const {b,row,clientId}=reservation;
  let sent=false;
  try {
   await send(new WeixinClient({token:b.token,baseUrl:b.baseUrl}),b,row,clientId);
   sent=true;
  }catch{ /* A failed transport does not establish that upstream failed to send. */ }
  return this.ctx.blockConcurrencyWhile(async()=>{
   if((await this.ctx.storage.get<Binding>('binding'))?.generation!==b.generation)
    return {status:'outcome_unknown',retryAllowed:false,disconnected:true};
   this.ctx.storage.transactionSync(()=>{
    this.ctx.storage.sql.exec("UPDATE messages SET state=? WHERE id=? AND client_id=? AND state='sending'",sent?'sent':'uncertain',messageId,clientId);
    if(sent)this.ctx.storage.sql.exec('INSERT INTO reply_digests VALUES (?,?)',messageId,digest);
   });
   await this.ctx.storage.sync();
   return sent?{status:'sent'}:{status:'outcome_unknown',retryAllowed:false};
  });
 }
 /** Push to the bound owner only; no user ID or inbound message ID is accepted. */
 async push(id:string,text:string,oauthGrant?:string) {
  if(!/^[A-Za-z0-9:_-]{1,128}$/.test(id)||!text.trim()||text.length>4000)throw new Error('Invalid push');
  const digest=await sha256(text);
  const reservation=await this.ctx.blockConcurrencyWhile(async()=>{
   if(oauthGrant){
    const grant=await this.ctx.storage.get<OAuthGrant|null>('oauthGrant');
    if(grant?.id!==oauthGrant||grant.expires<=Date.now())return {kind:'grant_revoked' as const};
   }
   const b=await this.ctx.storage.get<Binding>('binding');
   if(!b)return {kind:'not_connected' as const};
   const sql=this.ctx.storage.sql;
   const now=Date.now();
   sql.exec("DELETE FROM pushes WHERE created < ? AND state != 'sending'",now-PUSH_RECORD_MAX_AGE_MS);
   const prior=sql.exec<{digest:string;state:string}>('SELECT digest,state FROM pushes WHERE id=?',id).toArray()[0];
   if(prior){
    if(prior.digest!==digest)return {kind:'idempotency_conflict' as const};
    return {kind:prior.state==='sent'?'duplicate' as const:'outcome_unknown' as const};
   }
   const row=sql.exec<{context:string;created:number}>(
    "SELECT context,created FROM messages WHERE sender=? AND context<>'' AND created>=? ORDER BY created DESC,rowid DESC LIMIT 1",b.owner,now-PUSH_CONTEXT_MAX_AGE_MS
   ).toArray()[0];
   if(!row?.context)return {kind:'needs_owner_message' as const};
   const clientId=crypto.randomUUID();
   sql.exec("INSERT INTO pushes (id,digest,state,client_id,created) VALUES (?,?,'sending',?,?)",id,digest,clientId,now);
   await this.ctx.storage.sync();
   return {kind:'send' as const,b,context:row.context,contextAgeMs:now-row.created,clientId};
  });
  if(reservation.kind==='duplicate')return {status:'sent',duplicateSuppressed:true};
  if(reservation.kind==='outcome_unknown')return {status:'outcome_unknown',retryAllowed:false};
  if(reservation.kind!=='send')return {status:reservation.kind};
  const {b,context,contextAgeMs,clientId}=reservation;
  let sent=false,code:string|undefined;
  try{
   await new WeixinClient({token:b.token,baseUrl:b.baseUrl}).sendText({toUserId:b.owner,text,contextToken:context,clientId});
   sent=true;
  }catch(error){/* A transport error is not reliable evidence that WeChat did not receive it. */
   if(error instanceof WeixinError)code=error.code;
  }
  return this.ctx.blockConcurrencyWhile(async()=>{
   if((await this.ctx.storage.get<Binding>('binding'))?.generation!==b.generation)
    return {status:'outcome_unknown',retryAllowed:false};
   // An explicit iLink business rejection (ret/errcode in a normal response) is proof the
   // message was not accepted, so the idempotency record is released for a later retry.
   if(!sent&&(code==='api_-2'||code==='api_-14')){
    this.ctx.storage.sql.exec("DELETE FROM pushes WHERE id=? AND client_id=? AND state='sending'",id,clientId);
    await this.ctx.storage.sync();
    if(code==='api_-14')return {status:'rejected',reason:'session_expired',code:'errcode_-14',retryAllowed:false,
     advice:'The WeChat bot session expired. Scan the QR code on the bridge setup page again.'};
    const ageMinutes=Math.round(contextAgeMs/60000);
    return {status:'rejected',reason:contextAgeMs>=18*3600_000?'window_closed':'rate_limited',code:'ret_-2',contextAgeMinutes:ageMinutes,retryAllowed:true,retryAfterSeconds:600,
     advice:contextAgeMs>=18*3600_000
      ?'The push window (about 24 h after the owner last wrote) is probably closing. Ask the owner to send any WeChat message, then retry.'
      :'WeChat rejected the send (ret=-2), usually a burst or per-window message quota (about 10 pushes per owner message). Do not retry immediately; wait, or ask the owner to send a message first.'};
   }
   this.ctx.storage.sql.exec("UPDATE pushes SET state=? WHERE id=? AND client_id=? AND state='sending'",sent?'sent':'uncertain',id,clientId);
   await this.ctx.storage.sync();
   return sent?{status:'sent'}:{status:'outcome_unknown',retryAllowed:false};
  });
 }
 async disconnect() {
  return this.ctx.blockConcurrencyWhile(async()=>{
   const grant=await this.ctx.storage.get<OAuthGrant|null>('oauthGrant');
   await this.ctx.storage.deleteAlarm();await this.ctx.storage.deleteAll();
   if(grant!==undefined)await this.ctx.storage.put('oauthGrant',grant);
   this.ctx.storage.sql.exec(CREATE_MESSAGES);
   this.ctx.storage.sql.exec(CREATE_PUSHES);
   this.ctx.storage.sql.exec(CREATE_REPLY_DIGESTS);
   this.ctx.storage.sql.exec(CREATE_ATTACHMENTS);
   this.ctx.storage.sql.exec(CREATE_GROK_OUTBOX);
   return {connected:false};
  });
 }
}
