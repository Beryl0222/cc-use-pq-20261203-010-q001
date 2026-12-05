
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canopy } from './scene.js';
import { encode } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { layerOffsets } from '../src/codec/archive.js';
import { readWindow, windowPlan } from '../src/codec/window.js';
import { parsePacketIndex } from '../src/codec/index.js';
import { prepareReadInfo, auditReadInfo } from '../src/review/readinfo.js';
import { plain } from '../src/raster.js';

// One odd-width capture reused for every review, matching the maintainer's
// "small branch at the right edge of an odd wide frame" scenario.
const original=canopy(63,43,12);
const settings={levels:4,block:8};
const full=encode(original,settings);
const restored=decode(full.bytes);
assert.deepEqual(plain(restored.raster),plain(original));

const dir=mkdtempSync(join(tmpdir(),'canopy-window-'));
try {
  const archivePath=join(dir,'odd.cwv');
  writeFileSync(archivePath,full.bytes);

  // Two regions on the same odd-width capture: one flush against each border,
  // one spanning several subband blocks.
  const flushLeft={x:0,y:0,width:9,height:9};
  const flushRight={x:original.width-9,y:original.height-9,width:9,height:9};
  const spanning={x:18,y:14,width:27,height:19};

  const report=[];
  for(const [name,area] of [['left-edge',flushLeft],['right-edge',flushRight],['spanning',spanning]] as const) {
    // Change the selected layer (packet count) and confirm exact crop equality.
    for(const cut of [0,Math.floor(full.packetCount/3),full.packetCount]) {
      const reference=decode(full.bytes,cut).raster;
      const win=readWindow(full.bytes,area,{packets:cut});
      for(let y=0;y<area.height;y++) {
        for(let x=0;x<area.width;x++) {
          const i=y*area.width+x;
          const j=(area.y+y)*original.width+area.x+x;
          assert.equal(win.raster.pixels[i],reference.pixels[j],`${name} 像素在层 ${cut} 不一致`);
          assert.equal(win.raster.valid[i],reference.valid[j],`${name} 缺测在层 ${cut} 不一致`);
        }
      }
    }
    const plan=windowPlan(full.bytes,area);
    const win=readWindow(full.bytes,area);
    report.push({
      region:name,
      area,
      dependentBlocks:`${plan.dependentBlocks}/${plan.totalBlocks}`,
      packetsRead:`${win.packetsRead}/${full.packetCount}`,
      bytesRead:win.bytesRead,
      peakWorkspaceBytes:win.peakWorkspaceBytes,
      indexed:win.basis.indexed,
    });
  }

  // Prepare reusable read information for the frequently re-reviewed archive.
  const prepared=prepareReadInfo(archivePath);
  assert.equal(prepared.packets,full.packetCount);
  const indexedWindow=readWindow(readFileSync(archivePath),spanning,
    {indexFile:prepared.indexFile});
  assert.equal(indexedWindow.basis.binding,'length-and-prefix');
  const plainWindow=readWindow(full.bytes,spanning);
  assert.deepEqual(plain(indexedWindow.raster),plain(plainWindow.raster));
  assert.equal(auditReadInfo(prepared.indexFile).ok,true);

  // Truncate whole packets after preparation: the index must refuse to trust
  // the file instead of reading the wrong segments.
  const index=parsePacketIndex(readFileSync(prepared.indexFile,'utf-8'));
  const keep=Math.floor(index.packets.length*0.6);
  const cutOffset=index.packets[keep].offset;
  const truncatedPath=join(dir,'odd-truncated.cwv');
  writeFileSync(truncatedPath,full.bytes.subarray(0,cutOffset));
  let refused='';
  try {
    readWindow(readFileSync(truncatedPath),spanning,{indexFile:prepared.indexFile});
  } catch(error) {
    refused=(error as Error).message;
  }
  assert.ok(/截短或替换/.test(refused),'截短后的文件必须被明确拒绝');

  // A trim-style whole-packet cut (existing capability) still decodes, and a
  // window over it matches a packet-limited full decode of the same prefix.
  const offsets=layerOffsets(full.bytes);
  const prefix=full.bytes.subarray(0,offsets[keep]);
  const trimmedWindow=readWindow(prefix,flushRight,{packets:keep});
  const trimmedReference=decode(full.bytes,keep).raster;
  for(let y=0;y<flushRight.height;y++) {
    for(let x=0;x<flushRight.width;x++) {
      const i=y*flushRight.width+x;
      const j=(flushRight.y+y)*original.width+flushRight.x+x;
      assert.equal(trimmedWindow.raster.pixels[i],trimmedReference.pixels[j]);
    }
  }

  // A damaged frame the spanning window reads is located to its byte range.
  const damagePlan=windowPlan(full.bytes,spanning,{indexFile:prepared.indexFile});
  const target=index.packets[damagePlan.frames[Math.floor(damagePlan.frames.length/2)].frame];
  const damaged=Buffer.from(full.bytes);
  damaged[target.offset+target.length-5]^=255;
  const damagedPath=join(dir,'odd-damaged.cwv');
  writeFileSync(damagedPath,damaged);
  let located='';
  try {
    readWindow(readFileSync(damagedPath),spanning,{indexFile:prepared.indexFile});
  } catch(error) {
    located=(error as Error).message;
  }
  assert.ok(located.includes(`${target.offset}..${target.offset+target.length-1}`),
    '损坏段必须定位到读入范围');

  const wholeWindow=readWindow(full.bytes,{x:0,y:0,width:original.width,height:original.height});
  console.log(JSON.stringify({
    capture:{width:original.width,height:original.height,levels:settings.levels,block:settings.block,
      packets:full.packetCount,bytes:full.bytes.length},
    windows:report,
    fullFramePeakWorkspaceBytes:wholeWindow.peakWorkspaceBytes,
    reusableIndex:{indexFile:prepared.indexFile,sha256:prepared.sha256,packets:prepared.packets},
    truncationRefusal:refused,
    damagedRange:`${target.offset}..${target.offset+target.length-1}`,
  },null,2));
} finally {
  rmSync(dir,{recursive:true,force:true});
}
