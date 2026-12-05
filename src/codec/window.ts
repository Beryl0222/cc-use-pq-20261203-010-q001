
import { guard, rect, type Raster, type Rect } from '../raster.js';
import { layout } from '../transform/lifting.js';
import { partition, cursors, type Block } from '../transform/blocks.js';
import { readArchivePrefix, unpack, type Archive, type Packet } from './archive.js';
import { ByteReader, crc32 } from './bits.js';
import { next, type BlockState } from './decode.js';
import {
  inverseRegion, selectBlocksForArea, workingRectangles,
  WorkspaceMeter, type LocalCoefficient, type WorkRect,
} from './local.js';
import {
  buildIndex, hashBytes, readIndexFile, readIndexedFrame,
  type PacketIndex,
} from './index.js';

export interface WindowLimits {
  maxPackets?:number;
  maxBytes?:number;
}

export interface ReadFrame {
  frame:number;
  block:number;
  plane:number;
  offset:number;
  length:number;
  bytes:number;
}

export interface WindowBasis {
  indexed:boolean;
  indexFile?:string;
  source:string;
  fileBytes:number;
  sha256:string;
  binding:'full'|'length-and-prefix'|'full-scan';
  packetLimit:number;
  archivePackets:number;
  levels:number;
  blockEdge:number;
}

export interface WindowReport {
  raster:Raster;
  packetsRead:number;
  bytesRead:number;
  peakWorkspaceBytes:number;
  dependentBlocks:number;
  totalBlocks:number;
  activeBlocks:number;
  clipped:number;
  workRectangles:WorkRect[];
  frames:ReadFrame[];
  basis:WindowBasis;
}

interface FrameSource {
  indexed:boolean;
  index:PacketIndex;
  archive:Archive;
  bytes:Uint8Array;
  binding:WindowBasis['binding'];
}

// Memory-only source used by tests and by unindexed files. A full scan is
// unavoidable for an unindexed file because packet frames are variable length;
// that scan is reported honestly (binding 'full-scan') instead of silently
// hiding a full workspace read. With an index, only the header/mask prefix is
// parsed and packet frames are verified individually when actually read, so a
// damaged frame is reported at its exact byte range rather than at scan time.
function openSource(bytes:Uint8Array,indexPath?:string):FrameSource {
  if(indexPath) {
    const index=readIndexFile(indexPath);
    // Cheap binding: exact length plus header/mask CRC. Payload frames are
    // CRC-checked individually when a window actually reads them.
    verifyBindingLight(index,bytes);
    const prefix=readArchivePrefix(bytes);
    guard(index.packets.length<=1_000_000,'读取信息段数量超限');
    guard(index.header.width===prefix.header.width &&
      index.header.height===prefix.header.height &&
      index.header.levels===prefix.header.levels &&
      index.header.block===prefix.header.block,
      '读取信息与封装配置不一致');
    const archive:Archive={ header:prefix.header, mask:prefix.mask,
      packets:index.packets.map(entry=>({ block:entry.block, plane:entry.plane,
        data:new Uint8Array(0) })), length:bytes.length, prefixBytes:prefix.prefixBytes };
    return { indexed:true, index, archive, bytes, binding:'length-and-prefix' };
  }
  const index=buildIndex(bytes);
  return { indexed:false, index, archive:unpack(bytes), bytes, binding:'full-scan' };
}

function verifyBindingLight(index:PacketIndex,bytes:Uint8Array):void {
  // Inline the length/prefix check without importing the internal helper name.
  guard(bytes.length===index.fileBytes,
    `文件长度已变化（读取信息记录 ${index.fileBytes} 字节，实际 ${bytes.length} 字节），文件可能被截短或替换`);
  const prefixCrc=crc32(bytes.subarray(4,index.prefixBytes-4));
  guard(prefixCrc===index.prefixCrc32,'封装头或有效位图与读取信息不一致，文件可能已被替换');
}

