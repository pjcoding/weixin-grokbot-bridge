import {Buffer} from 'node:buffer';

export const MAX_FILE_BYTES=2*1024*1024;
export const MAX_FILE_BASE64=4*Math.ceil(MAX_FILE_BYTES/3);
export type OutboundFile={name:string;bytes:Uint8Array<ArrayBuffer>};

export function decodeOutboundFile(name:string,value:string):OutboundFile {
 const normalized=name.normalize('NFC');
 if(!normalized || normalized!==normalized.trim() || normalized.startsWith('.') || normalized.endsWith('.') ||
    /[\\/:*?"<>|\p{C}\p{Zl}\p{Zp}]/u.test(normalized) || Buffer.byteLength(normalized,'utf8')>180)
  throw new Error('Invalid attachment filename');
 const bad=()=>new Error('Expected a nonempty file of at most 2 MiB as standard base64');
 if(!value.length || value.length>MAX_FILE_BASE64 || value.length%4)throw bad();
 const bytes=Buffer.from(value,'base64');
 if(!bytes.length || bytes.length>MAX_FILE_BYTES || bytes.toString('base64')!==value)throw bad();
 return {name:normalized,bytes};
}
