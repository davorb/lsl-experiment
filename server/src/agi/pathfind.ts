// Pooled Octile A* over the AGI priority screen so click-to-walk goes around walls and solid NPCs
// with zero per-call heap allocations and natural diagonal paths.
// Positions use AGI conventions: x = left edge of the sprite, y = baseline row, in the 160x168 grid.
import { PIC_H, PIC_W, PIC_SIZE } from '../../../shared/agi/picture';

export interface Pt { x: number; y: number }
export interface BlockRect { x1: number; y1: number; x2: number; y2: number }
export interface SolidSpan { x1: number; x2: number; y: number }
export interface PlanOpts {
  pri: Uint8Array;
  /** Sprite width/height in AGI pixels. */
  w: number;
  h: number;
  horizon: number;
  ignoreHorizon?: boolean;
  ignoreBlocks?: boolean;
  surface?: 'any' | 'land' | 'water';
  solids?: SolidSpan[];
  block?: BlockRect | null;
  /** Whether the walker started inside or outside `block` (AGI blocks prevent crossing the boundary in either direction). */
  blockMode?: 'inside' | 'outside';
  /** Picture version counter for safe cross-call caching of static priority walkability. */
  picVersion?: number;
}

const SIZE = PIC_SIZE;
// 8-way neighbors: orthogonal cost 10, diagonal cost 14 (octile metric).
const DX = [0, 1, 0, -1, 1, 1, -1, -1];
const DY = [-1, 0, 1, 0, -1, 1, 1, -1];
const COST = [10, 10, 10, 10, 14, 14, 14, 14];

// ---- pooled scratch buffers (zero heap allocation per findPath call) -------------------

let stampGen = 0;
const seenStamp = new Uint32Array(SIZE);
const closedStamp = new Uint32Array(SIZE);
const gScore = new Int32Array(SIZE);
const parent = new Int32Array(SIZE);
const heapNode = new Int32Array(SIZE);
const heapF = new Int32Array(SIZE);
const heapPos = new Int32Array(SIZE);

// ---- lazy per-(picVersion, sprite/surface/horizon/ignoreBlocks) static walkability cache

interface StaticCacheEntry {
  pri: Uint8Array | null;
  picVersion: number;
  w: number;
  h: number;
  horizon: number;
  ignoreHorizon: boolean;
  ignoreBlocks: boolean;
  surface: 'any' | 'land' | 'water';
  /** 0 = unknown, 1 = walkable, 2 = blocked */
  grid: Uint8Array;
}

const STATIC_CACHE_SLOTS = 4;
const staticCache: StaticCacheEntry[] = Array.from({ length: STATIC_CACHE_SLOTS }, () => ({
  pri: null,
  picVersion: -1,
  w: 0,
  h: 0,
  horizon: 0,
  ignoreHorizon: false,
  ignoreBlocks: false,
  surface: 'any',
  grid: new Uint8Array(SIZE),
}));
let staticCacheCursor = 0;

function getStaticGrid(o: PlanOpts): Uint8Array | null {
  if (o.picVersion === undefined) return null;
  const ignoreHorizon = !!o.ignoreHorizon;
  const ignoreBlocks = !!o.ignoreBlocks;
  const surface = o.surface ?? 'any';
  for (let i = 0; i < STATIC_CACHE_SLOTS; i++) {
    const e = staticCache[i]!;
    if (
      e.pri === o.pri &&
      e.picVersion === o.picVersion &&
      e.w === o.w &&
      e.h === o.h &&
      e.horizon === o.horizon &&
      e.ignoreHorizon === ignoreHorizon &&
      e.ignoreBlocks === ignoreBlocks &&
      e.surface === surface
    ) {
      return e.grid;
    }
  }
  const slot = staticCache[staticCacheCursor]!;
  staticCacheCursor = (staticCacheCursor + 1) % STATIC_CACHE_SLOTS;
  slot.pri = o.pri;
  slot.picVersion = o.picVersion;
  slot.w = o.w;
  slot.h = o.h;
  slot.horizon = o.horizon;
  slot.ignoreHorizon = ignoreHorizon;
  slot.ignoreBlocks = ignoreBlocks;
  slot.surface = surface;
  slot.grid.fill(0);
  return slot.grid;
}

// ---- block geometry --------------------------------------------------------------------

export function inBlock(b: BlockRect, x: number, y: number, w: number): boolean {
  return x >= b.x1 && x + w - 1 <= b.x2 && y >= b.y1 && y <= b.y2;
}

export function overlapsBlock(b: BlockRect, x: number, y: number, w: number): boolean {
  return x + w - 1 >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2;
}

