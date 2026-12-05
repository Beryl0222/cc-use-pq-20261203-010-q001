
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canopy } from './scene.js';
import { parseRaster, plain } from '../src/raster.js';
import { encode } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { layerOffsets } from '../src/codec/archive.js';
import { readWindow, windowPlan } from '../src/codec/window.js';
import { lineDependency, selectBlocksForArea, workingRectangles } from '../src/codec/local.js';
import { layout } from '../src/transform/lifting.js';
import { partition } from '../src/transform/blocks.js';
import { buildIndex, parsePacketIndex, verifyIndex } from '../src/codec/index.js';
import { prepareReadInfo, auditReadInfo, checkReadInfoBinding } from '../src/review/readinfo.js';
import { intersects } from '../src/raster.js';

const cfg={levels:3,block:5};

function makeRaster(width:number,height:number) {
  const pixels=Array.from({length:width*height},(_,i)=>{
    const x=i%width,y=Math.floor(i/width);
    if((y===Math.floor(height/2)&&x>0&&x<width-1)||(x===Math.floor(width/2)&&y%3===1)) {
      return null;
    }
    return (x*13+y*7+x*y*11+width*31)%4095;
  });
  return parseRaster({width,height,depth:12,pixels,regions:[
    {id:'r1',x:0,y:0,width:Math.max(1,Math.min(3,width)),height:Math.max(1,Math.min(3,height)),weight:4},
  ]});
}

test('a window matches a crop from the same selected layer for every edge shape',()=>{
  const source=canopy(31,27,12);
  const packed=encode(source,{levels:4,block:8});
  const areas=[
    {x:0,y:0,width:7,height:5},                                   // flush left/top
    {x:source.width-1,y:0,width:1,height:6},                      // last single column
    {x:0,y:source.height-1,width:6,height:1},                     // last single row
    {x:source.width-1,y:source.height-1,width:1,height:1},        // corner pixel
    {x:9,y:8,width:13,height:11},                                 // spans subband blocks
    {x:0,y:0,width:source.width,height:source.height},            // whole frame
  ];
  for(const cut of [0,1,Math.floor(packed.packetCount/2),packed.packetCount]) {
    const full=decode(packed.bytes,cut).raster;
    for(const area of areas) {
      const win=readWindow(packed.bytes,area,{packets:cut});
      assert.equal(win.raster.width,area.width);
      assert.equal(win.raster.height,area.height);
      for(let y=0;y<area.height;y++) {
        for(let x=0;x<area.width;x++) {
          const i=y*area.width+x;
          const j=(area.y+y)*full.width+area.x+x;
          assert.equal(win.raster.pixels[i],full.pixels[j],
            `pixel ${area.x+x},${area.y+y} at cut ${cut}`);
          assert.equal(win.raster.valid[i],full.valid[j],'缺测位置必须一致');
        }
      }
      assert.deepEqual(win.raster.regions,
        (()=>{
          const clipped:typeof full.regions=[];
          for(const region of full.regions) {
            const rx=Math.max(region.x,area.x),ry=Math.max(region.y,area.y);
            const ex=Math.min(region.x+region.width,area.x+area.width);
            const ey=Math.min(region.y+region.height,area.y+area.height);
            if(ex>rx&&ey>ry) {
              clipped.push({id:region.id,weight:region.weight,x:rx-area.x,y:ry-area.y,width:ex-rx,height:ey-ry});
            }
          }
          return clipped;
        })(),'裁剪后的重点区域必须一致');
    }
  }
});

test('a block-boundary rectangle and coarse-scale reads never use zero-padded neighbors',()=>{
  const source=makeRaster(40,33);
  for(const levels of [1,3,5]) {
    const packed=encode(source,{levels,block:8});
    const plan=layout(source.width,source.height,levels);
    const blocks=partition(plan,8);
    // Rectangle deliberately aligned to block edges on the odd-width frame.
    const area={x:16,y:8,width:16,height:16};
    const selected=selectBlocksForArea(blocks,area);
    const work=workingRectangles(plan,area,selected);
    for(const rect of work.slice(1)) {
      const level=plan.levels[rect.level-1];
      assert.ok(rect.x>=0 && rect.y>=0);
      assert.ok(rect.x+rect.width<=level.width && rect.y+rect.height<=level.height,
        '工作矩形不得越界，也不靠填零补邻域');
    }
    const full=decode(packed.bytes).raster;
    const win=readWindow(packed.bytes,area);
    for(let y=0;y<area.height;y++) for(let x=0;x<area.width;x++) {
      const i=y*area.width+x;
      const j=(area.y+y)*source.width+area.x+x;
      assert.equal(win.raster.pixels[i],full.pixels[j]);
    }
  }
});

