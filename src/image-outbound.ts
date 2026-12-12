// WeChat iLink image upload wire format (Tencent openclaw-weixin, MIT).
// AES-128-ECB/PKCS#7 and MD5 here are required by the CDN protocol, not authentication.
import { createCipheriv, createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGE_BASE64 = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const CDN_UPLOAD = 'https://novac2c.cdn.weixin.qq.com/c2c/upload';
export type OutboundImage = { bytes: Uint8Array<ArrayBuffer>; format: 'png' | 'jpeg' };

export function decodeOutboundImage(value: string): OutboundImage {
 const bad=()=>new Error('Expected a PNG or JPEG image, at most 4 MiB, as standard base64');
 if(!value.length || value.length>MAX_IMAGE_BASE64 || value.length%4)throw bad();
 const bytes=Buffer.from(value,'base64');
 // Node's decoder accepts whitespace and URL-safe variants. Require canonical
 // base64 without a per-byte JS loop; large originals run on the free Worker.
 if(bytes.length>MAX_IMAGE_BYTES || bytes.toString('base64')!==value)throw bad();
 if(bytes.length>=24 && [137,80,78,71,13,10,26,10].every((n,i)=>bytes[i]===n) &&
    bytes.toString('ascii',12,16)==='IHDR')return {bytes,format:'png'};
 if(bytes.length>=5 && bytes[0]===255 && bytes[1]===216 && bytes[2]===255 &&
    bytes.at(-2)===255 && bytes.at(-1)===217)return {bytes,format:'jpeg'};
 throw bad();
}

export function prepareImage(image:OutboundImage) {
 return prepareMedia(image.bytes,1);
}

export function prepareMedia(bytes:Uint8Array<ArrayBuffer>,mediaType:1|3) {
 const aesKey=crypto.getRandomValues(new Uint8Array(16));
 const fileKey=crypto.getRandomValues(new Uint8Array(16));
 const hex=(key:Uint8Array)=>Array.from(key,n=>n.toString(16).padStart(2,'0')).join('');
 const aeskey=hex(aesKey);
 const cipher=createCipheriv('aes-128-ecb',aesKey,null);
 const body=cipher.update(bytes);
 const tail=cipher.final();
 const ciphertext=new Uint8Array(body.length+tail.length);
 ciphertext.set(body);ciphertext.set(tail,body.length);
 return {
  ciphertext,
  aesKeyBase64:btoa(aeskey),
  upload:{filekey:hex(fileKey),media_type:mediaType,rawsize:bytes.byteLength,
   rawfilemd5:createHash('md5').update(bytes).digest('hex'),filesize:ciphertext.byteLength,
   no_need_thumb:true,aeskey},
 };
}

export function imageUploadUrl(full:unknown,param:unknown,filekey:string): URL {
 if(full!==undefined && typeof full!=='string')throw new Error('Invalid WeChat CDN URL');
 if(typeof full==='string' && full.trim()){
  const url=new URL(full);
  const host=url.hostname;
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||
     !(host==='novac2c.cdn.weixin.qq.com'||host.endsWith('.cdn.weixin.qq.com'))||
     !url.pathname.startsWith('/c2c/')||url.href.length>8192)throw new Error('Invalid WeChat CDN URL');
  return url;
 }
 if(typeof param!=='string'||!param||param.length>4096)throw new Error('Invalid upload parameter');
 const url=new URL(CDN_UPLOAD);
 url.searchParams.set('encrypted_query_param',param);
 url.searchParams.set('filekey',filekey);
 return url;
}
