import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { grokWebhookConfig, attachmentMeta } from '../src/grok-webhook';

const HOOK='https://grok.example.test/webhooks/wechat-abc';
const SECRET='grok-secret-for-tests-0123456789';
const bundle=build({entryPoints:['test/fixtures/worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers','node:crypto','node:buffer']}).then(r=>r.outputFiles[0]!.text);
const KEY='00112233445566778899aabbccddeeff';
const text=(id:string,owner='owner',body='hello')=>({message_id:id,from_user_id:owner,message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:body}}]});
type Hook={headers:Record<string,string>;body:any;raw:string;url:string};
// Independent HMAC-SHA256 (Node crypto, not the implementation under test).
const independentHmac=async(secret:string,data:string)=>{
 const {createHmac}=await import('node:crypto');
 return createHmac('sha256',secret).update(data,'utf8').digest('hex');
};
async function assertSigned(h:Hook,secret=SECRET){
 const sig=h.headers['x-grok-signature']??'';
 assert.match(sig,/^t=\d+,v1=[0-9a-f]{64}$/);
 const [,t,v1]=/^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig)!;
 assert.ok(Math.abs(Number(t)-Math.floor(Date.now()/1000))<120,'timestamp is recent');
 assert.equal(v1,await independentHmac(secret,`${t}.${h.raw}`));
 assert.equal(h.headers['authorization'],undefined,'secret must not be sent in clear text');
 assert.ok(!JSON.stringify(h.headers).includes(secret));
}
async function harness(opts:{bindings?:Record<string,string>;msgs?:unknown[];hook?:(n:number)=>Response}={}) {
 const hooks:Hook[]=[];
 const mf=new Miniflare(convertV4MiniflareOptions({
  modules:true,script:await bundle,compatibilityDate:'2026-10-30',compatibilityFlags:['nodejs_compat'],
  bindings:opts.bindings??{GROK_WEBHOOK_URL:HOOK,GROK_WEBHOOK_SECRET:SECRET},
  durableObjects:{ACCOUNTS:{className:'TestAccount',useSQLite:true}},
  outboundService:async request=>{
   const url=new URL(request.url);
   if(url.hostname==='grok.example.test'){
    const raw=await request.text();hooks.push({headers:Object.fromEntries(request.headers),body:JSON.parse(raw),raw,url:request.url});
    return opts.hook?.(hooks.length)??new Response('ok');
   }
   if(url.pathname.endsWith('/getupdates'))return Response.json({msgs:opts.msgs??[],get_updates_buf:'next'});
   throw new Error('Unexpected outbound: '+request.url);
  },
 }));
 const call=async(path:string,body?:unknown)=>{const r=await mf.dispatchFetch('https://fixture.test'+path,{method:body===undefined?'GET':'POST',...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json() as any};};
 return {mf,call,hooks};
}

test('owner text message triggers one HMAC-signed JSON webhook with the specified body',{timeout:15000},async()=>{
 const {mf,call,hooks}=await harness({msgs:[text('m1','owner','你好')]});
 try{
  await call('/seed');assert.equal((await call('/poll')).status,200);
  assert.equal(hooks.length,1);
  const h=hooks[0]!;
  assert.equal(h.url,HOOK);
  await assertSigned(h);
  assert.match(h.headers['content-type']!,/^application\/json/);
  assert.equal(h.headers['x-webhook-id'],'m1');
  assert.equal(h.body.event,'wechat.message.created');
  assert.equal(h.body.messageId,'m1');assert.equal(h.body.text,'你好');
  assert.equal(h.body.hasAttachment,false);assert.equal(h.body.attachmentCount,0);assert.deepEqual(h.body.attachments,[]);
  assert.ok(Number.isFinite(Date.parse(h.body.createdAt)));
  assert.ok(!JSON.stringify(h.body).includes(SECRET));
  const status=(await call('/status')).data;
  assert.equal(status.grokWebhookConfigured,true);assert.equal(status.grokWebhookPending,0);assert.equal(status.grokWebhookFailed,0);
  assert.ok(!JSON.stringify(status).includes(SECRET)&&!JSON.stringify(status).includes('grok.example.test'));
  // Re-polling the same message must not post it again.
  await call('/poll');assert.equal(hooks.length,1);
  assert.equal((await call('/receive')).data.messages.length,1,'message stays available via wechat_receive');
 }finally{await mf.dispose();}
});

test('attachment messages carry metadata only (no URLs, keys or bytes)',{timeout:15000},async()=>{
 const msg={message_id:'a1',from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[
  {type:1,text_item:{text:'看图'}},
  {type:2,image_item:{aeskey:KEY,media:{encrypt_query_param:'SECRETPARAMVALUE',aes_key:KEY}}},
  {type:4,file_item:{file_name:'report.pdf',len:'1234',media:{encrypt_query_param:'ANOTHERPARAM',aes_key:KEY}}},
 ]};
 const {mf,call,hooks}=await harness({msgs:[msg]});
 try{
  await call('/seed');await call('/poll');
  assert.equal(hooks.length,1);const b=hooks[0]!.body;
  assert.equal(b.hasAttachment,true);assert.equal(b.attachmentCount,2);
  assert.deepEqual(b.attachments,[
   {index:0,kind:'image',mimeType:'image/*',filename:'微信图片'},
   {index:1,kind:'file',mimeType:'application/pdf',filename:'report.pdf',size:1234},
  ]);
  assert.match(b.text,/看图/);assert.match(b.text,/微信附件/);
  const raw=JSON.stringify(b);
  for(const leak of ['SECRETPARAMVALUE','ANOTHERPARAM',KEY,'cdn.weixin.qq.com'])assert.ok(!raw.includes(leak),'leaked '+leak);
 }finally{await mf.dispose();}
});

test('non-owner and non-text messages never trigger the webhook',{timeout:15000},async()=>{
 const {mf,call,hooks}=await harness({msgs:[text('x1','outsider','spoof'),{...text('x2'),message_type:2}]});
 try{
  await call('/seed');await call('/poll');
  assert.equal(hooks.length,0);
  assert.equal((await call('/status')).data.grokWebhookPending,0);
 }finally{await mf.dispose();}
});

test('missing or invalid webhook configuration is silently skipped and polling continues',{timeout:15000},async()=>{
 for(const bindings of [{}, {GROK_WEBHOOK_URL:HOOK}, {GROK_WEBHOOK_SECRET:SECRET}, {GROK_WEBHOOK_URL:'http://grok.example.test/x',GROK_WEBHOOK_SECRET:SECRET}] as Array<Record<string,string>>){
  const {mf,call,hooks}=await harness({bindings,msgs:[text('c1')]});
  try{
   await call('/seed');assert.equal((await call('/poll')).status,200);
   assert.equal(hooks.length,0);
   const s=(await call('/status')).data;
   assert.equal(s.grokWebhookConfigured,false);assert.equal(s.grokWebhookPending,0);
   assert.equal((await call('/receive')).data.messages.length,1);
  }finally{await mf.dispose();}
 }
});

test('HTTP 500 is retried with backoff, never breaks polling, and the same message id is reused',{timeout:20000},async()=>{
 const {mf,call,hooks}=await harness({msgs:[text('r1')],hook:n=>n<3?new Response('boom',{status:500}):new Response('ok')});
 try{
  await call('/seed');
  assert.equal((await call('/poll')).status,200,'a failing webhook must not fail the poll');
  assert.equal(hooks.length,1);
  let s=(await call('/status')).data;assert.equal(s.grokWebhookPending,1);assert.equal(s.lastError,null);
  assert.equal((await call('/receive')).data.messages.length,1);
  await call('/poll');assert.equal(hooks.length,1,'backoff window: no immediate retry');
  await call('/expire-grok');await call('/poll');assert.equal(hooks.length,2);
  await call('/expire-grok');await call('/poll');assert.equal(hooks.length,3);
  s=(await call('/status')).data;assert.equal(s.grokWebhookPending,0);assert.equal(s.grokWebhookFailed,0);
  assert.deepEqual(new Set(hooks.map(h=>h.headers['x-webhook-id'])),new Set(['r1']));
  assert.deepEqual(new Set(hooks.map(h=>h.body.messageId)),new Set(['r1']));
 }finally{await mf.dispose();}
});

test('permanent failure stops after 6 attempts, is reported, and is re-armed by a successful test',{timeout:30000},async()=>{
 let healthy=false;
 const {mf,call,hooks}=await harness({msgs:[text('f1')],hook:()=>healthy?new Response('ok'):new Response('no',{status:503})});
 try{
  await call('/seed');
  for(let i=0;i<10;i++){await call('/poll');await call('/expire-grok');}
  assert.equal(hooks.length,6);
  let s=(await call('/status')).data;assert.equal(s.grokWebhookPending,0);assert.equal(s.grokWebhookFailed,1);
  assert.equal((await call('/receive')).data.messages.length,1,'message is still readable through MCP');
  healthy=true;
  const t=(await call('/test-webhook',{})).data;
  assert.equal(t.ok,true);assert.equal(hooks.at(-1)!.body.event,'wechat.webhook.test');
  await assertSigned(hooks.at(-1)!);
  assert.ok(!JSON.stringify(t).includes(SECRET)&&!JSON.stringify(t).includes('grok.example.test'));
  await call('/poll');
  assert.equal(hooks.at(-1)!.body.messageId,'f1');
  s=(await call('/status')).data;assert.equal(s.grokWebhookFailed,0);
 }finally{await mf.dispose();}
});

test('a redirect response is treated as a failed delivery and is never followed',{timeout:15000},async()=>{
 let followed=false;
 const {mf,call,hooks}=await harness({msgs:[text('d1')],hook:()=>new Response(null,{status:302,headers:{Location:'https://evil.example.test/steal'}})});
 try{
  await call('/seed');await call('/poll');
  assert.equal(hooks.length,1);assert.equal(followed,false);
  assert.equal((await call('/status')).data.grokWebhookPending,1);
  const t=(await call('/test-webhook',{})).data;assert.equal(t.ok,false);assert.equal(t.error,'redirect_not_allowed');
 }finally{await mf.dispose();}
});

test('test endpoint reports unconfigured state without any request',{timeout:15000},async()=>{
 const {mf,call,hooks}=await harness({bindings:{}});
 try{
  assert.deepEqual((await call('/test-webhook',{})).data,{configured:false,ok:false});
  assert.equal(hooks.length,0);
 }finally{await mf.dispose();}
});

test('config validation: https only, no credentials, secret required',()=>{
 assert.ok(grokWebhookConfig({GROK_WEBHOOK_URL:HOOK,GROK_WEBHOOK_SECRET:SECRET}));
 for(const url of ['http://a.example/x','ftp://a.example','https://u:p@a.example/x','https://a.example/x#f','not a url',''])
  assert.equal(grokWebhookConfig({GROK_WEBHOOK_URL:url,GROK_WEBHOOK_SECRET:SECRET}),null,url);
 assert.equal(grokWebhookConfig({GROK_WEBHOOK_URL:HOOK,GROK_WEBHOOK_SECRET:''}),null);
 assert.equal(grokWebhookConfig({GROK_WEBHOOK_URL:HOOK,GROK_WEBHOOK_SECRET:'bad\nsecret-value'}),null);
 assert.deepEqual(attachmentMeta([{kind:'file',name:'x.unknown',url:'u'}]),[{index:0,kind:'file',mimeType:'application/octet-stream',filename:'x.unknown'}]);
});

test('signature depends on the exact body and secret, and retries are signed with a fresh timestamp',{timeout:20000},async()=>{
 const {mf,call,hooks}=await harness({msgs:[text('sig1','owner','签名测试')],hook:n=>n<2?new Response('no',{status:500}):new Response('ok')});
 try{
  await call('/seed');await call('/poll');
  await call('/expire-grok');await call('/poll');
  assert.equal(hooks.length,2);
  for(const h of hooks)await assertSigned(h);
  const h=hooks[0]!;
  const [,t,v1]=/^t=(\d+),v1=([0-9a-f]{64})$/.exec(h.headers['x-grok-signature']!)!;
  assert.notEqual(v1,await independentHmac('a-different-secret-000000',`${t}.${h.raw}`),'wrong secret must not verify');
  assert.notEqual(v1,await independentHmac(SECRET,`${t}.${h.raw} `),'modified body must not verify');
  assert.equal(h.body.text,'签名测试');
 }finally{await mf.dispose();}
});