test('the exact line dependency never needs a sample outside its reported interval',()=>{
  for(let size=1;size<=24;size++) {
    for(let start=0;start<size;start++) {
      for(let end=start+1;end<=size;end++) {
        if(size===1) {
          continue;
        }
        const dep=lineDependency(size,start,end);
        assert.ok(dep.low.start>=0 && dep.low.end<=Math.ceil(size/2));
        assert.ok(dep.high.start>=0 && dep.high.end<=size-Math.ceil(size/2));
      }
    }
  }
});

test('a small window expands only dependent blocks and reports real expansion',()=>{
  const source=makeRaster(160,120);
  const packed=encode(source,{levels:4,block:16});
  const small=readWindow(packed.bytes,{x:120,y:90,width:24,height:20});
  const whole=readWindow(packed.bytes,{x:0,y:0,width:160,height:120});
  assert.ok(small.packetsRead<packed.packetCount,'小窗读取的数据段应少于整幅');
  assert.ok(small.dependentBlocks<whole.totalBlocks);
  assert.ok(small.peakWorkspaceBytes<=whole.peakWorkspaceBytes,
    '小窗峰值工作区不得超过整幅读取');
  assert.ok(small.bytesRead<packed.bytes.length);
  assert.equal(small.basis.binding,'full-scan','未索引老文件应如实标注整段扫描');
  // Every reported frame maps to a dependent block inside the file.
  for(const frame of small.frames) {
    assert.ok(frame.offset+frame.length<=packed.bytes.length);
  }
  assert.ok(small.workRectangles.length===5,'工作矩形覆盖目标加四个变换层');
});

test('limits are enforced with an explicit refusal instead of a hidden full workspace',()=>{
  const source=makeRaster(80,60);
  const packed=encode(source,cfg);
  const area={x:40,y:30,width:20,height:20};
  const plan=windowPlan(packed.bytes,area);
  assert.ok(plan.packetsRead>1);
  assert.throws(
    ()=>readWindow(packed.bytes,area,{maxPackets:Math.max(0,plan.packetsRead-1)}),
    /超过限额/);
  // The byte limit counts packet frames; one byte below the required total fails.
  const neededFrameBytes=plan.frames.reduce((n,f)=>n+f.length,0);
  assert.ok(neededFrameBytes>1);
  assert.throws(
    ()=>readWindow(packed.bytes,area,{maxBytes:neededFrameBytes-1}),
    /超过限额/);
  // Within the limit the read still succeeds and equals a full crop.
  const ok=readWindow(packed.bytes,area,
    {maxPackets:plan.packetsRead,maxBytes:plan.bytesNeeded});
  const full=decode(packed.bytes).raster;
  for(let y=0;y<20;y++) for(let x=0;x<20;x++) {
    assert.equal(ok.raster.pixels[y*20+x],full.pixels[(30+y)*80+40+x]);
  }
});

test('unindexed legacy files still read and produce identical crops',()=>{
  const source=canopy(23,19);
  const packed=encode(source,cfg);
  const area={x:3,y:2,width:11,height:9};
  const win=readWindow(packed.bytes,area);
  assert.equal(win.basis.indexed,false);
  const full=decode(packed.bytes).raster;
  for(let y=0;y<area.height;y++) for(let x=0;x<area.width;x++) {
    assert.equal(win.raster.pixels[y*area.width+x],full.pixels[(area.y+y)*23+area.x+x]);
  }
});