/** True when moving from (ox, oy) to (nx, ny) crosses the boundary of an AGI block rectangle. */
export function blockCrossed(b: BlockRect, ox: number, oy: number, nx: number, ny: number, w: number): boolean {
  const wasIn = inBlock(b, ox, oy, w);
  const nowIn = inBlock(b, nx, ny, w);
  if (wasIn !== nowIn) return true;
  if (wasIn) return false;
  const wasOver = overlapsBlock(b, ox, oy, w);
  const nowOver = overlapsBlock(b, nx, ny, w);
  if (!wasOver && nowOver) return true;
  if (!wasOver && !nowOver) {
    // Prevent multi-pixel steps from tunneling completely across a thin block.
    const minX = ox < nx ? ox : nx;
    const maxX = (ox > nx ? ox : nx) + w - 1;
    const minY = oy < ny ? oy : ny;
    const maxY = oy > ny ? oy : ny;
    return maxX >= b.x1 && minX <= b.x2 && maxY >= b.y1 && minY <= b.y2;
  }
  // Straddling (!wasIn && wasOver) -> !nowIn: allow backing out (!nowOver), block pushing further inward.
  return (
    nowOver &&
    ((ox < b.x1 && nx > ox) ||
      (ox + w - 1 > b.x2 && nx < ox) ||
      (oy < b.y1 && ny > oy) ||
      (oy > b.y2 && ny < oy))
  );
}

// ---- walkability checks ----------------------------------------------------------------

function staticWalkable(o: PlanOpts, x: number, y: number): boolean {
  if (x < 0 || x + o.w > PIC_W || y < 0 || y >= PIC_H) return false;
  if (!o.ignoreHorizon && y <= o.horizon) return false;
  if (y - o.h + 1 < 0) return false;
  const base = y * PIC_W + x;
  const ignoreBlocks = !!o.ignoreBlocks;
  const surface = o.surface ?? 'any';
  let water = 0;
  for (let i = 0; i < o.w; i++) {
    const p = o.pri[base + i]!;
    if (p === 0) return false;
    if (p === 1 && !ignoreBlocks) return false;
    if (p === 3) water++;
  }
  if (surface === 'land' && water > 0) return false;
  if (surface === 'water' && water < o.w) return false;
  return true;
}

function dynamicWalkable(o: PlanOpts, x: number, y: number): boolean {
  if (o.block && !o.ignoreBlocks) {
    if (o.blockMode === 'outside') {
      if (overlapsBlock(o.block, x, y, o.w)) return false;
    } else if (!inBlock(o.block, x, y, o.w)) return false;
  }
  const solids = o.solids;
  if (solids && solids.length > 0) {
    const xEnd = x + o.w - 1;
    for (let i = 0; i < solids.length; i++) {
      const s = solids[i]!;
      if (y === s.y && x <= s.x2 && xEnd >= s.x1) return false;
    }
  }
  return true;
}

export function walkable(o: PlanOpts, x: number, y: number): boolean {
  if (x < 0 || x >= PIC_W || y < 0 || y >= PIC_H) return false;
  const grid = getStaticGrid(o);
  if (grid) {
    const idx = y * PIC_W + x;
    let st = grid[idx]!;
    if (st === 0) {
      st = staticWalkable(o, x, y) ? 1 : 2;
      grid[idx] = st;
    }
    if (st === 2) return false;
  } else if (!staticWalkable(o, x, y)) {
    return false;
  }
  return dynamicWalkable(o, x, y);
}

// ---- Octile A* -------------------------------------------------------------------------

function octile(x1: number, y1: number, x2: number, y2: number): number {
  const dx = x1 > x2 ? x1 - x2 : x2 - x1;
  const dy = y1 > y2 ? y1 - y2 : y2 - y1;
  return dx > dy ? 10 * dx + 4 * dy : 10 * dy + 4 * dx;
}

/**
 * Waypoints from `from` (excluded) to the reachable point nearest `to` (the exact point when reachable).
 * Uses pooled Octile A* so reachable goals expand a narrow corridor with zero allocations, and unreachable
 * clicks (inside a wall or across a barrier) still walk to the closest reachable spot.
 */
