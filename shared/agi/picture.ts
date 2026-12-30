// AGI picture drawing on a pair of 160x168 screens (visual + priority/control). Pure TS: used by the
// extractor, the server (collision needs the priority screen) and the client (rendering).
export const PIC_W = 160;
export const PIC_H = 168;
export const PIC_SIZE = PIC_W * PIC_H;

export const EGA: readonly [number, number, number][] = [
  [0x00, 0x00, 0x00], [0x00, 0x00, 0xaa], [0x00, 0xaa, 0x00], [0x00, 0xaa, 0xaa],
  [0xaa, 0x00, 0x00], [0xaa, 0x00, 0xaa], [0xaa, 0x55, 0x00], [0xaa, 0xaa, 0xaa],
  [0x55, 0x55, 0x55], [0x55, 0x55, 0xff], [0x55, 0xff, 0x55], [0x55, 0xff, 0xff],
  [0xff, 0x55, 0x55], [0xff, 0x55, 0xff], [0xff, 0xff, 0x55], [0xff, 0xff, 0xff],
];

// Unified AGI priority bands (shared across server, client, and shared/protocol).
// Bands of 12 rows start at the bottom edge of row 47 (y + 1), matching LSL1 bed/sprite sorting.
export const priorityFromY = (y: number): number => (y < 47 ? 4 : Math.min(14, Math.floor((y - 47) / 12) + 5));
export const priorityStartY = (q: number): number => (q <= 4 ? 0 : 47 + (q - 5) * 12);

/**
 * In Sierra AGI, control pixels (priority 0..3) inherit their depth priority by scanning
 * straight downward to the first non-control pixel (>= 4).
 */
export function inheritedPriority(priority: Uint8Array, x: number, y: number): number {
  let q = priority[y * PIC_W + x]!;
  if (q >= 4) return q;
  for (let yy = y + 1; yy < PIC_H; yy++) {
    q = priority[yy * PIC_W + x]!;
    if (q >= 4) return q;
  }
  return 4;
}

// Exact Sierra AGI v2 circle bitmaps (width = size + 1 in 160-wide pixels, height = 2 * size + 1).
const CIRCLES: readonly (readonly number[])[] = [
  [0x80],
  [0xfc],
  [0x5f, 0xf4],
  [0x66, 0xff, 0xf6, 0x60],
  [0x23, 0xbf, 0xff, 0xff, 0xee, 0x20],
  [0x31, 0xe7, 0x9e, 0xff, 0xff, 0xde, 0x79, 0xe3, 0x00],
  [0x38, 0xf9, 0xf3, 0xef, 0xff, 0xff, 0xff, 0xfe, 0xf9, 0xf3, 0xe3, 0x80],
  [0x18, 0x3c, 0x7e, 0x7e, 0x7e, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7e, 0x7e, 0x7e, 0x3c, 0x18],
];

// Sierra AGI v2 splatter bit table (256 bits) and starting offsets per texture index.
const SPLATTER_MAP = new Uint8Array([
  0x20, 0x94, 0x02, 0x24, 0x90, 0x82, 0xa4, 0xa2, 0x82, 0x09, 0x0a, 0x22,
  0x12, 0x10, 0x42, 0x14, 0x91, 0x4a, 0x91, 0x11, 0x08, 0x12, 0x25, 0x10,
  0x22, 0xa8, 0x14, 0x24, 0x00, 0x50, 0x24, 0x04,
]);
const SPLATTER_START = new Uint8Array([
  0x00, 0x18, 0x30, 0xc4, 0xdc, 0x65, 0xeb, 0x48, 0x60, 0xbd, 0x89, 0x05, 0x0a, 0xf4, 0x7d, 0x7d,
  0x85, 0xb0, 0x8e, 0x95, 0x1f, 0x22, 0x0d, 0xdf, 0x2a, 0x78, 0xd5, 0x73, 0x1c, 0xb4, 0x40, 0xa1,
  0xb9, 0x3c, 0xca, 0x58, 0x92, 0x34, 0xcc, 0xce, 0xd7, 0x42, 0x90, 0x0f, 0x8b, 0x7f, 0x32, 0xed,
  0x5c, 0x9d, 0xc8, 0x99, 0xad, 0x4e, 0x56, 0xa6, 0xf7, 0x68, 0xb7, 0x25, 0x82, 0x37, 0x3a, 0x51,
  0x69, 0x26, 0x38, 0x52, 0x9e, 0x9a, 0x4f, 0xa7, 0x43, 0x10, 0x80, 0xee, 0x3d, 0x59, 0x35, 0xcf,
  0x79, 0x74, 0xb5, 0xa2, 0xb1, 0x96, 0x23, 0xe0, 0xbe, 0x05, 0xf5, 0x6e, 0x19, 0xc5, 0x66, 0x49,
  0xf0, 0xd1, 0x54, 0xa9, 0x70, 0x4b, 0xa4, 0xe2, 0xe6, 0xe5, 0xab, 0xe4, 0xd2, 0xaa, 0x4c, 0xe3,
  0x06, 0x6f, 0xc6, 0x4a, 0xa4, 0x75, 0x97, 0xe1,
]);

