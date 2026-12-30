import { EGA, PIC_W } from '../../../shared/agi/picture';

// HD-2D lighting per AGI room number: an ambient multiply colour plus warm/cool/neon light pools.
// Positions are native pixels (320x168). Non-scene screens (titles, solid cards, text) bypass darkening.
export interface RoomLighting {
  ambient: string;
  lights: { x: number; y: number; radius: number; color: string }[];
  /** False for title cards, solid-color backdrops, and other non-scene screens that should stay bright & flat. */
  scene: boolean;
}

const NEUTRAL: RoomLighting = { ambient: '#d6cec6', lights: [], scene: true };
const FLAT_BRIGHT: RoomLighting = { ambient: '#ffffff', lights: [], scene: false };

const TABLE: Record<number, RoomLighting> = {
  // Outside Lefty's, night street
  11: {
    ambient: '#7c88b8',
    scene: true,
    lights: [
      { x: 50, y: 66, radius: 75, color: 'rgba(255,205,140,0.45)' },
      { x: 137, y: 112, radius: 55, color: 'rgba(255,160,110,0.4)' },
      { x: 276, y: 40, radius: 55, color: 'rgba(120,150,255,0.35)' },
    ],
  },
  // Lefty's bar
  15: {
    ambient: '#b79a8c',
    scene: true,
    lights: [
      { x: 160, y: 62, radius: 120, color: 'rgba(255,200,130,0.45)' },
      { x: 290, y: 100, radius: 50, color: 'rgba(255,230,190,0.3)' },
      { x: 90, y: 90, radius: 50, color: 'rgba(255,180,120,0.3)' },
    ],
  },
  // All-night store street
  22: {
    ambient: '#7b86b3',
    scene: true,
    lights: [
      { x: 150, y: 80, radius: 80, color: 'rgba(255,235,170,0.4)' },
      { x: 300, y: 85, radius: 70, color: 'rgba(255,120,220,0.34)' },
    ],
  },
};

interface EmissiveSpec {
  rgb: [number, number, number];
  alpha: number;
  radius: number;
  minCount: number;
  maxCount: number;
  weight: number;
}

const EMISSIVE: Partial<Record<number, EmissiveSpec>> = {
  14: { rgb: [255, 214, 138], alpha: 0.40, radius: 62, minCount: 8, maxCount: 64, weight: 1.15 }, // bright yellow -> warm amber
  13: { rgb: [255, 85, 215], alpha: 0.38, radius: 68, minCount: 8, maxCount: 64, weight: 1.10 },  // bright magenta -> hot neon pink
  11: { rgb: [75, 235, 255], alpha: 0.36, radius: 64, minCount: 8, maxCount: 64, weight: 1.05 },  // bright cyan -> electric cyan
  12: { rgb: [255, 80, 80], alpha: 0.36, radius: 58, minCount: 8, maxCount: 64, weight: 1.00 },   // bright red -> neon crimson
  15: { rgb: [255, 248, 228], alpha: 0.32, radius: 52, minCount: 6, maxCount: 34, weight: 0.72 }, // bright white -> localized lamp
};

/**
 * Lighting derived from the picture itself:
 * - Detects title cards / solid-color / non-scene screens so they stay crisp and un-darkened.
 * - Detects LSL1's signature neon & emissive EGA clusters (yellow, magenta, cyan, red, and localized white lamps)
 *   and tints each light pool according to its dominant hue.
 */