export function findPath(o: PlanOpts, from: Pt, to: Pt): Pt[] {
  const sx = Math.round(from.x), sy = Math.round(from.y);
  const gx = Math.round(to.x), gy = Math.round(to.y);
  if (sx === gx && sy === gy) return [];
  if (sx < 0 || sx >= PIC_W || sy < 0 || sy >= PIC_H) return [];

  const opts: PlanOpts =
    o.block && !o.ignoreBlocks && !o.blockMode
      ? { ...o, blockMode: inBlock(o.block, sx, sy, o.w) ? 'inside' : 'outside' }
      : o;
  const grid = getStaticGrid(opts);

  if (++stampGen >= 0x7fffffff) {
    seenStamp.fill(0);
    closedStamp.fill(0);
    stampGen = 1;
  }
  const gen = stampGen;

  let heapSize = 0;
  const siftUp = (pos: number) => {
    const node = heapNode[pos]!;
    const f = heapF[pos]!;
    while (pos > 0) {
      const p = (pos - 1) >> 1;
      if (heapF[p]! <= f) break;
      const pn = heapNode[p]!;
      heapNode[pos] = pn;
      heapF[pos] = heapF[p]!;
      heapPos[pn] = pos;
      pos = p;
    }
    heapNode[pos] = node;
    heapF[pos] = f;
    heapPos[node] = pos;
  };
  const siftDown = (pos: number) => {
    const node = heapNode[pos]!;
    const f = heapF[pos]!;
    const half = heapSize >> 1;
    while (pos < half) {
      let child = (pos << 1) + 1;
      const right = child + 1;
      if (right < heapSize && heapF[right]! < heapF[child]!) child = right;
      if (f <= heapF[child]!) break;
      const cn = heapNode[child]!;
      heapNode[pos] = cn;
      heapF[pos] = heapF[child]!;
      heapPos[cn] = pos;
      pos = child;
    }
    heapNode[pos] = node;
    heapF[pos] = f;
    heapPos[node] = pos;
  };
  const push = (node: number, f: number) => {
    const pos = heapSize++;
    heapNode[pos] = node;
    heapF[pos] = f;
    heapPos[node] = pos;
    siftUp(pos);
  };
  const pop = (): number => {
    const top = heapNode[0]!;
    heapSize--;
    if (heapSize > 0) {
      const last = heapNode[heapSize]!;
      heapNode[0] = last;
      heapF[0] = heapF[heapSize]!;
      heapPos[last] = 0;
      siftDown(0);
    }
    return top;
  };

  const s = sy * PIC_W + sx;
  seenStamp[s] = gen;
  gScore[s] = 0;
  parent[s] = -1;
  push(s, octile(sx, sy, gx, gy));

  let best = s;
  let bestD = (sx - gx) * (sx - gx) + (sy - gy) * (sy - gy);
  let bestG = 0;

  while (heapSize > 0) {
    const cur = pop();
    closedStamp[cur] = gen;
    const cx = cur % PIC_W;
    const cy = (cur / PIC_W) | 0;
    const dxG = cx - gx, dyG = cy - gy;
    const d2 = dxG * dxG + dyG * dyG;
    const curG = gScore[cur]!;
    if (d2 < bestD || (d2 === bestD && curG < bestG)) {
      bestD = d2;
      bestG = curG;
      best = cur;
    }
    if (d2 === 0) break;

    for (let dir = 0; dir < 8; dir++) {
      const nx = cx + DX[dir]!;
      const ny = cy + DY[dir]!;
      if (nx < 0 || ny < 0 || nx >= PIC_W || ny >= PIC_H) continue;
      const ni = ny * PIC_W + nx;
      if (closedStamp[ni] === gen) continue;

      if (grid) {
        let st = grid[ni]!;
        if (st === 0) {
          st = staticWalkable(opts, nx, ny) ? 1 : 2;
          grid[ni] = st;
        }
        if (st === 2) continue;
      } else if (!staticWalkable(opts, nx, ny)) {
        continue;
      }
      if (!dynamicWalkable(opts, nx, ny)) continue;

      const ng = curG + COST[dir]!;
      if (seenStamp[ni] !== gen) {
        seenStamp[ni] = gen;
        gScore[ni] = ng;
        parent[ni] = cur;
        push(ni, ng + octile(nx, ny, gx, gy));
      } else if (ng < gScore[ni]!) {
        gScore[ni] = ng;
        parent[ni] = cur;
        const pos = heapPos[ni]!;
        heapF[pos] = ng + octile(nx, ny, gx, gy);
        siftUp(pos);
      }
    }
  }

  if (best === s) return [];
  const cells: Pt[] = [];
  for (let i = best; i !== -1; i = parent[i]!) cells.push({ x: i % PIC_W, y: (i / PIC_W) | 0 });
  cells.reverse();
  // Drop start cell; every step is a legal 8-way move.
  return cells.slice(1);
}

/** The walkable point nearest to `p` (perimeter ring search, O(R^2)), or null if there is none nearby. */
export function nearestWalkable(o: PlanOpts, p: Pt, extraCheck?: (x: number, y: number) => boolean): Pt | null {
  const x0 = Math.round(p.x), y0 = Math.round(p.y);
  const ok = (x: number, y: number) => walkable(o, x, y) && (!extraCheck || extraCheck(x, y));
  if (ok(x0, y0)) return { x: x0, y: y0 };
  for (let r = 1; r < 60; r++) {
    let best: Pt | null = null;
    let bestD = Infinity;
    const consider = (dx: number, dy: number) => {
      const x = x0 + dx, y = y0 + dy;
      if (!ok(x, y)) return;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = { x, y }; }
    };
    // Top & bottom edges of the ring.
    for (let dx = -r; dx <= r; dx++) {
      consider(dx, -r);
      consider(dx, r);
    }
    // Left & right edges (excluding corners already tested).
    for (let dy = -r + 1; dy <= r - 1; dy++) {
      consider(-r, dy);
      consider(r, dy);
    }
    if (best) return best;
  }
  return null;
}
