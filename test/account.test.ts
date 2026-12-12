import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const bundle=build({entryPoints:['test/fixtures/worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers','node:crypto','node:buffer']}).then(result=>result.outputFiles[0]!.text);
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}
const message=(id:string,owner='owner')=>({message_id:id,from_user_id:owner,message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'hello'}}]});
async function harness(outbound:(request:Request)=>Promise<Response>){
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await bundle,compatibilityDate:'2026-10-30',compatibilityFlags:['nodejs_compat'],durableObjects:{ACCOUNTS:{className:'TestAccount',useSQLite:true}},outboundService:outbound}));
 const call=async(path:string,body?:unknown)=>{const response=await mf.dispatchFetch('https://fixture.test'+path,{method:body===undefined?'GET':'POST',...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,data:await response.json() as Record<string,unknown>};};
 return {mf,call};
}
test('Durable Object: owner filtering, durable deduplication, duplicate reply suppression',{timeout:10000},async()=>{
 let sends=0;
 const {mf,call}=await harness(async request=>{
  const path=new URL(request.url).pathname;
  if(path.endsWith('/getupdates'))return Response.json({msgs:[message('1'),message('1'),message('2','outsider')],get_updates_buf:'next'});
  if(path.endsWith('/sendmessage')){sends++;return Response.json({ret:0,message_id:'sent-1'});}
  throw new Error('Unexpected outbound: '+path);
 });
 try{
  assert.equal((await call('/seed')).status,200);assert.equal((await call('/poll')).status,200);await call('/poll');
  assert.equal((await call('/status')).data.multiReply,true);
  const received=await call('/receive');assert.deepEqual(received.data.messages,[{messageId:'1',senderId:'owner',text:'hello'}]);
  assert.equal((await call('/reply',{id:'1',text:'answer'})).data.status,'sent');
  assert.equal((await call('/reply',{id:'1',text:'answer'})).data.duplicateSuppressed,true);
  assert.equal((await call('/reply',{id:'1',text:'different'})).data.status,'sent');
  assert.equal((await call('/reply',{id:'1',text:'third'})).data.status,'sent');
  assert.equal((await call('/reply',{id:'1',text:'answer'})).data.duplicateSuppressed,true);
  assert.equal((await call('/reply',{id:'1',text:'different'})).data.duplicateSuppressed,true);
  assert.equal((await call('/reply',{id:'2',text:'outsider'})).status,409);
  assert.deepEqual((await call('/receive')).data.messages,[]);
  assert.equal(sends,3);
 }finally{await mf.dispose();}
});
test('Durable Object: existing production replies stay deduplicated after upgrading',{timeout:10000},async()=>{
 const sent:string[]=[];
 const {mf,call}=await harness(async request=>{
  const {msg}=await request.json() as {msg:{item_list:Array<{text_item:{text:string}}>}};
  sent.push(msg.item_list[0]!.text_item.text);
  return Response.json({ret:0,message_id:'new-reply'});
 });
 try{
  await call('/seed');await call('/seed-legacy-reply');
  const reply=(text:string)=>call('/reply',{id:'legacy',text});
  assert.equal((await reply('original')).data.duplicateSuppressed,true);
  assert.equal((await reply('follow-up')).data.status,'sent');
  assert.equal((await reply('original')).data.duplicateSuppressed,true);
  assert.deepEqual(sent,['follow-up']);
 }finally{await mf.dispose();}
});
test('Durable Object: simultaneous parts are not sent out of order or duplicated',{timeout:10000},async()=>{
 const started=deferred<void>(),release=deferred<Response>();
 let sends=0;
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1')]});
  sends++;if(sends>1)return Response.json({ret:0,message_id:'follow-up'});
  started.resolve();return release.promise;
 });
 try{
  await call('/seed');await call('/poll');
  const reply=(text:string)=>call('/reply',{id:'1',text});
  const first=reply('part one');await started.promise;
  assert.equal((await reply('part one')).data.status,'outcome_unknown');
  assert.equal((await reply('part two')).data.status,'outcome_unknown');
  assert.equal(sends,1);
  release.resolve(Response.json({ret:0,message_id:'sent'}));
  assert.equal((await first).data.status,'sent');
  assert.equal((await reply('part two')).data.status,'sent');
  assert.equal(sends,2);
 }finally{release.resolve(Response.json({}));await mf.dispose();}
});
test('Durable Object: upstream send failure persists uncertain state and prevents retry',{timeout:10000},async()=>{
 let sends=0;
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1')]});
  sends++;return new Response('gateway failed',{status:502});
 });
 try{
  await call('/seed');await call('/poll');
  assert.equal((await call('/reply',{id:'1',text:'answer'})).data.status,'outcome_unknown');
  assert.equal((await call('/reply',{id:'1',text:'answer'})).data.retryAllowed,false);assert.equal(sends,1);
  assert.equal((await call('/reply',{id:'1',text:'different'})).data.status,'outcome_unknown');
  assert.equal(sends,1);
  const inspection=await call('/inspect');assert.equal((inspection.data.rows as Array<{state:string}>)[0]?.state,'uncertain');
 }finally{await mf.dispose();}
});
test('Durable Object: disconnect during long poll cannot resurrect account or messages',{timeout:10000},async()=>{
 const started=deferred<void>(),release=deferred<Response>();
 const {mf,call}=await harness(async()=>{started.resolve();return release.promise;});
 try{
  await call('/seed');const poll=call('/poll');await started.promise;
  await call('/disconnect');release.resolve(Response.json({msgs:[message('late')],get_updates_buf:'late'}));await poll;
  const state=(await call('/inspect')).data;assert.equal(state.binding,false);assert.equal(state.alarm,null);assert.deepEqual(state.rows,[]);
 }finally{release.resolve(Response.json({}));await mf.dispose();}
});
test('Durable Object: disconnect during login cannot restore pending binding',{timeout:10000},async()=>{
 const started=deferred<void>(),release=deferred<Response>();
 const {mf,call}=await harness(async()=>{started.resolve();return release.promise;});
 try{
  const login=call('/start');await started.promise;await call('/disconnect');
  release.resolve(Response.json({qrcode:'late',qrcode_img_content:'qr-content'}));assert.equal((await login).status,409);
  const state=(await call('/inspect')).data;assert.equal(state.binding,false);assert.equal(state.login,false);
 }finally{release.resolve(Response.json({}));await mf.dispose();}
});
test('Durable Object: disconnect during send reports unknown outcome and does not recreate rows',{timeout:10000},async()=>{
 const started=deferred<void>(),release=deferred<Response>();
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1')]});
  started.resolve();return release.promise;
 });
 try{
  await call('/seed');await call('/poll');const sending=call('/reply',{id:'1',text:'answer'});await started.promise;
  await call('/disconnect');release.resolve(Response.json({ret:0,message_id:'sent'}));
  assert.equal((await sending).data.status,'outcome_unknown');
  const state=(await call('/inspect')).data;assert.equal(state.binding,false);assert.deepEqual(state.rows,[]);
 }finally{release.resolve(Response.json({}));await mf.dispose();}
});

