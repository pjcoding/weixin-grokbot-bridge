import test from 'node:test';
import assert from 'node:assert/strict';
import { WeixinClient, WeixinError, parseWeixinJson, validateWeixinBaseUrl, type FetchLike } from '../src/weixin.js';
const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
test('rejects untrusted, credential-bearing and path-bearing upstreams', () => {
  for (const value of ['http://ilinkai.weixin.qq.com', 'https://evil.com', 'https://ilinkai.weixin.qq.com.evil.com', 'https://user:pass@ilinkai.weixin.qq.com', 'https://ilinkai.weixin.qq.com/other', 'https://ilinkai.weixin.qq.com:8443']) {
    assert.throws(() => validateWeixinBaseUrl(value), WeixinError);
  }
  assert.equal(validateWeixinBaseUrl('https://ilinkai.weixin.qq.com/'), 'https://ilinkai.weixin.qq.com');
});
test('login is unauthenticated and carries Tencent bot protocol fields', async () => {
  const fetch: FetchLike = async (url, init) => {
    assert.equal(String(url), 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3');
    assert.equal(new Headers(init?.headers).has('Authorization'), false);
    assert.equal(new Headers(init?.headers).get('ilink-app-id'), 'bot');
    assert.deepEqual(JSON.parse(String(init?.body)), { local_token_list: [] });
    assert.equal(init?.redirect, 'manual');
    return reply({ qrcode: 'qr', qrcode_img_content: 'https://example.test/scan' });
  };
  assert.deepEqual(await new WeixinClient({ fetch, token: 'never-send-login' }).createLogin(), { qrcode: 'qr', qrcode_img_content: 'https://example.test/scan' });
});
test('rejects login credential redirect to arbitrary host', async () => {
  const fetch: FetchLike = async () => reply({ status: 'confirmed', bot_token: 'SECRET', ilink_bot_id: 'bot', ilink_user_id: 'user', baseurl: 'https://evil.com' });
  await assert.rejects(new WeixinClient({ fetch }).pollLogin('q'), { code: 'invalid_base_url' });
});
test('unsupported verification state is explicit, not mistaken for successful login', async () => {
  const fetch: FetchLike = async () => reply({ status: 'need_verifycode' });
  assert.equal((await new WeixinClient({ fetch }).pollLogin('q')).status, 'need_verifycode');
});
test('preserves unquoted uint64 IDs without altering strings', () => {
  assert.deepEqual(parseWeixinJson('{"message_id":18446744073709551615,"text":"message_id:123","nested":{"msg_id":42}}'), {
    message_id: '18446744073709551615', text: 'message_id:123', nested: { msg_id: '42' },
  });
});
test('getUpdates sends cursor and auth; accepts empty successful response without dropping cursor', async () => {
  const fetch: FetchLike = async (_url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer SECRET');
    assert.equal(headers.get('AuthorizationType'), 'ilink_bot_token');
    assert.match(atob(headers.get('X-WECHAT-UIN')!), /^\d+$/);
    assert.equal(JSON.parse(String(init?.body)).get_updates_buf, 'cursor');
    return reply({ ret: 0 });
  };
  assert.deepEqual(await new WeixinClient({ fetch, token: 'SECRET' }).getUpdates('cursor'), { msgs: [], get_updates_buf: 'cursor' });
});
test('getUpdates parses text and preserves large message ID', async () => {
  const fetch: FetchLike = async () => new Response('{"msgs":[{"message_id":18446744073709551615,"from_user_id":"u","item_list":[{"type":1,"text_item":{"text":"hello"}}]}],"get_updates_buf":"next"}');
  const result = await new WeixinClient({ fetch, token: 'SECRET' }).getUpdates('');
  assert.equal(result.msgs[0]?.message_id, '18446744073709551615');
  assert.equal(result.msgs[0]?.item_list?.[0]?.text_item?.text, 'hello');
  assert.equal(result.get_updates_buf, 'next');
});
test('sendText binds reply to recipient/context and stable client ID', async () => {
  const fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.msg, { from_user_id: '', to_user_id: 'owner', client_id: 'stable', message_type: 2, message_state: 2, context_token: 'ctx', item_list: [{ type: 1, text_item: { text: 'hello' } }] });
    return reply({ ret: 0, message_id: '123' });
  };
  assert.deepEqual(await new WeixinClient({ fetch, token: 'SECRET' }).sendText({ toUserId: 'owner', text: 'hello', contextToken: 'ctx', clientId: 'stable' }), { message_id: '123' });
});
test('API failures and malformed responses fail closed without leaking body', async () => {
  for (const body of [{ ret: -14, errmsg: 'SECRET' }, { msgs: 'bad' }, { msgs: [{ item_list: [{ type: '1' }] }] }]) {
    await assert.rejects(new WeixinClient({ token: 'SECRET', fetch: async () => reply(body) }).getUpdates(''), (error: unknown) => error instanceof WeixinError && !error.message.includes('SECRET'));
  }
});
test('response streaming enforces size limit', async () => {
  await assert.rejects(new WeixinClient({ token: 's', fetch: async () => new Response('x'.repeat(1024 * 1024 + 1)) }).getUpdates(''), { code: 'response_too_large' });
});
test('timeout aborts outstanding fetch and is not silently reported as success', async () => {
  const fetch: FetchLike = async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  await assert.rejects(new WeixinClient({ token: 's', fetch, timeoutMs: 5 }).getUpdates(''), { code: 'timeout' });
});
test('invalid credentials cause no network request', async () => {
  let called = false;
  const fetch: FetchLike = async () => { called = true; return reply({}); };
  await assert.rejects(new WeixinClient({ fetch }).getUpdates(''), { code: 'not_connected' });
  assert.equal(called, false);
});