// Parses one packet frame and validates block/plane against the index entry.
function packetFromFrame(wire:Uint8Array,expected:{block:number;plane:number}):Packet {
  const reader=new ByteReader(wire);
  const length=reader.u32();
  const body=reader.take(length);
  reader.u32(); // CRC already verified by readIndexedFrame / buildIndex scan
  guard(reader.remaining===0,'数据段帧存在多余字节');
  const data=new ByteReader(body);
  const block=data.variable(200_000);
  const plane=data.u8();
  guard(block===expected.block && plane===expected.plane,'数据段帧头与读取信息不一致');
  return { block, plane, data:data.take(data.remaining) };
}

export function planWindow(archive:Archive,area:Rect) {
  const plan=layout(archive.header.width,archive.header.height,archive.header.levels);
  const blocks=partition(plan,archive.header.block);
  const target=rect(area,plan.width,plan.height);
  const selected=selectBlocksForArea(blocks,target);
  const work=workingRectangles(plan,target,selected);
  const needed=new Set(selected.map(block=>block.id));
  return { plan, blocks, target, work, needed };
}

export interface WindowOptions extends WindowLimits {
  packets?:number;
  indexFile?:string;
}

function overlapRect(a:Rect,b:Rect):Rect|null {
  const x=Math.max(a.x,b.x);
  const y=Math.max(a.y,b.y);
  const endX=Math.min(a.x+a.width,b.x+b.width);
  const endY=Math.min(a.y+a.height,b.y+b.height);
  return endX>x && endY>y ? { x, y, width:endX-x, height:endY-y } : null;
}