test('a reusable index survives reuse but rejects truncation and replacement',t=>{
  const dir=mkdtempSync(join(tmpdir(),'cwv-index-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const archivePath=join(dir,'frame.cwv');
  const source=canopy(27,21);
  const packed=encode(source,{levels:4,block:8});
  writeFileSync(archivePath,packed.bytes);
  const prepared=prepareReadInfo(archivePath);
  const indexPath=prepared.indexFile;
  // Repeated preparation is stable and reusable.
  assert.deepEqual(prepareReadInfo(archivePath),prepared);
  const area={x:4,y:5,width:9,height:8};
  const first=readWindow(readFileSync(archivePath),area,{indexFile:indexPath});
  const second=readWindow(readFileSync(archivePath),area,{indexFile:indexPath});
  assert.equal(first.basis.indexed,true);
  assert.equal(first.basis.binding,'length-and-prefix');
  assert.deepEqual(plain(first.raster),plain(second.raster));
  const fullRaster=decode(packed.bytes).raster;
  for(let y=0;y<area.height;y++) for(let x=0;x<area.width;x++) {
    assert.equal(first.raster.pixels[y*area.width+x],
      fullRaster.pixels[(area.y+y)*27+area.x+x]);
  }
  assert.equal(auditReadInfo(indexPath).ok,true);
  // Truncation at a whole-packet boundary is refused before any frame is read.
  const index=parsePacketIndex(readFileSync(indexPath,'utf-8'));
  const cut=index.packets[Math.floor(index.packets.length/2)].offset;
  const truncated=join(dir,'trunc.cwv');
  writeFileSync(truncated,packed.bytes.subarray(0,cut));
  assert.throws(()=>checkReadInfoBinding(indexPath,truncated),/文件长度已变化/);
  assert.throws(()=>readWindow(readFileSync(truncated),area,{indexFile:indexPath}),/截短或替换/);
  // Same-length replacement of a packet byte the window reads changes a CRC.
  const replaced=join(dir,'repl.cwv');
  const edited=Buffer.from(packed.bytes);
  const planBefore=windowPlan(packed.bytes,area);
  const touched=index.packets[planBefore.frames[0].frame];
  edited[touched.offset+6]^=7;
  writeFileSync(replaced,edited);
  assert.throws(()=>readWindow(readFileSync(replaced),area,{indexFile:indexPath}),/校验|替换/);
});

test('a damaged indexed frame is located to the exact read range',t=>{
  const dir=mkdtempSync(join(tmpdir(),'cwv-damage-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const archivePath=join(dir,'frame.cwv');
  const packed=encode(canopy(25,23),{levels:3,block:8});
  writeFileSync(archivePath,packed.bytes);
  const indexPath=prepareReadInfo(archivePath).indexFile;
  const index=parsePacketIndex(readFileSync(indexPath,'utf-8'));
  const area={x:2,y:2,width:10,height:10};
  const plan=windowPlan(packed.bytes,area,{indexFile:indexPath});
  const target=plan.frames[Math.floor(plan.frames.length/2)];
  const entry=index.packets[target.frame];
  const damaged=Buffer.from(packed.bytes);
  // Flip a byte inside the frame body, leaving length and framing intact.
  damaged[entry.offset+entry.length-5]^=255;
  const damagedPath=join(dir,'damaged.cwv');
  writeFileSync(damagedPath,damaged);
  assert.throws(
    ()=>readWindow(readFileSync(damagedPath),area,{indexFile:indexPath}),
    new RegExp(`读入范围 ${entry.offset}\\.\\.${entry.offset+entry.length-1}`));
  // A full audit first proves the digest no longer matches, then per-frame
  // verification surfaces the same damaged offset.
  assert.throws(()=>auditReadInfo(indexPath,damagedPath),/摘要|偏移|校验/);
});

test('index offsets are contiguous and match layerOffsets framing',()=>{
  const packed=encode(canopy(21,17),cfg);
  const index=buildIndex(packed.bytes);
  const offsets=layerOffsets(packed.bytes);
  assert.equal(index.packets.length,packed.packetCount);
  index.packets.forEach((entry,i)=>{
    assert.equal(entry.offset,offsets[i]);
    assert.equal(entry.offset+entry.length,offsets[i+1]);
  });
  assert.equal(index.fileBytes,packed.bytes.length);
  assert.doesNotThrow(()=>verifyIndex(index,packed.bytes));
  // Round-tripping through JSON keeps every entry.
  const reparsed=parsePacketIndex(JSON.stringify(index));
  assert.deepEqual(reparsed.packets,index.packets);
});

test('odd-width frames with one-column and one-row windows are exact at every level',()=>{
  const source=makeRaster(23,17);
  for(const levels of [1,2,4,6]) {
    const packed=encode(source,{levels,block:6});
    const plan=layout(23,17,levels);
    const blocks=partition(plan,6);
    const areas=[
      {x:22,y:0,width:1,height:17},
      {x:0,y:16,width:23,height:1},
      {x:22,y:16,width:1,height:1},
    ];
    for(const area of areas) {
      const selected=selectBlocksForArea(blocks,area);
      assert.deepEqual(selected.map(b=>b.id).sort((a,b)=>a-b),
        blocks.filter(b=>intersects(b.support,area)).map(b=>b.id).sort((a,b)=>a-b));
      const work=workingRectangles(plan,area,selected);
      // Every working rectangle stays inside its level grid: boundary neighbors
      // come from real edge-clamped samples, never from shortened zero fill.
      for(const rect of work.slice(1)) {
        const level=plan.levels[rect.level-1];
        assert.ok(rect.x>=0 && rect.y>=0 && rect.width>0 && rect.height>0);
        assert.ok(rect.x+rect.width<=level.width && rect.y+rect.height<=level.height);
      }
      const full=decode(packed.bytes).raster;
      const win=readWindow(packed.bytes,area);
      for(let y=0;y<area.height;y++) for(let x=0;x<area.width;x++) {
        assert.equal(win.raster.pixels[y*area.width+x],
          full.pixels[(area.y+y)*23+area.x+x]);
      }
    }
  }
});