function autoLighting(visual: Uint8Array): RoomLighting {
  const n = visual.length;
  if (!n) return NEUTRAL;
  const counts = new Uint32Array(16);
  let r = 0, g = 0, b = 0;

  // Per 8x8 cell in 160x168 space, accumulate emissive color histograms.
  const cellW = Math.ceil(PIC_W / 8);
  const cellH = Math.ceil((n / PIC_W) / 8);
  const cellCount = cellW * cellH;
  const c14 = new Uint8Array(cellCount);
  const c13 = new Uint8Array(cellCount);
  const c11 = new Uint8Array(cellCount);
  const c12 = new Uint8Array(cellCount);
  const c15 = new Uint8Array(cellCount);

  for (let i = 0; i < n; i++) {
    const idx = visual[i]! & 15;
    counts[idx] = counts[idx]! + 1;
    const c = EGA[idx]!;
    r += c[0]; g += c[1]; b += c[2];
    if (idx >= 11) {
      const cell = ((i % PIC_W) >> 3) + ((((i / PIC_W) | 0) >> 3) * cellW);
      if (idx === 14) c14[cell] = c14[cell]! + 1;
      else if (idx === 13) c13[cell] = c13[cell]! + 1;
      else if (idx === 11) c11[cell] = c11[cell]! + 1;
      else if (idx === 12) c12[cell] = c12[cell]! + 1;
      else if (idx === 15) c15[cell] = c15[cell]! + 1;
    }
  }

  // Non-scene detection: title screens, blank cards, or simple 1-2 color frames.
  let top1 = 0, top2 = 0, distinct = 0;
  for (let i = 0; i < 16; i++) {
    const cnt = counts[i]!;
    if (cnt >= n * 0.004) distinct++;
    if (cnt > top1) { top2 = top1; top1 = cnt; }
    else if (cnt > top2) top2 = cnt;
  }
  if (top1 / n > 0.68 || (top1 + top2) / n > 0.85 || distinct <= 3) {
    return FLAT_BRIGHT;
  }

  const avg: [number, number, number] = [r / n, g / n, b / n];
  const lum = (0.3 * avg[0] + 0.59 * avg[1] + 0.11 * avg[2]) / 255;

  // Very bright white/pastel screens (e.g., portrait close-ups on light backdrops) stay clean & neutral.
  const whiteRatio = counts[15]! / n;
  if (whiteRatio > 0.45 && lum > 0.68) {
    return FLAT_BRIGHT;
  }

  const mx = Math.max(avg[0], avg[1], avg[2], 1);
  const brightness = 0.60 + 0.38 * Math.min(1, lum * 2.1);
  const tint = (v: number) => Math.round(Math.min(255, (255 * (0.65 + 0.35 * (v / mx))) * brightness));
  const ambient = `rgb(${tint(avg[0])},${tint(avg[1])},${tint(avg[2])})`;

  const allowWhiteLamps = whiteRatio < 0.10;
  const candidates: { cell: number; color: number; count: number; score: number }[] = [];
  for (let cell = 0; cell < cellCount; cell++) {
    const pairs: [number, number][] = [
      [14, c14[cell]!],
      [13, c13[cell]!],
      [11, c11[cell]!],
      [12, c12[cell]!],
    ];
    if (allowWhiteLamps) pairs.push([15, c15[cell]!]);

    let bestCol = 0, bestCount = 0, bestScore = 0;
    for (const [col, cnt] of pairs) {
      const spec = EMISSIVE[col]!;
      if (cnt < spec.minCount || cnt > spec.maxCount) continue;
      const score = cnt * spec.weight;
      if (score > bestScore) { bestScore = score; bestCol = col; bestCount = cnt; }
    }
    if (bestCol) candidates.push({ cell, color: bestCol, count: bestCount, score: bestScore });
  }

  candidates.sort((a, b) => b.score - a.score);
  const lights: RoomLighting['lights'] = [];
  for (const cand of candidates) {
    const cx = cand.cell % cellW;
    const cy = (cand.cell / cellW) | 0;
    const x = (cx * 8 + 4) * 2;
    const y = cy * 8 + 4;
    if (lights.some((l) => Math.hypot(l.x - x, l.y - y) < 54)) continue;
    const spec = EMISSIVE[cand.color]!;
    const strength = Math.min(1, cand.count / 36);
    const radius = Math.round(spec.radius * (0.82 + 0.36 * strength));
    const alpha = +(spec.alpha * (0.78 + 0.32 * strength)).toFixed(3);
    lights.push({
      x,
      y,
      radius,
      color: `rgba(${spec.rgb[0]},${spec.rgb[1]},${spec.rgb[2]},${alpha})`,
    });
    if (lights.length >= 5) break;
  }

  return { ambient, lights, scene: true };
}

export function lightingFor(room: number, visual?: Uint8Array): RoomLighting {
  return TABLE[room] ?? (visual ? autoLighting(visual) : NEUTRAL);
}
