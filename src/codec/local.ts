
import { guard, intersects, type Rect } from '../raster.js';
import type { Layout } from '../transform/lifting.js';
import type { Block } from '../transform/blocks.js';

// Region-local inverse wavelet transform.
//
// The full inverse (transform/lifting.ts) rewrites every coefficient of a
// level grid in place. A window read only needs the pixels of one rectangle,
// so this module inverts just the coefficient blocks whose stencil support
// reaches that rectangle, over bounded per-level rectangles. The lifting
// stencil reaches at most 3*(stride-1) samples to each side (see stencil() in
// transform/lifting.ts, used to compute block.support); edge clamping repeats
// the real boundary sample, so a segment never needs a fabricated zero
// neighbor and the last single row or column is handled exactly.

export interface WorkRect extends Rect {
  level:number;
}

function intersect(a:Rect,b:Rect):Rect|null {
  const x=Math.max(a.x,b.x);
  const y=Math.max(a.y,b.y);
  const endX=Math.min(a.x+a.width,b.x+b.width);
  const endY=Math.min(a.y+a.height,b.y+b.height);
  return endX>x && endY>y ? { x, y, width:endX-x, height:endY-y } : null;
}

// Blocks whose stencil support can influence the requested rectangle. This is
// the same support test inspect() uses, expressed on already-partitioned
// blocks so the window reads exactly the blocks a crop depends on.
export function selectBlocksForArea(blocks:Block[],area:Rect):Block[] {
  return blocks.filter(block=>intersects(block.support,area));
}

// Bounded working rectangle per level: the union of the band rectangles of the
// selected blocks on that level, extended over the whole low-low quadrant that
// inverting this level reconstructs. work[0] is the requested pixel rectangle.
// The union stays inside each level grid, so every local segment index is a
// real coefficient resolved with full-line edge clamping (never zero-filled).
export function workingRectangles(plan:Layout,area:Rect,selected:Block[]):WorkRect[] {
  const work:WorkRect[]=[{ ...area, level:0 }];
  for(let k=1;k<=plan.levels.length;k++) {
    const level=plan.levels[k-1];
    const grid={ x:0, y:0, width:level.width, height:level.height };
    const members=selected.filter(block=>block.band.level===k);
    if(members.length===0) {
      work.push({ x:0, y:0, width:0, height:0, level:k });
      continue;
    }
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    const include=(r:Rect)=>{
      x0=Math.min(x0,r.x);
      y0=Math.min(y0,r.y);
      x1=Math.max(x1,r.x+r.width);
      y1=Math.max(y1,r.y+r.height);
    };
    for(const block of members) {
      include({ x:block.band.x+block.x, y:block.band.y+block.y,
        width:block.width, height:block.height });
    }
    // Inverting level k reconstructs the full low-low quadrant (the input grid
    // of the next finer level). Include it so the local inverse has every
    // low-band coefficient it writes, even when only a detail block was picked.
    include({ x:0, y:0, width:level.lowWidth, height:level.lowHeight });
    const rect=intersect({ x:x0, y:y0, width:x1-x0, height:y1-y0 },grid)!;
    work.push({ ...rect, level:k });
  }
  return work;
}

// Retained for diagnostics: the exact 1-D input dependency of inverseLine for
// output indices [outStart,outEnd). Returns low indices [0,low) and high
// indices [low,size) relative to the full line.
export interface Interval {
  start:number;
  end:number;
}

const emptyInterval:Interval={start:0,end:0};

function union(a:Interval,b:Interval):Interval {
  if(a.end<=a.start) {
    return { ...b };
  }
  if(b.end<=b.start) {
    return { ...a };
  }
  return { start:Math.min(a.start,b.start), end:Math.max(a.end,b.end) };
}

export function lineDependency(size:number,outStart:number,outEnd:number):{low:Interval;high:Interval} {
  guard(size>=1 && outStart>=0 && outEnd<=size && outEnd>outStart,'线段依赖范围无效');
  const low=Math.ceil(size/2);
  const high=size-low;
  let lowUsed:Interval={ ...emptyInterval };
  let highUsed:Interval={ ...emptyInterval };
  const addLow=(j:number)=>{ lowUsed=union(lowUsed,{start:j,end:j+1}); };
  const addHigh=(j:number)=>{ if(high>0) { highUsed=union(highUsed,{start:j,end:j+1}); } };
  for(let c=outStart;c<outEnd;c++) {
    const j=c>>1;
    addLow(j);
    if((c&1)===0) {
      addHigh(Math.max(0,j-1));
      addHigh(Math.min(j,high-1));
    } else {
      addHigh(j);
      const neighbour=Math.min(j+1,low-1);
      addLow(neighbour);
      addHigh(Math.max(0,j-1));
      addHigh(Math.min(j,high-1));
      addHigh(Math.max(0,neighbour-1));
      addHigh(Math.min(neighbour,high-1));
    }
  }
  return { low:lowUsed, high:highUsed };
}