// Sierra AGI DDA directional rounding: rounds .5 down when dir < 0 and up when dir > 0.
function agiRound(n: number, dir: number): number {
  const frac = n - Math.floor(n);
  if (dir < 0) return frac <= 0.501 ? Math.floor(n) : Math.ceil(n);
  return frac < 0.499 ? Math.floor(n) : Math.ceil(n);
}

export class PicBuffers {
  visual = new Uint8Array(PIC_SIZE).fill(15);
  priority = new Uint8Array(PIC_SIZE).fill(4);
  clear(): void {
    this.visual.fill(15);
    this.priority.fill(4);
  }
}

/** Draw a vector picture resource onto `buf`. For draw.pic call buf.clear() first; for overlay.pic do not. */
export function drawPicture(data: Uint8Array, buf: PicBuffers): void {
  const vis = buf.visual, pri = buf.priority;
  let visOn = false, priOn = false, visCol = 0, priCol = 0, patCode = 0, patNum = 0;
  let p = 0;
  const next = () => (p < data.length ? data[p++]! : 0xff);
  const peek = () => (p < data.length ? data[p]! : 0xff);

  const plot = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= PIC_W || y >= PIC_H) return;
    const i = y * PIC_W + x;
    if (visOn) vis[i] = visCol;
    if (priOn) pri[i] = priCol;
  };
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    const w = x2 - x1, h = y2 - y1;
    if (w === 0 && h === 0) return plot(x1, y1);
    let addX = h === 0 ? 0 : w / Math.abs(h);
    let addY = w === 0 ? 0 : h / Math.abs(w);
    if (Math.abs(w) > Math.abs(h)) {
      let y = y1;
      addX = w > 0 ? 1 : -1;
      for (let x = x1; x !== x2; x += addX) {
        plot(agiRound(x, addX), agiRound(y, addY));
        y += addY;
      }
      plot(x2, y2);
    } else {
      let x = x1;
      addY = h > 0 ? 1 : -1;
      for (let y = y1; y !== y2; y += addY) {
        plot(agiRound(x, addX), agiRound(y, addY));
        x += addX;
      }
      plot(x2, y2);
    }
  };
  const canFill = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= PIC_W || y >= PIC_H) return false;
    const i = y * PIC_W + x;
    if (visOn) return vis[i] === 15 && visCol !== 15;
    if (priOn) return pri[i] === 4 && priCol !== 4;
    return false;
  };
  const fill = (sx: number, sy: number) => {
    if (!canFill(sx, sy)) return;
    const stack: [number, number][] = [[sx, sy]];
    while (stack.length) {
      const [x0, y] = stack.pop()!;
      if (!canFill(x0, y)) continue;
      let l = x0, r = x0;
      while (canFill(l - 1, y)) l--;
      while (canFill(r + 1, y)) r++;
      for (let x = l; x <= r; x++) plot(x, y);
      for (const ny of [y - 1, y + 1]) {
        let inRun = false;
        for (let x = l; x <= r; x++) {
          const ok = canFill(x, ny);
          if (ok && !inRun) stack.push([x, ny]);
          inRun = ok;
        }
      }
    }
  };
  // Exact Sierra AGI v2 brush: width = size + 1 (half-width in 160px X space), height = 2 * size + 1.
  const pen = (cx: number, cy: number, tex: number) => {
    const size = patCode & 7;
    const rect = (patCode & 0x10) !== 0;
    const splatter = (patCode & 0x20) !== 0;
    const x0 = Math.max(0, Math.min(PIC_W - 1 - size, cx - (size >> 1)));
    const y0 = Math.max(0, Math.min(PIC_H - 1 - size * 2, cy - size));
    const circleBits = CIRCLES[size]!;
    let bitPos = 0;
    let splatPos = SPLATTER_START[(tex >> 1) & 0x7f] ?? 0;
    for (let dy = 0; dy <= size * 2; dy++) {
      for (let dx = 0; dx <= size; dx++) {
        const inShape = rect || ((circleBits[bitPos >> 3]! & (0x80 >> (bitPos & 7))) !== 0);
        bitPos++;
        if (!inShape) continue;
        if (splatter) {
          const on = (SPLATTER_MAP[(splatPos >> 3) & 31]! & (0x80 >> (splatPos & 7))) !== 0;
          splatPos = (splatPos + 1) & 255;
          if (!on) continue;
        }
        plot(x0 + dx, y0 + dy);
      }
    }
  };

  while (p < data.length) {
    const op = next();
    switch (op) {
      case 0xf0: visCol = next() & 15; visOn = true; break;
      case 0xf1: visOn = false; break;
      case 0xf2: priCol = next() & 15; priOn = true; break;
      case 0xf3: priOn = false; break;
      case 0xf4:
      case 0xf5: {
        if (peek() >= 0xf0) break;
        let x = next();
        if (peek() >= 0xf0) break;
        let y = next();
        plot(x, y);
        let vertical = op === 0xf4;
        while (peek() < 0xf0) {
          const v = next();
          if (vertical) { line(x, y, x, v); y = v; } else { line(x, y, v, y); x = v; }
          vertical = !vertical;
        }
        break;
      }
      case 0xf6: {
        if (peek() >= 0xf0) break;
        let x = next();
        if (peek() >= 0xf0) break;
        let y = next();
        plot(x, y);
        while (peek() < 0xf0) {
          const nx = next();
          if (peek() >= 0xf0) break;
          const ny = next();
          line(x, y, nx, ny); x = nx; y = ny;
        }
        break;
      }
      case 0xf7: {
        if (peek() >= 0xf0) break;
        let x = next();
        if (peek() >= 0xf0) break;
        let y = next();
        plot(x, y);
        while (peek() < 0xf0) {
          const d = next();
          let dx = (d >> 4) & 7, dy = d & 7;
          if (d & 0x80) dx = -dx;
          if (d & 0x08) dy = -dy;
          line(x, y, x + dx, y + dy); x += dx; y += dy;
        }
        break;
      }
      case 0xf8:
        while (peek() < 0xf0) {
          const x = next();
          if (peek() >= 0xf0) break;
          fill(x, next());
        }
        break;
      case 0xf9: patCode = next(); patNum = 0; break;
      case 0xfa:
        while (true) {
          let tex = patNum;
          if (patCode & 0x20) { if (peek() >= 0xf0) break; tex = next(); patNum = tex; }
          if (peek() >= 0xf0) break;
          const x = next();
          if (peek() >= 0xf0) break;
          pen(x, next(), tex);
        }
        break;
      case 0xff: return;
      default: break;
    }
  }
}

