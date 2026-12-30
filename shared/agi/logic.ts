// AGI logic resources (bytecode + message table), opcode arg counts, WORDS.TOK vocabulary, and OBJECT file.
const KEY = 'Avis Durgan';
const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);

/** Argument counts for AGI v2 action opcodes (0..169). */
export const ACTION_ARGC: readonly number[] = [
  0,1,1,2,2,2,2,2,2,2,2,2,1,1,1,1,1,1,1,1,1,1,1,1,1,1,0,1,1,0,1,1,1,1,0,1,1,3,3,3,3,2,2,2,2,1,1,2,2,2,
  2,2,2,2,2,2,1,2,1,1,1,1,1,1,1,1,1,1,1,3,1,1,1,2,1,2,2,1,1,2,2,5,5,3,1,1,2,2,1,1,4,0,1,1,1,2,2,2,1,2,
  0,1,1,3,3,3,0,0,1,2,1,3,0,0,2,5,2,1,2,0,0,3,7,7,0,0,0,0,0,1,3,0,0,1,1,0,0,0,0,0,0,0,1,1,1,0,0,3,3,0,
  3,4,4,1,5,2,1,2,0,1,1,0,1,0,0,2,2,2,2,0,
];

/** Argument counts for AGI v2 test opcodes (index 14 = said, variable length). */
export const TEST_ARGC: readonly number[] = [0,2,2,2,2,2,2,1,1,1,2,5,1,0,0,2,5,5,5];

export interface ParsedLogic {
  /** Bytecode, starting at offset 0 = first instruction. */
  code: Uint8Array;
  /** Messages by 1-based number. */
  messages: Record<number, string>;
}

export function parseLogic(b: Uint8Array): ParsedLogic {
  if (b.length < 2) return { code: new Uint8Array(0), messages: {} };
  const codeEnd = Math.min(b.length, 2 + u16(b, 0));
  const code = b.slice(2, codeEnd);
  const messages: Record<number, string> = {};
  const msgStart = codeEnd;
  if (msgStart + 3 <= b.length) {
    const count = b[msgStart]!;
    const textStart = msgStart + 3 + count * 2;
    for (let i = 0; i < count && textStart <= b.length; i++) {
      const off = u16(b, msgStart + 3 + i * 2);
      if (off === 0) continue;
      let p = msgStart + 1 + off;
      let s = '';
      while (p < b.length) {
        const c = b[p]! ^ KEY.charCodeAt((p - textStart) % KEY.length);
        if (c === 0) break;
        s += String.fromCharCode(c);
        p++;
      }
      messages[i + 1] = s;
    }
  }
  return { code, messages };
}

export interface Vocabulary {
  /** Word (lower case, may contain spaces) -> word id. Id 0 = ignored filler word. */
  words: Map<string, number>;
  maxWordLen: number;
}

export function parseWords(b: Uint8Array): Vocabulary {
  const words = new Map<string, number>();
  let p = 52;
  let prev = '';
  let maxWordLen = 0;
  while (p < b.length - 2) {
    const keep = b[p++]!;
    let w = prev.slice(0, keep);
    for (;;) {
      const c = b[p++]!;
      w += String.fromCharCode((c & 0x7f) ^ 0x7f);
      if (c & 0x80) break;
      if (p >= b.length) return { words, maxWordLen };
    }
    const id = (b[p]! << 8) | b[p + 1]!;
    p += 2;
    prev = w;
    words.set(w, id);
    maxWordLen = Math.max(maxWordLen, w.split(' ').length);
  }
  return { words, maxWordLen };
}

export interface GameObjectDef { id: number; name: string; room: number }

/** OBJECT file: item names and starting rooms (XOR-encrypted in most releases). */
export function parseObjects(raw: Uint8Array): GameObjectDef[] {
  if (raw.length <= 6) return [];
  const dec = raw.map((c, i) => c ^ KEY.charCodeAt(i % KEY.length));
  const ok = (b: Uint8Array) => b.length > 6 && u16(b, 0) > 0 && u16(b, 0) < b.length && u16(b, 0) % 3 === 0;
  const b = !ok(raw) && ok(dec) ? dec : raw;
  const count = Math.floor(u16(b, 0) / 3);
  const out: GameObjectDef[] = [];
  for (let i = 0; i < count; i++) {
    const off = u16(b, 3 + i * 3);
    let e = 3 + off;
    while (e < b.length && b[e] !== 0) e++;
    out.push({ id: i, name: String.fromCharCode(...b.subarray(3 + off, e)), room: b[3 + i * 3 + 2]! });
  }
  return out;
}