test('admin diagnostics count filtering and message states without retaining message content',{timeout:10000},async()=>{
 let empty=false;
 const {mf,call}=await harness(async()=>Response.json({msgs:empty?[]:[
  message('1'),message('1'),{...message('type'),message_type:2},message('owner-filter','outside-user'),
  {...message('missing-id'),message_id:''},{...message('missing-context'),context_token:''},
  {...message('no-text'),item_list:[{type:1,text_item:{text:'   '}}]}
 ]}));
 try{
  await call('/seed');await call('/poll');
  const first=(await call('/diagnostics')).data;
  assert.deepEqual(first.messageCounts,{pending:1,sending:0,sent:0,uncertain:0});
  const batch=first.lastNonEmptyBatch as Record<string,unknown>;
  assert.deepEqual(batch.skipped,{type:1,owner:1,id:1,context:1,no_text:1});
  assert.equal(batch.total,7);assert.equal(batch.accepted,2);assert.equal(batch.inserted,1);assert.equal(batch.duplicates,1);
  const serialized=JSON.stringify(first);for(const privateValue of ['hello','outside-user','fixture-token','context_token','missing-context'])assert.ok(!serialized.includes(privateValue));
  empty=true;await call('/poll');assert.deepEqual((await call('/diagnostics')).data.lastNonEmptyBatch,batch);
 }finally{await mf.dispose();}
});