/** Pack visual (low nibble) + priority (high nibble) with PackBits-style RLE (~15x smaller than raw buffers). */
export function encodePicBuffers(visual: Uint8Array, priority: Uint8Array): Uint8Array {
  const n = PIC_SIZE;
  const combined = new Uint8Array(n);
  for (let i = 0; i < n; i++) combined[i] = (visual[i]! & 0x0f) | ((priority[i]! & 0x0f) << 4);
  const out: number[] = [];
  let i = 0;
  while (i < n) {
    // Check for a run of >= 3 identical bytes.
    let run = 1;
    while (i + run < n && run < 130 && combined[i + run] === combined[i]) run++;
    if (run >= 3) {
      out.push(0x80 | (run - 3), combined[i]!);
      i += run;
    } else {
      const start = i;
      let lit = 0;
      while (i < n && lit < 128) {
        if (i + 2 < n && combined[i] === combined[i + 1] && combined[i] === combined[i + 2]) break;
        i++;
        lit++;
      }
      out.push(lit - 1);
      for (let k = start; k < start + lit; k++) out.push(combined[k]!);
    }
  }
  return new Uint8Array(out);
}

/** Decode PackBits-RLE packed visual+priority buffer back into 160x168 visual & priority screens. */
export function decodePicBuffers(packed: Uint8Array): { visual: Uint8Array; priority: Uint8Array } {
  const visual = new Uint8Array(PIC_SIZE);
  const priority = new Uint8Array(PIC_SIZE);
  let p = 0, out = 0;
  while (p < packed.length && out < PIC_SIZE) {
    const h = packed[p++]!;
    if (h & 0x80) {
      const len = (h & 0x7f) + 3;
      const val = packed[p++] ?? 0;
      const v = val & 0x0f, q = (val >> 4) & 0x0f;
      const end = Math.min(PIC_SIZE, out + len);
      for (; out < end; out++) { visual[out] = v; priority[out] = q; }
    } else {
      const len = h + 1;
      const end = Math.min(PIC_SIZE, out + len);
      for (; out < end && p < packed.length; out++) {
        const val = packed[p++]!;
        visual[out] = val & 0x0f;
        priority[out] = (val >> 4) & 0x0f;
      }
    }
  }
  return { visual, priority };
}

/** RGBA at 320x168: each AGI pixel doubled horizontally (AGI pixels are 2:1). */
export function pictureToRGBA(visual: Uint8Array): Uint8ClampedArray<ArrayBuffer> {
  const w = PIC_W * 2;
  const out = new Uint8ClampedArray(new ArrayBuffer(w * PIC_H * 4));
  for (let y = 0; y < PIC_H; y++) {
    for (let x = 0; x < PIC_W; x++) {
      const c = EGA[visual[y * PIC_W + x]!]!;
      for (let k = 0; k < 2; k++) {
        const o = (y * w + x * 2 + k) * 4;
        out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = 255;
      }
    }
  }
  return out;
}