test('CDN upload target must use HTTPS, never follows redirects or hits an outside host',async()=>{
 const {decodeOutboundImage}=await import('../src/image-outbound');
 const image=decodeOutboundImage('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN/8AAAAASUVORK5CYII=');
 const args={toUserId:'owner',image,contextToken:'ctx',clientId:'test-image'};
 let calls=0;
 const bad=new WeixinClient({token:'test-token',fetch:async()=>{
  calls++;return Response.json({upload_full_url:'https://novac2c.cdn.weixin.qq.com.example.org/c2c/upload'});
 }});
 await assert.rejects(()=>bad.sendImage(args));assert.equal(calls,1);
 calls=0;
 const redirected=new WeixinClient({token:'test-token',fetch:async(url,init)=>{
  calls++;assert.equal(init?.redirect,'manual');
  if(String(url).endsWith('getuploadurl'))return Response.json({upload_full_url:'https://novac2c.cdn.weixin.qq.com/c2c/upload'});
  assert.equal(new Headers(init?.headers).get('authorization'),null);
  return Response.redirect('https://example.org/c2c/upload',307);
 }});
 await assert.rejects(()=>redirected.sendImage(args));assert.equal(calls,2);
});

test('large original image validation preserves the input bytes and enforces the decoded limit',async()=>{
 const {decodeOutboundImage,MAX_IMAGE_BYTES}=await import('../src/image-outbound');
 const bytes=Buffer.alloc(3_224_009);
 bytes.set([255,216,255]);bytes.set([255,217],bytes.length-2);
 assert.deepEqual(Buffer.from(decodeOutboundImage(bytes.toString('base64')).bytes),bytes);
 assert.throws(()=>decodeOutboundImage(Buffer.alloc(MAX_IMAGE_BYTES+1).toString('base64')));
 assert.throws(()=>decodeOutboundImage('data:image/jpeg;base64,'+bytes.toString('base64')));
});

test('native file encrypts and uploads exact 1 MB bytes without CDN credentials',async()=>{
 const {createDecipheriv,createHash}=await import('node:crypto');
 const {decodeOutboundFile}=await import('../src/file-outbound');
 const raw=Buffer.alloc(1_000_000,90);
 const file=decodeOutboundFile('压缩测试.zip',raw.toString('base64'));
 let step=0;
 let key='';
 const fetch:FetchLike=async(url,init)=>{
  const u=new URL(String(url));step++;
  if(step===1){
   assert.equal(u.pathname,'/ilink/bot/getuploadurl');
   const a=JSON.parse(String(init?.body));key=a.aeskey;
   assert.equal(a.media_type,3);assert.equal(a.rawsize,raw.length);
   assert.equal(a.filesize,raw.length+16);assert.equal(a.to_user_id,'owner');
   assert.equal(a.rawfilemd5,createHash('md5').update(raw).digest('hex'));
   return reply({upload_param:'encrypted-upload'});
  }
  if(step===2){
   assert.equal(u.hostname,'novac2c.cdn.weixin.qq.com');
   assert.equal(new Headers(init?.headers).has('authorization'),false);
   assert.equal(init?.redirect,'manual');
   const d=createDecipheriv('aes-128-ecb',Buffer.from(key,'hex'),null);
   assert.deepEqual(Buffer.concat([d.update(init?.body as Uint8Array),d.final()]),raw);
   return new Response(null,{headers:{'x-encrypted-param':'encrypted-download'}});
  }
  assert.equal(u.pathname,'/ilink/bot/sendmessage');
  const {msg}=JSON.parse(String(init?.body));
  assert.equal(msg.to_user_id,'owner');assert.equal(msg.context_token,'ctx');assert.equal(msg.client_id,'stable-file');
  assert.deepEqual(msg.item_list,[{type:4,file_item:{file_name:'压缩测试.zip',len:'1000000',media:{
   encrypt_query_param:'encrypted-download',aes_key:Buffer.from(key).toString('base64'),encrypt_type:1}}}]);
  return reply({ret:0});
 };
 await new WeixinClient({token:'token',fetch}).sendFile({toUserId:'owner',file,contextToken:'ctx',clientId:'stable-file'});
 assert.equal(step,3);
});

test('file handler rechecks private binding before CDN upload and before sending',async()=>{
 const {decodeOutboundFile}=await import('../src/file-outbound');
 const file=decodeOutboundFile('test.zip','cGs=');
 let calls=0;let checks=0;
 const client=new WeixinClient({token:'token',fetch:async()=>{
  if(++calls===1)return reply({upload_param:'p'});
  return new Response(null,{headers:{'x-encrypted-param':'d'}});
 }});
 await assert.rejects(client.sendFile({toUserId:'owner',file,contextToken:'ctx',clientId:'file'},async()=>++checks===1),{code:'binding_changed'});
 assert.equal(calls,2);
});