// Tracks the peak number of bytes live in typed-array scratch storage.
export class WorkspaceMeter {
  private live=0;
  peak=0;

  alloc32(cells:number):Int32Array {
    this.live += cells*4;
    this.peak=Math.max(this.peak,this.live);
    return new Int32Array(cells);
  }

  free32(values:Int32Array):void {
    this.live -= values.length*4;
  }

  // Registers memory whose lifetime is managed by the caller (e.g. the
  // accumulated block coefficient states). The value is removed again with
  // releaseBytes so peak accounting still reflects the true high-water mark.
  holdBytes(bytes:number):void {
    this.live += bytes;
    this.peak=Math.max(this.peak,this.live);
  }

  releaseBytes(bytes:number):void {
    this.live -= bytes;
  }
}

interface Grid {
  rect:Rect;
  cells:Int32Array;
}

function indexOf(grid:Rect,x:number,y:number):number {
  return (y-grid.y)*grid.width+(x-grid.x);
}

// Segment-local copy of inverseLine. The segment holds values for global line
// indices [start,start+values.length) of a line of length `size`. Edge
// clamping always refers to the full line length `size`, never to the segment
// length, so the last single row or column gets the real boundary neighbor
// instead of a fabricated zero.
export function inverseSegment(size:number,start:number,values:Int32Array):void {
  if(size<=1) {
    return;
  }
  const low=Math.ceil(size/2);
  const high=size-low;
  const end=start+values.length;
  // Keep the source coefficients separate from outputs. Even outputs are pure
  // functions of the source, so they can be evaluated for any neighbor index
  // on demand; reading them back after the even pass would return an output.
  const source=Int32Array.from(values);
  const at=(i:number)=>source[i-start];
  const evenValue=(j:number)=>{
    const left=at(low+Math.max(0,j-1));
    const right=at(low+Math.min(j,high-1));
    return at(j)-Math.floor((left+right+2)/4);
  };
  const evenAt=(c:number)=>{
    if(c>=start && c<end) {
      values[c-start]=evenValue(c>>1);
      return values[c-start];
    }
    return evenValue(c>>1);
  };
  const first=start>>1;
  const last=(end+1)>>1;
  for(let j=first;j<last;j++) {
    const even=2*j;
    if(even>=start && even<end) {
      values[even-start]=evenValue(j);
    }
  }
  for(let j=first;j<last;j++) {
    const odd=2*j+1;
    if(odd>=start && odd<end) {
      const previous=evenAt(2*j);
      const next=evenAt(Math.min(2*j+2,2*(low-1)));
      values[odd-start]=at(low+j)+Math.floor((previous+next)/2);
    }
  }
}

export interface LocalCoefficient {
  level:number;
  x:number;
  y:number;
  value:number;
}

