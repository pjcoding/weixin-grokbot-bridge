// Grok Bot wake-up webhook: a JSON POST authenticated by an `X-Grok-Signature` HMAC-SHA256 signature that is
// durably queued in the Durable Object and retried with bounded backoff.
// GROK_WEBHOOK_URL / GROK_WEBHOOK_SECRET are Cloudflare Secrets and are never
// logged, stored in SQLite, or returned by any API.
import type {MediaReference} from './image-inbound';

export const GROK_EVENT='wechat.message.created';
export const GROK_TEST_EVENT='wechat.webhook.test';
export const GROK_MAX_ATTEMPTS=6;
export const GROK_TIMEOUT_MS=8000;
export const GROK_RETENTION_MS=24*60*60*1000;
export const CREATE_GROK_OUTBOX='CREATE TABLE IF NOT EXISTS grok_outbox (id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL, next INTEGER NOT NULL, created INTEGER NOT NULL)';

export type GrokAttachmentMeta={index:number;kind:'image'|'file';mimeType:string;filename:string;size?:number};
export type GrokWebhookConfig={url:URL;secret:string};

/** Returns null (silently disabled) unless both values are present and the URL is acceptable. */
export function grokWebhookConfig(env:{GROK_WEBHOOK_URL?:string;GROK_WEBHOOK_SECRET?:string}):GrokWebhookConfig|null {
 const raw=env.GROK_WEBHOOK_URL?.trim(),secret=env.GROK_WEBHOOK_SECRET?.trim();
 if(!raw||!secret||raw.length>2048||secret.length<8||secret.length>1024||/[\r\n]/.test(secret))return null;
 let url:URL;try{url=new URL(raw);}catch{return null;}
 if(url.protocol!=='https:'||url.username||url.password||url.hash)return null;
 return {url,secret};
}

const EXT_MIME:Record<string,string>={pdf:'application/pdf',txt:'text/plain',md:'text/markdown',csv:'text/csv',json:'application/json',log:'text/plain',
 png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',zip:'application/zip',
 doc:'application/msword',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
 xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
 ppt:'application/vnd.ms-powerpoint',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
/** Best-effort metadata only; the exact type is determined by wechat_get_attachment. */
export function attachmentMeta(attachments:readonly MediaReference[]):GrokAttachmentMeta[] {
 return attachments.map((a,index)=>({
  index,kind:a.kind,
  mimeType:a.kind==='image'?'image/*':(EXT_MIME[a.name.split('.').at(-1)?.toLowerCase()??'']??'application/octet-stream'),
  filename:a.name,...(a.size!==undefined?{size:a.size}:{}),
 }));
}
export function messageBody(message:{messageId:string;text:string;attachments:readonly MediaReference[];createdAt:number}):string {
 const attachments=attachmentMeta(message.attachments);
 return JSON.stringify({event:GROK_EVENT,messageId:message.messageId,text:message.text,
  hasAttachment:attachments.length>0,attachmentCount:attachments.length,attachments,
  createdAt:new Date(message.createdAt).toISOString()});
}
export function testBody(now:number):string {
 return JSON.stringify({event:GROK_TEST_EVENT,messageId:'test-'+crypto.randomUUID(),text:'Webhook connectivity test from weixin-grokbot-bridge. No WeChat message was received; do not reply to the user.',
  hasAttachment:false,attachmentCount:0,attachments:[],createdAt:new Date(now).toISOString()});
}
const hex=(bytes:ArrayBuffer)=>Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
/** Stripe-style signature: HMAC-SHA256(secret, `${t}.${body}`) as lowercase hex, over the exact UTF-8 body. Pure Web Crypto. */
export async function signGrokBody(secret:string,timestamp:number,body:string):Promise<string> {
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return hex(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`${timestamp}.${body}`)));
}

export function backoffMs(attempts:number):number { return Math.min(300_000,5_000*2**Math.max(0,attempts-1)); }

export async function postGrok(config:GrokWebhookConfig,id:string,body:string,fetcher:typeof fetch=fetch):Promise<{ok:boolean;status:number;error?:string}> {
 try{
  // Signed per attempt, so retries always carry a fresh timestamp. The secret itself is never sent.
  const timestamp=Math.floor(Date.now()/1000);
  const signature=await signGrokBody(config.secret,timestamp,body);
  const response=await fetcher(config.url.href,{
   method:'POST',redirect:'manual',signal:AbortSignal.timeout(GROK_TIMEOUT_MS),
   headers:{'Content-Type':'application/json','X-Grok-Signature':`t=${timestamp},v1=${signature}`,'X-Webhook-Id':id},
   body,
  });
  await response.body?.cancel();
  // Workers does not implement redirect:'error'; 'manual' never follows, and a 3xx is a failure.
  if(response.status>=300&&response.status<400)return {ok:false,status:response.status,error:'redirect_not_allowed'};
  return {ok:response.ok,status:response.status};
 }catch(error){
  // Never include error text: some runtimes echo the request URL.
  return {ok:false,status:0,error:error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError')?'timeout':'network_error'};
 }
}