export function readWindow(bytes:Uint8Array,area:Rect,options:WindowOptions={}):WindowReport {
  const source=openSource(bytes,options.indexFile);
  const { archive, index }=source;
  const packetLimit=options.packets ?? archive.packets.length;
  guard(Number.isSafeInteger(packetLimit) && packetLimit>=0 && packetLimit<=archive.packets.length,
    '细化层数量越界');
  const { plan, blocks, target, work, needed }=planWindow(archive,area);
  // Frame numbers (archive order) touching a dependent block within the layer.
  // The ordering is the global packet order, so the chosen frames are exactly
  // the subset a full packet-limited decode would apply to these blocks.
  const chosenFrames:number[]=[];
  for(let frame=0;frame<packetLimit;frame++) {
    if(needed.has(index.packets[frame].block)) {
      chosenFrames.push(frame);
    }
  }
  const wantedBytes=chosenFrames.reduce((total,frame)=>total+index.packets[frame].length,0);
  if(options.maxPackets!==undefined) {
    guard(chosenFrames.length<=options.maxPackets,
      `窗口读取需要 ${chosenFrames.length} 个数据段，超过限额 ${options.maxPackets}；请放宽限额或缩小矩形，本工具不会改用整幅工作区`);
  }
  if(options.maxBytes!==undefined) {
    guard(wantedBytes<=options.maxBytes,
      `窗口读取需要 ${wantedBytes} 字节数据段，超过限额 ${options.maxBytes}；请放宽限额或缩小矩形，本工具不会改用整幅工作区`);
  }
  const meter=new WorkspaceMeter();
  const state=new Map<number,BlockState>();
  const framesRead:ReadFrame[]=[];
  let bytesRead=archive.prefixBytes;
  const blockById=new Map<number,Block>(blocks.map(block=>[block.id,block]));
  for(const frame of chosenFrames) {
    const entry=index.packets[frame];
    const wire=source.indexed ? readIndexedFrame(index,bytes,frame)
      : bytes.subarray(entry.offset,entry.offset+entry.length);
    const packet=packetFromFrame(wire,entry);
    const block=blockById.get(packet.block);
    guard(block,'封装存在未知系数块');
    state.set(packet.block,next(state.get(packet.block),packet,block));
    framesRead.push({ frame, block:packet.block, plane:packet.plane,
      offset:entry.offset, length:entry.length, bytes:entry.length });
    bytesRead+=entry.length;
  }
  // Block coefficient states are part of the real peak working set.
  let blockStateBytes=0;
  const coefficients:LocalCoefficient[]=[];
  for(const item of state.values()) {
    blockStateBytes+=item.values.length*4;
    const offsets=cursors(item.block,plan.width);
    offsets.forEach((offset,i)=>{
      coefficients.push({ level:item.block.band.level,
        x:offset%plan.width, y:Math.floor(offset/plan.width), value:item.values[i] });
    });
  }
  meter.holdBytes(blockStateBytes);
  const pixels=inverseRegion(plan,work,target,coefficients,meter);
  meter.releaseBytes(blockStateBytes);
  const max=(1<<archive.header.depth)-1;
  let clipped=0;
  const valid=new Uint8Array(target.width*target.height);
  for(let y=0;y<target.height;y++) {
    for(let x=0;x<target.width;x++) {
      const i=y*target.width+x;
      const master=(target.y+y)*plan.width+target.x+x;
      if(!archive.mask[master]) {
        pixels[i]=0;
      } else {
        valid[i]=1;
        if(pixels[i]<0 || pixels[i]>max) {
          clipped++;
          pixels[i]=Math.max(0,Math.min(max,pixels[i]));
        }
      }
    }
  }
  const regions=archive.header.regions.flatMap(place=>{
    const clippedRegion=overlapRect(place,target);
    return clippedRegion
      ? [{ ...clippedRegion, x:clippedRegion.x-target.x, y:clippedRegion.y-target.y,
        id:place.id, weight:place.weight }]
      : [];
  });
  const raster:Raster={ width:target.width, height:target.height, depth:archive.header.depth,
    pixels, valid, regions };
  return {
    raster,
    packetsRead:chosenFrames.length,
    bytesRead,
    peakWorkspaceBytes:meter.peak,
    dependentBlocks:needed.size,
    totalBlocks:blocks.length,
    activeBlocks:state.size,
    clipped,
    workRectangles:work,
    frames:framesRead,
    basis:{
      indexed:source.indexed,
      indexFile:options.indexFile,
      source:index.source,
      fileBytes:bytes.length,
      sha256:hashBytes(bytes),
      binding:source.binding,
      packetLimit,
      archivePackets:archive.packets.length,
      levels:archive.header.levels,
      blockEdge:archive.header.block,
    },
  };
}

// Dependency-only view: no payload is decoded, so reviewers can size a window
// before committing to a read.
export function windowPlan(bytes:Uint8Array,area:Rect,
  options:{indexFile?:string;packets?:number}={}) {
  const source=openSource(bytes,options.indexFile);
  const { archive, index }=source;
  const limit=options.packets ?? archive.packets.length;
  const { target, work, needed, blocks, plan }=planWindow(archive,area);
  const frames:ReadFrame[]=[];
  for(let frame=0;frame<limit;frame++) {
    const entry=index.packets[frame];
    if(needed.has(entry.block)) {
      frames.push({ frame, block:entry.block, plane:entry.plane,
        offset:entry.offset, length:entry.length, bytes:entry.length });
    }
  }
  return {
    area:target,
    levels:plan.levels.length,
    workRectangles:work,
    totalBlocks:blocks.length,
    dependentBlocks:needed.size,
    dependentBlockIds:[...needed].sort((a,b)=>a-b),
    frames,
    packetsRead:frames.length,
    bytesNeeded:archive.prefixBytes+frames.reduce((n,frame)=>n+frame.length,0),
    basis:{
      indexed:source.indexed,
      indexFile:options.indexFile,
      source:index.source,
      fileBytes:bytes.length,
      sha256:hashBytes(bytes),
      binding:source.binding,
      packetLimit:limit,
      archivePackets:archive.packets.length,
      levels:archive.header.levels,
      blockEdge:archive.header.block,
    } satisfies WindowBasis,
  };
}