// Runs the inverse transform over only the working rectangles. Coefficients
// are supplied sparsely by the caller (decoded dependent blocks); every other
// position stays zero, exactly as an untouched block does in full decoding.
//
// Each lifting pass reads from one grid and writes a separate output grid,
// matching transform/lifting.ts (whose Workspace keeps input and output
// apart). In-place writes would let an even output overwrite a high-band
// coefficient that a later line still needs.
export function inverseRegion(plan:Layout,work:WorkRect[],area:Rect,
  coefficients:Iterable<LocalCoefficient>,meter:WorkspaceMeter):Int32Array {
  const levels=plan.levels.length;
  const output=meter.alloc32(area.width*area.height);
  // A degenerate frame with no lifting level (1x1, or a dimension that never
  // splits) stores its scalar directly; there is nothing to invert.
  if(levels===0) {
    let scalar=0;
    for(const item of coefficients) {
      scalar=item.value;
    }
    output.fill(scalar);
    return output;
  }
  // Bucket sparse coefficients per level without materializing any grid yet.
  const byLevel=new Map<number,LocalCoefficient[]>();
  for(const item of coefficients) {
    const bucket=byLevel.get(item.level);
    if(bucket) {
      bucket.push(item);
    } else {
      byLevel.set(item.level,[item]);
    }
  }
  const grids=new Map<number,Grid>();
  const ensureGrid=(k:number):Grid|undefined=>{
    const existing=grids.get(k);
    if(existing) {
      return existing;
    }
    const rect=work[k];
    if(!rect || rect.width===0 || rect.height===0) {
      return undefined;
    }
    const grid={ rect:{ x:rect.x, y:rect.y, width:rect.width, height:rect.height },
      cells:meter.alloc32(rect.width*rect.height) };
    grids.set(k,grid);
    for(const item of byLevel.get(k)??[]) {
      if(item.x>=grid.rect.x && item.x<grid.rect.x+grid.rect.width &&
        item.y>=grid.rect.y && item.y<grid.rect.y+grid.rect.height) {
        grid.cells[indexOf(grid.rect,item.x,item.y)]=item.value;
      }
    }
    return grid;
  };
  // Line buffers are sized per level when it runs, then released, so they only
  // contribute to the peak of the level actually being inverted.
  for(let k=levels;k>=1;k--) {
    const grid=ensureGrid(k);
    if(!grid) {
      continue;
    }
    const level=plan.levels[k-1];
    const { rect, cells }=grid;
    const lineSource=meter.alloc32(Math.max(rect.width,rect.height));
    const lineOutput=meter.alloc32(Math.max(rect.width,rect.height));
    const afterColumns=meter.alloc32(rect.width*rect.height);
    // Column pass first, matching transform() in transform/lifting.ts. The
    // inverse line length is the full level height; only rect.height samples
    // are materialized, and inverseSegment resolves every other index through
    // the full-line edge clamping.
    for(let x=rect.x;x<rect.x+rect.width;x++) {
      for(let y=rect.y;y<rect.y+rect.height;y++) {
        lineSource[y-rect.y]=cells[indexOf(rect,x,y)];
      }
      lineOutput.fill(0);
      lineOutput.set(lineSource.subarray(0,rect.height));
      inverseSegment(level.height,rect.y,lineOutput.subarray(0,rect.height) as Int32Array);
      for(let y=rect.y;y<rect.y+rect.height;y++) {
        afterColumns[indexOf(rect,x,y)]=lineOutput[y-rect.y];
      }
    }
    const afterRows=meter.alloc32(rect.width*rect.height);
    // Row pass reads the column-pass output, never the pre-pass coefficients.
    for(let y=rect.y;y<rect.y+rect.height;y++) {
      for(let x=rect.x;x<rect.x+rect.width;x++) {
        lineSource[x-rect.x]=afterColumns[indexOf(rect,x,y)];
      }
      lineOutput.fill(0);
      lineOutput.set(lineSource.subarray(0,rect.width));
      inverseSegment(level.width,rect.x,lineOutput.subarray(0,rect.width) as Int32Array);
      for(let x=rect.x;x<rect.x+rect.width;x++) {
        afterRows[indexOf(rect,x,y)]=lineOutput[x-rect.x];
      }
    }
    meter.free32(afterColumns);
    meter.free32(lineSource);
    meter.free32(lineOutput);
    // The input grid and the reconstructed grid coexist briefly, so both were
    // live at the peak; now the input is replaced and released.
    meter.free32(cells);
    grid.cells=afterRows;
    if(k>1) {
      // Level k inversion reconstructs the whole level-(k-1) grid, which lives
      // in this level's low-low quadrant. Copy every reconstructed position
      // the next finer level works on (its rectangle is contained in that
      // quadrant); the finer level's detail coefficients were placed directly
      // and are never overwritten because they sit outside the low-low area.
      const target=ensureGrid(k-1);
      if(target) {
        for(let y=rect.y;y<rect.y+rect.height;y++) {
          for(let x=rect.x;x<rect.x+rect.width;x++) {
            if(x<target.rect.x || x>=target.rect.x+target.rect.width ||
              y<target.rect.y || y>=target.rect.y+target.rect.height) {
              continue;
            }
            target.cells[indexOf(target.rect,x,y)]=
              afterRows[indexOf(rect,x,y)];
          }
        }
      }
    }
  }
  const first=grids.get(1)!;
  for(let y=0;y<area.height;y++) {
    for(let x=0;x<area.width;x++) {
      output[y*area.width+x]=first.cells[indexOf(first.rect,area.x+x,area.y+y)];
    }
  }
  meter.free32(first.cells);
  return output;
}