test('proactive push uses only the latest bound-owner context and does not consume an inbound message',{timeout:10000},async()=>{
 const sent:Array<{to_user_id:string;context_token:string}>=[];
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[
   {...message('1'),context_token:'older-context'},
   {...message('2'),context_token:'latest-context'},
   {...message('3','another-account'),context_token:'different-context'},
  ]});
  const envelope=await request.json() as {msg:{to_user_id:string;context_token:string}};
  sent.push(envelope.msg);return Response.json({ret:0,message_id:'notification'});
 });
 try{
  assert.equal((await call('/push',{id:'n1',text:'notice'})).data.status,'not_connected');
  await call('/seed');
  assert.equal((await call('/push',{id:'n1',text:'notice'})).data.status,'needs_owner_message');
  await call('/poll');
  assert.equal((await call('/push',{id:'n1',text:'notice'})).data.status,'sent');
  assert.equal((await call('/push',{id:'n1',text:'notice'})).data.duplicateSuppressed,true);
  assert.equal((await call('/push',{id:'n1',text:'changed'})).data.status,'idempotency_conflict');
  assert.equal(sent.length,1);
  assert.equal(sent[0]?.to_user_id,'owner');
  assert.equal(sent[0]?.context_token,'latest-context');
  assert.equal(((await call('/receive')).data.messages as unknown[]).length,2);
 }finally{await mf.dispose();}
});
test('proactive push does not retry an uncertain send',{timeout:10000},async()=>{
 let sent=0;
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1')]});
  sent++;return new Response('response not available',{status:502});
 });
 try{
  await call('/seed');await call('/poll');
  const p={id:'n1',text:'notice'};
  assert.equal((await call('/push',p)).data.status,'outcome_unknown');
  assert.deepEqual((await call('/push',p)).data,{status:'outcome_unknown',retryAllowed:false});
  assert.equal(sent,1);
 }finally{await mf.dispose();}
});

