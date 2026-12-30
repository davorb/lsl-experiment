// Loads the extracted AGI resources (content/agi/) once; everything is parsed lazily and cached.
import fs from 'node:fs';
import path from 'node:path';
import { parseLogic, parseObjects, parseWords, type GameObjectDef, type ParsedLogic, type Vocabulary } from '../../../shared/agi/logic';
import { parseView, type ParsedView } from '../../../shared/agi/view';
import { parseSound, type ParsedSound } from '../../../shared/agi/sound';
import { CONTENT_DIR } from '../content';

const DIR = path.join(CONTENT_DIR, 'agi');

function readFileCaseInsensitive(dir: string, name: string): Buffer | null {
  const direct = path.join(dir, name);
  if (fs.existsSync(direct)) {
    try { return fs.readFileSync(direct); } catch { return null; }
  }
  try {
    const target = name.toLowerCase();
    const match = fs.readdirSync(dir).find((f) => f.toLowerCase() === target);
    if (!match) return null;
    return fs.readFileSync(path.join(dir, match));
  } catch {
    return null;
  }
}

export function agiAvailable(): boolean {
  return fs.existsSync(path.join(DIR, 'logic', '0.bin')) && fs.existsSync(path.join(DIR, 'words.bin'));
}

export class AgiResources {
  private logics = new Map<number, ParsedLogic | null>();
  private views = new Map<number, ParsedView | null>();
  private pics = new Map<number, Uint8Array | null>();
  private sounds = new Map<number, ParsedSound | null>();
  readonly vocab: Vocabulary;
  readonly objects: GameObjectDef[];

  constructor() {
    const wordsBuf = readFileCaseInsensitive(DIR, 'words.bin');
    if (!wordsBuf) throw new Error(`Missing AGI vocabulary file: ${path.join(DIR, 'words.bin')}`);
    this.vocab = parseWords(wordsBuf);
    const objBuf = readFileCaseInsensitive(DIR, 'object.bin');
    let objects: GameObjectDef[] = [];
    if (objBuf) {
      try { objects = parseObjects(objBuf); } catch { objects = []; }
    }
    this.objects = objects;
  }

  private raw(kind: string, n: number): Uint8Array | null {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    const buf = readFileCaseInsensitive(path.join(DIR, kind), `${n}.bin`);
    return buf ? new Uint8Array(buf) : null;
  }

  logic(n: number): ParsedLogic | null {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    if (!this.logics.has(n)) {
      const r = this.raw('logic', n);
      let parsed: ParsedLogic | null = null;
      if (r) { try { parsed = parseLogic(r); } catch { parsed = null; } }
      this.logics.set(n, parsed);
    }
    return this.logics.get(n)!;
  }

  view(n: number): ParsedView | null {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    if (!this.views.has(n)) {
      const r = this.raw('view', n);
      let parsed: ParsedView | null = null;
      if (r) { try { parsed = parseView(r); } catch { parsed = null; } }
      this.views.set(n, parsed);
    }
    return this.views.get(n)!;
  }

  pic(n: number): Uint8Array | null {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    if (!this.pics.has(n)) this.pics.set(n, this.raw('pic', n));
    return this.pics.get(n)!;
  }

  sound(n: number): ParsedSound | null {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    if (!this.sounds.has(n)) {
      const r = this.raw('snd', n);
      let parsed: ParsedSound | null = null;
      if (r) { try { parsed = parseSound(r); } catch { parsed = null; } }
      this.sounds.set(n, parsed);
    }
    return this.sounds.get(n)!;
  }
}
