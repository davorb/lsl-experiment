// Minimal AGI v2 VOL/DIR reader built on shared/agi/* decoders (single source of truth).
import fs from 'node:fs';
import path from 'node:path';
import { PicBuffers, drawPicture, pictureToRGBA as sharedPictureToRGBA, PIC_W, PIC_H, EGA } from '../../shared/agi/picture';
import { celToRGBA, parseView } from '../../shared/agi/view';
import { parseLogic, parseObjects, type GameObjectDef } from '../../shared/agi/logic';

export { EGA, PIC_W, PIC_H };
export type GameObject = GameObjectDef;

// Case-insensitive file lookup so lowercase DOS filenames (vol.0, logdir) work on Linux.
function findFile(dir: string, name: string): string | null {
  const direct = path.join(dir, name);
  if (fs.existsSync(direct)) return direct;
  const lower = name.toLowerCase();
  try {
    const match = fs.readdirSync(dir).find((f) => f.toLowerCase() === lower);
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

export function findGameFile(dir: string, name: string): string | null {
  return findFile(dir, name);
}

export function isAgiDir(dir: string): boolean {
  return ['PICDIR', 'VIEWDIR', 'LOGDIR', 'VOL.0'].every((f) => findFile(dir, f) !== null);
}

interface DirEntry { vol: number; offset: number }

function readDir(dir: string, name: string): (DirEntry | null)[] {
  const file = findFile(dir, name);
  if (!file) return [];
  const b = fs.readFileSync(file);
  const out: (DirEntry | null)[] = [];
  for (let i = 0; i + 2 < b.length; i += 3) {
    const b0 = b[i]!, b1 = b[i + 1]!, b2 = b[i + 2]!;
    if (b0 === 0xff && b1 === 0xff && b2 === 0xff) out.push(null);
    else out.push({ vol: b0 >> 4, offset: ((b0 & 0x0f) << 16) | (b1 << 8) | b2 });
  }
  return out;
}

const volCache = new Map<string, Buffer | null>();

function readVol(dir: string, vol: number): Buffer | null {
  const key = `${dir}\0${vol}`;
  if (volCache.has(key)) return volCache.get(key)!;
  const file = findFile(dir, `VOL.${vol}`);
  const buf = file ? fs.readFileSync(file) : null;
  volCache.set(key, buf);
  return buf;
}

export function readResource(dir: string, entry: DirEntry): Buffer | null {
  const b = readVol(dir, entry.vol);
  if (!b || entry.offset + 5 > b.length) return null;
  if (b[entry.offset] !== 0x12 || b[entry.offset + 1] !== 0x34) return null;
  const len = b[entry.offset + 3]! | (b[entry.offset + 4]! << 8);
  return b.subarray(entry.offset + 5, entry.offset + 5 + len);
}

export function listResources(dir: string, kind: 'PICDIR' | 'VIEWDIR' | 'LOGDIR' | 'SNDDIR'): Map<number, Buffer> {
  const out = new Map<number, Buffer>();
  readDir(dir, kind).forEach((e, i) => {
    if (!e) return;
    const r = readResource(dir, e);
    if (r && r.length > 2) out.set(i, r);
  });
  return out;
}

// ---- pictures ---------------------------------------------------------------

export interface Picture { visual: Uint8Array; priority: Uint8Array }

export function decodePicture(data: Buffer): Picture {
  const buf = new PicBuffers();
  drawPicture(data, buf);
  return { visual: buf.visual, priority: buf.priority };
}

export function pictureToRGBA(pic: Picture): { width: number; height: number; data: Buffer } {
  const rgba = sharedPictureToRGBA(pic.visual);
  return { width: PIC_W * 2, height: PIC_H, data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength) };
}

// ---- views ------------------------------------------------------------------

export interface Cel { width: number; height: number; rgba: Buffer }
export type Loop = Cel[];

export function decodeView(b: Buffer): Loop[] | null {
  const parsed = parseView(b);
  if (!parsed) return null;
  return parsed.loops.map((loop) =>
    loop.cels.map((c) => {
      const { width, height, data } = celToRGBA(c);
      return { width, height, rgba: Buffer.from(data.buffer, data.byteOffset, data.byteLength) };
    }),
  );
}

export function viewDescription(b: Buffer): string {
  return parseView(b)?.description ?? '';
}

// ---- logic & objects --------------------------------------------------------

export function decodeMessages(b: Buffer): Record<number, string> {
  return parseLogic(b).messages;
}

export function decodeObjects(dir: string): GameObject[] {
  const f = findFile(dir, 'OBJECT');
  if (!f) return [];
  return parseObjects(fs.readFileSync(f));
}