test('image reply uploads encrypted bytes to Tencent and delivers a native image to the bound owner',{timeout:10000},async()=>{
 const {createDecipheriv,createHash}=await import('node:crypto');
 const imageBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN/8AAAAASUVORK5CYII=';
 const raw=Buffer.from(imageBase64,'base64');
 let uploadKey='',uploadFile='',uploadSize=0,uploads=0,deliveries=0;
 const {mf,call}=await harness(async request=>{
  const url=new URL(request.url);
  if(url.pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1'),message('2','other')]});
  if(url.pathname.endsWith('/getuploadurl')){
   const value=await request.json() as {media_type:number;to_user_id:string;rawsize:number;rawfilemd5:string;filesize:number;aeskey:string;filekey:string};
   assert.equal(value.media_type,1);assert.equal(value.to_user_id,'owner');
   assert.equal(value.rawsize,raw.length);assert.equal(value.rawfilemd5,createHash('md5').update(raw).digest('hex'));
   uploadKey=value.aeskey;uploadFile=value.filekey;uploadSize=value.filesize;
   return Response.json({ret:0,upload_param:'param+escaped'});
  }
  if(url.pathname==='/c2c/upload'){
   uploads++;assert.equal(url.hostname,'novac2c.cdn.weixin.qq.com');assert.equal(url.searchParams.get('filekey'),uploadFile);
   assert.equal(url.searchParams.get('encrypted_query_param'),'param+escaped');
   assert.equal(request.headers.get('authorization'),null);
   assert.equal(request.headers.get('content-type'),'application/octet-stream');
   const cipher=Buffer.from(await request.arrayBuffer());assert.equal(cipher.length,uploadSize);
   const decipher=createDecipheriv('aes-128-ecb',Buffer.from(uploadKey,'hex'),null);
   assert.deepEqual(Buffer.concat([decipher.update(cipher),decipher.final()]),raw);
   return new Response(null,{headers:{'x-encrypted-param':'image-download-param'}});
  }
  if(url.pathname.endsWith('/sendmessage')){
   deliveries++;
   const value=await request.json() as {msg:{to_user_id:string;context_token:string;item_list:unknown[]}};
   assert.equal(value.msg.to_user_id,'owner');assert.equal(value.msg.context_token,'ctx');
   assert.deepEqual(value.msg.item_list,[{type:2,image_item:{media:{encrypt_query_param:'image-download-param',
    aes_key:Buffer.from(uploadKey).toString('base64'),encrypt_type:1},mid_size:uploadSize}}]);
   return Response.json({ret:0,message_id:'test-image'});
  }
  throw new Error('Unexpected network request');
 });
 try{
  await call('/seed');await call('/poll');
  assert.equal((await call('/status')).data.imageReply,true);
  assert.equal((await call('/reply-image',{id:'2',imageBase64})).status,409);
  assert.equal((await call('/reply-image',{id:'1',imageBase64:'aGVsbG8='})).status,409);
  assert.equal((await call('/reply-image',{id:'1',imageBase64})).data.status,'sent');
  assert.equal((await call('/reply-image',{id:'1',imageBase64})).data.duplicateSuppressed,true);
  assert.equal(uploads,1);assert.equal(deliveries,1);
  assert.equal(JSON.stringify((await call('/inspect')).data).includes(imageBase64),false);
 }finally{await mf.dispose();}
});

test('incoming images and files wake as queued messages and exact owner refs are decrypted',{timeout:10000},async()=>{
 const {createCipheriv}=await import('node:crypto');
 const key=Buffer.alloc(16,19);
 const encrypt=(data:Uint8Array)=>{const c=createCipheriv('aes-128-ecb',key,null);return Buffer.concat([c.update(data),c.final()]);};
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN/8AAAAASUVORK5CYII=','base64');
 const doc=Buffer.from('# 微信传来的文稿\n…','utf8');
 const ref=(param:string)=>({encrypt_query_param:param,aes_key:key.toString('base64')});
 const image={type:2,image_item:{media:ref('image')}};
 const file={type:4,file_item:{file_name:'../hello.md',len:String(doc.length),media:ref('file')}};
 let downloads=0;
 const {mf,call}=await harness(async request=>{
  const url=new URL(request.url);
  if(url.pathname.endsWith('/getupdates'))return Response.json({msgs:[
    {...message('image'),item_list:[image]},
    {...message('file'),context_token:undefined,item_list:[file]},
    {...message('outsider','other'),item_list:[image]},
    {...message('bad'),item_list:[{type:2,image_item:{media:{...ref('img'),full_url:'https://example.org/c2c/download'}}}]},
  ]});
  assert.equal(url.host,'novac2c.cdn.weixin.qq.com');
  assert.equal(url.pathname,'/c2c/download');
  assert.equal(request.headers.get('authorization'),null);
  downloads++;
  return new Response(new Uint8Array(encrypt(url.searchParams.get('encrypted_query_param')==='image'?png:doc)));
 });
 try{
  await call('/seed');await call('/poll');
  assert.equal((await call('/status')).data.mediaInbox,true);
  assert.deepEqual(((await call('/receive')).data.messages as Array<{text:string}>).map(x=>x.text),['[微信附件：图片]','[微信附件：文件]']);
  for(const id of ['outsider','bad'])assert.equal((await call('/attachment',{id})).status,409);
  assert.equal((await call('/attachment',{id:'image',index:1})).status,409);
  const out=(await call('/attachment',{id:'image'})).data;
  assert.equal(out.mimeType,'image/png');assert.equal(out.base64,png.toString('base64'));
  const text=(await call('/attachment',{id:'file'})).data;
  assert.equal(text.mimeType,'text/markdown');assert.equal(text.name,'.._hello.md');
  assert.equal(text.base64,doc.toString('base64'));assert.equal(downloads,2);
  await call('/disconnect');assert.equal((await call('/attachment',{id:'image'})).status,409);
 }finally{await mf.dispose();}
});

test('proactive push reports iLink ret=-2 as a structured rejection and allows a later retry',{timeout:10000},async()=>{
 let sends=0;
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1')]});
  sends++;return sends===1?Response.json({ret:-2,errmsg:'prepare failed'}):Response.json({ret:0,message_id:'ok'});
 });
 try{
  await call('/seed');await call('/poll');
  const p={id:'limit1',text:'notice'};
  const first=(await call('/push',p)).data;
  assert.equal(first.status,'rejected');assert.equal(first.reason,'rate_limited');assert.equal(first.code,'ret_-2');
  assert.equal(first.retryAllowed,true);assert.equal(typeof first.retryAfterSeconds,'number');assert.match(String(first.advice),/ret=-2/);
  assert.equal((await call('/push',p)).data.status,'sent');
  assert.equal(sends,2);
 }finally{await mf.dispose();}
});
test('proactive push reports an expired bot session (errcode -14) without allowing blind retries',{timeout:10000},async()=>{
 const {mf,call}=await harness(async request=>{
  if(new URL(request.url).pathname.endsWith('/getupdates'))return Response.json({msgs:[message('1')]});
  return Response.json({errcode:-14});
 });
 try{
  await call('/seed');await call('/poll');
  const r=(await call('/push',{id:'s1',text:'notice'})).data;
  assert.equal(r.status,'rejected');assert.equal(r.reason,'session_expired');assert.equal(r.retryAllowed,false);
 }finally{await mf.dispose();}
});
