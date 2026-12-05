
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { guard, integer, object, tag } from '../raster.js';
import { ByteReader, crc32 } from './bits.js';
import { maxPackets, maxArchiveBytes, unpack, type Header } from './archive.js';
import { maxPlane } from './planes.js';

// Reusable read information for an archive.
//
// An index records where every packet frame starts inside the file together
// with enough binding evidence (file length, full-file digest, header and
// per-frame checksums) that a later window read can verify the file was
// neither truncated nor replaced, and can point a damaged packet at the exact
// byte range that failed.

export interface PacketIndexEntry {
  block:number;
  plane:number;
  offset:number;
  length:number;
  crc32:number;
}

export interface PacketIndex {
  schema:1;
  source:string;
  fileBytes:number;
  sha256:string;
  prefixBytes:number;
  prefixCrc32:number;
  header:Header;
  packets:PacketIndexEntry[];
}

export function hashBytes(bytes:Uint8Array):string {
  return createHash('sha256').update(bytes).digest('hex');
}

// The prefix stores its CRC over the body that starts after the 4-byte magic.
function crcOfPrefix(bytes:Uint8Array,prefixBytes:number):number {
  return crc32(bytes.subarray(4,prefixBytes-4));
}

// Scans every packet frame without keeping the payloads, returning offsets,
// framing metadata and checksums. Fails on truncation or framing corruption
// with the byte range reached when the failure happened.
export function buildIndex(bytes:Uint8Array,source='<memory>'):PacketIndex {
  guard(bytes.length<=maxArchiveBytes,'封装超过读取上限');
  const archive=unpack(bytes);
  const reader=new ByteReader(bytes);
  reader.take(archive.prefixBytes);
  const entries:PacketIndexEntry[]=[];
  while(reader.remaining) {
    const frameStart=reader.position;
    let length:number;
    try {
      length=reader.u32();
    } catch {
      throw new Error(`数据段长度在偏移 ${frameStart} 处被截断（文件长度 ${bytes.length}）`);
    }
    guard(length>=3 && length<=8200,`偏移 ${frameStart} 的编码段长度无效`);
    guard(reader.remaining>=length+4,
      `偏移 ${frameStart} 的编码段被截断（需要 ${length+8} 字节，仅剩 ${reader.remaining}）`);
    const check=crc32(reader.take(length));
    const stored=reader.u32();
    guard(check===stored,`偏移 ${frameStart}..${reader.position-1} 的编码段校验失败`);
    // Re-read framing metadata for block/plane without decoding the payload.
    const probe=new ByteReader(bytes.subarray(frameStart+4,frameStart+4+length));
    const block=probe.variable(200_000);
    const plane=integer(probe.u8(),0,maxPlane,'plane');
    entries.push({ block, plane, offset:frameStart, length:length+8, crc32:stored });
    guard(entries.length<maxPackets,'编码段过多');
  }
  guard(entries.length===archive.packets.length,'封装索引与实际编码段数量不符');
  return {
    schema:1,
    source,
    fileBytes:bytes.length,
    sha256:hashBytes(bytes),
    prefixBytes:archive.prefixBytes,
    prefixCrc32:crcOfPrefix(bytes,archive.prefixBytes),
    header:archive.header,
    packets:entries,
  };
}

export function indexToJson(index:PacketIndex):string {
  return JSON.stringify(index);
}

function parseHeader(value:unknown):Header {
  const row=object(value,'读取信息封装头');
  const width=integer(row.width,1,2048,'width');
  const height=integer(row.height,1,2048,'height');
  const depth=integer(row.depth,8,14,'depth');
  const levels=integer(row.levels,1,6,'levels');
  const block=integer(row.block,4,64,'block');
  guard(Array.isArray(row.regions),'读取信息封装头缺少重点区域列表');
  const names=new Set<string>();
  const regions=(row.regions as unknown[]).map((raw)=>{
    const item=object(raw,'重点区域');
    const id=tag(item.id,'region');
    guard(!names.has(id),'重点区域编号重复');
    names.add(id);
    const x=integer(item.x,0,width-1,'x');
    const y=integer(item.y,0,height-1,'y');
    return { id, x, y,
      width:integer(item.width,1,width-x,'width'),
      height:integer(item.height,1,height-y,'height'),
      weight:integer(item.weight,1,16,'weight') };
  });
  return { width, height, depth, levels, block, regions };
}

