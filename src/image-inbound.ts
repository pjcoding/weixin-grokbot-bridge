// Inbound iLink CDN protocol: https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md
import {createDecipheriv} from 'node:crypto';
import {Buffer} from 'node:buffer';
export const MAX_INBOUND_BYTES=2*1024*1024;
const MAX_CIPHERTEXT=MAX_INBOUND_BYTES+16;
const CDN='https://novac2c.cdn.weixin.qq.com/c2c/download';
export const MAX_INBOUND_ATTACHMENTS=8;
export const ATTACHMENT_TTL_MS=24*60*60*1000;
export type MediaReference={kind:'image'|'file';name:string;url:string;key?:string;size?:number};
export type AttachmentPayload={kind:'image'|'file';name:string;mimeType:string;size:number;base64:string};

const obj=(x:unknown):Record<string,unknown>|null=>x&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:null;
function trustedDownloadUrl(full:unknown,param:unknown):URL|null{
 if(typeof full==='string'&&full.trim()){
  if(full.length>8192)return null;
  let u:URL;try{u=new URL(full);}catch{return null;}
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||
     !(u.hostname==='novac2c.cdn.weixin.qq.com'||u.hostname.endsWith('.cdn.weixin.qq.com'))||
     !u.pathname.startsWith('/c2c/'))return null;
  return u;
 }
 if(typeof param!=='string'||!param||param.length>4096)return null;
 const u=new URL(CDN);u.searchParams.set('encrypted_query_param',param);return u;
}
function mediaKey(value:unknown):string|null{
 if(typeof value!=='string'||!value||value.length>48)return null;
 if(/^[a-f0-9]{32}$/i.test(value))return value.toLowerCase();
 if(!/^[A-Za-z0-9+/]+={0,2}$/.test(value))return null;
 const b=Buffer.from(value,'base64');
 if(b.length===16)return b.toString('hex');
 if(b.length===32&&/^[a-f0-9]{32}$/i.test(b.toString('ascii')))return b.toString('ascii').toLowerCase();
 return null;
}
export function parseMediaReference(item:Record<string,unknown>):MediaReference|null{
 if(item.type!==2&&item.type!==4)return null;
 const kind=item.type===2?'image':'file';
 const detail=obj(kind==='image'?item.image_item:item.file_item);
 const media=obj(detail?.media);
 if(!detail||!media)return null;
 const url=trustedDownloadUrl(media.full_url,media.encrypt_query_param);
 if(!url)return null;
 const raw=kind==='image'?(detail.aeskey??media.aes_key):media.aes_key;
 const key=mediaKey(raw);
 if(!key&&(kind==='file'||raw!==undefined))return null;
 const name=kind==='image'?'微信图片':(typeof detail.file_name==='string'?detail.file_name
  .replace(/[\\/\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'_').trim().slice(0,160):'')||'微信文件';
 const len=detail.len;
 const size=kind==='file'&&(typeof len==='number'||typeof len==='string'&&/^\d{1,12}$/.test(len))?Number(len):undefined;
 return {kind,name,url:url.href,...(key?{key}:{}),...(Number.isSafeInteger(size)&&size!>=0?{size}:{})};
}
function imageType(b:Buffer):string|undefined{
 if(b.length>=24&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.toString('ascii',12,16)==='IHDR')return 'image/png';
 if(b.length>=5&&b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
 if(b.length>=12&&/^(GIF89a|GIF87a)$/.test(b.toString('ascii',0,6)))return 'image/gif';
 if(b.length>=16&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'image/webp';
}
function fileType(name:string,b:Buffer):string{
 const image=imageType(b);if(image)return image;
 if(b.toString('ascii',0,5)==='%PDF-')return 'application/pdf';
 const types:Record<string,string>={txt:'text/plain',md:'text/markdown',csv:'text/csv',json:'application/json',log:'text/plain'};
 const type=types[name.split('.').at(-1)?.toLowerCase()??''];
 if(!type||b.includes(0))return 'application/octet-stream';
 try{new TextDecoder('utf-8',{fatal:true}).decode(b);return type;}catch{return 'application/octet-stream';}
}
export async function downloadAttachment(ref:MediaReference,fetcher:typeof fetch=fetch):Promise<AttachmentPayload>{
 if(ref.size!==undefined&&ref.size>MAX_INBOUND_BYTES)throw new Error('attachment_too_large');
 const url=trustedDownloadUrl(ref.url,undefined);
 if(!url)throw new Error('untrusted_attachment_url');
 const response=await fetcher(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(15000)});
 if(!response.ok||!response.body){await response.body?.cancel();throw new Error('attachment_unavailable');}
 if(Number(response.headers.get('content-length'))>MAX_CIPHERTEXT){await response.body.cancel();throw new Error('attachment_too_large');}
 const reader=response.body.getReader();
 const chunks:Uint8Array[]=[];let total=0;
 try{
  while(true){const r=await reader.read();if(r.done)break;total+=r.value.byteLength;
   if(total>MAX_CIPHERTEXT){await reader.cancel();throw new Error('attachment_too_large');}
   chunks.push(r.value);
  }
 }finally{reader.releaseLock();}
 let bytes=Buffer.concat(chunks,total);
 if(ref.key){
  const d=createDecipheriv('aes-128-ecb',Buffer.from(ref.key,'hex'),null);
  bytes=Buffer.concat([d.update(bytes),d.final()]);
 }
 if(!bytes.length||bytes.length>MAX_INBOUND_BYTES)throw new Error('attachment_too_large');
 if(ref.size!==undefined&&ref.size>0&&ref.size!==bytes.length)throw new Error('attachment_size_mismatch');
 const mimeType=ref.kind==='image'?imageType(bytes):fileType(ref.name,bytes);
 if(!mimeType)throw new Error('unsupported_image_type');
 return {kind:ref.kind,name:ref.name,mimeType,size:bytes.length,base64:bytes.toString('base64')};
}
