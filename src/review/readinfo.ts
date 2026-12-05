
import { readFileSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync, existsSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { guard } from '../raster.js';
import {
  buildIndex, hashBytes, indexFileName, parsePacketIndex, readIndexFile,
  verifyBinding, verifyIndex, type PacketIndex,
} from '../codec/index.js';

// Reusable window-read information stored next to an archive.
//
// prepareReadInfo scans an archive once and writes a sidecar index binding
// every packet frame to its byte range, plus file length, full digest, header
// checksum and per-frame CRCs. Later window reads use the sidecar to pull only
// the frames a rectangle needs. If the archive is truncated or replaced after
// preparation, the binding check fails before any frame is trusted; a damaged
// frame is reported with the exact byte range that failed.

export interface PreparedReadInfo {
  indexFile:string;
  fileBytes:number;
  sha256:string;
  packets:number;
  prefixBytes:number;
}

function atomicWrite(path:string,contents:string):void {
  const target=resolve(path);
  const temporary=target+'.'+randomUUID()+'.tmp';
  const handle=openSync(temporary,'wx',0o600);
  try {
    writeFileSync(handle,contents);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temporary,target);
  const directory=openSync(dirname(target),'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

// Builds and persists a reusable index for the archive at archivePath.
export function prepareReadInfo(archivePath:string,indexPath:string=indexFileName(archivePath)):PreparedReadInfo {
  const bytes=readFileSync(archivePath);
  const index=buildIndex(bytes,resolve(archivePath));
  guard(hashBytes(bytes)===index.sha256,'读取信息摘要自检失败');
  atomicWrite(indexPath,JSON.stringify(index));
  return {
    indexFile:resolve(indexPath),
    fileBytes:index.fileBytes,
    sha256:index.sha256,
    packets:index.packets.length,
    prefixBytes:index.prefixBytes,
  };
}

export function loadReadInfo(indexPath:string):PacketIndex {
  return readIndexFile(indexPath);
}

// Cheap reuse-time check: length and header/mask checksum only, no payload IO.
export function checkReadInfoBinding(indexPath:string,archivePath?:string):
  { ok:true; fileBytes:number; sha256:string } {
  const index=parsePacketIndex(readFileSync(indexPath,'utf-8'));
  const target=archivePath ?? index.source;
  const bytes=readFileSync(target);
  verifyBinding(index,bytes);
  return { ok:true, fileBytes:bytes.length, sha256:index.sha256 };
}

// Full verification: digest plus every indexed frame CRC, with located errors.
export function auditReadInfo(indexPath:string,archivePath?:string):
  { ok:true; framesChecked:number; fileBytes:number; sha256:string } {
  const index=parsePacketIndex(readFileSync(indexPath,'utf-8'));
  const target=archivePath ?? index.source;
  const bytes=readFileSync(target);
  const result=verifyIndex(index,bytes);
  return { ok:true, ...result, fileBytes:bytes.length, sha256:index.sha256 };
}

// Removes a sidecar index (used when an archive is deliberately replaced).
export function removeReadInfo(indexPath:string):boolean {
  if(existsSync(indexPath)) {
    unlinkSync(indexPath);
    return true;
  }
  return false;
}