function parseIndex(value:unknown):PacketIndex {
  const row=object(value,'窗口读取信息');
  guard(row.schema===1,'不支持的窗口读取信息版本');
  const source=row.source;
  guard(typeof source==='string' && source.length>0 && source.length<=4096,'读取信息缺少来源说明');
  const fileBytes=integer(row.fileBytes,1,maxArchiveBytes,'fileBytes');
  const prefixBytes=integer(row.prefixBytes,16,fileBytes,'prefixBytes');
  const sha256=row.sha256;
  guard(typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256),'摘要格式无效');
  const prefixCrc32=row.prefixCrc32;
  guard(typeof prefixCrc32==='number' && Number.isInteger(prefixCrc32) && prefixCrc32>=0,
    '前缀校验和无效');
  guard(Array.isArray(row.packets) && row.packets.length<=maxPackets,'读取信息的段列表无效');
  let cursor=prefixBytes;
  const packets=row.packets.map((raw:unknown)=>{
    const item=object(raw,'数据段索引');
    const block=integer(item.block,0,200_000,'block');
    const plane=integer(item.plane,0,maxPlane,'plane');
    const offset=integer(item.offset,0,maxArchiveBytes,'offset');
    const length=integer(item.length,8,8204,'length');
    const checksum=item.crc32;
    guard(typeof checksum==='number' && Number.isInteger(checksum) && checksum>=0,'数据段校验和无效');
    guard(offset===cursor,'数据段偏移不连续，读取信息已损坏');
    cursor+=length;
    return { block, plane, offset, length, crc32:checksum };
  });
  return { schema:1, source, fileBytes, sha256, prefixBytes, prefixCrc32,
    header:parseHeader(row.header), packets };
}

export function parsePacketIndex(text:string):PacketIndex {
  try {
    return parseIndex(JSON.parse(text));
  } catch(error) {
    if(error instanceof SyntaxError) {
      throw new Error('窗口读取信息 JSON 内容无效');
    }
    throw error;
  }
}

export function writeIndexFile(path:string,index:PacketIndex):void {
  writeFileSync(path,indexToJson(index));
}

export function readIndexFile(path:string):PacketIndex {
  return parsePacketIndex(readFileSync(path,'utf-8'));
}

// Cheap binding check that never reads packet payloads: the file must still
// have exactly the recorded length and the same header/mask checksum.
export function verifyBinding(index:PacketIndex,bytes:Uint8Array):void {
  guard(bytes.length===index.fileBytes,
    `文件长度已变化（读取信息记录 ${index.fileBytes} 字节，实际 ${bytes.length} 字节），文件可能被截短或替换`);
  guard(crcOfPrefix(bytes,index.prefixBytes)===index.prefixCrc32,
    '封装头或有效位图与读取信息不一致，文件可能已被替换');
}

// Full verification including the digest and every indexed frame checksum.
export function verifyIndex(index:PacketIndex,bytes:Uint8Array):{framesChecked:number} {
  verifyBinding(index,bytes);
  guard(hashBytes(bytes)===index.sha256,'文件摘要与读取信息不一致，文件已被替换');
  for(const entry of index.packets) {
    guard(entry.offset+entry.length<=bytes.length,
      `数据段偏移 ${entry.offset} 超出文件长度`);
    const frame=bytes.subarray(entry.offset,entry.offset+entry.length);
    guard(crc32(frame.subarray(4,entry.length-4))===entry.crc32,
      `偏移 ${entry.offset}..${entry.offset+entry.length-1} 的数据段校验失败`);
  }
  return { framesChecked:index.packets.length };
}

// Reads one indexed frame and verifies its checksum against the index.
export function readIndexedFrame(index:PacketIndex,bytes:Uint8Array,frame:number):Uint8Array {
  const entry=index.packets[frame];
  guard(entry,`数据段编号 ${frame} 超出读取信息范围`);
  guard(entry.offset+entry.length<=bytes.length,
    `文件在数据段 ${frame} 前被截断（需要偏移 ${entry.offset}+${entry.length}，文件长度 ${bytes.length}）`);
  const frameBytes=bytes.subarray(entry.offset,entry.offset+entry.length);
  guard(crc32(frameBytes.subarray(4,entry.length-4))===entry.crc32,
    `读入范围 ${entry.offset}..${entry.offset+entry.length-1}（数据段 ${frame}，块 ${entry.block} 位平面 ${entry.plane}）校验失败`);
  return frameBytes;
}

export function indexFileName(archivePath:string):string {
  return archivePath+'.cwi-index.json';
}
