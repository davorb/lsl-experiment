// Read-only AGI logic disassembler: an authoring aid for finding which message belongs to which
// object/verb and where objects are placed. It does not execute anything.
import fs from 'node:fs';
import { ACTION_ARGC, parseWords } from '../../shared/agi/logic';
import { findGameFile } from './agi';

const NAMES: Record<number, string> = {
  1: 'increment', 2: 'decrement', 3: 'assignn', 4: 'assignv', 5: 'addn', 6: 'addv', 7: 'subn', 8: 'subv', 12: 'set', 13: 'reset', 14: 'toggle',
  18: 'new.room', 19: 'new.room.v', 22: 'call', 24: 'load.pic', 25: 'draw.pic', 30: 'load.view', 33: 'animate.obj', 35: 'draw', 36: 'erase',
  37: 'position', 38: 'position.v', 41: 'set.view', 42: 'set.view.v', 43: 'set.loop', 47: 'set.cel', 54: 'set.priority', 92: 'get', 94: 'drop',
  95: 'put', 101: 'print', 102: 'print.v', 103: 'display', 130: 'random', 151: 'print.at', 122: 'add.to.pic', 70: 'stop.cycling', 71: 'start.cycling',
  81: 'move.obj', 77: 'stop.motion', 79: 'step.size', 90: 'block', 144: 'log',
};
const TESTS: Record<number, [string, number]> = {
  1: ['equaln', 2], 2: ['equalv', 2], 3: ['lessn', 2], 4: ['lessv', 2], 5: ['greatern', 2], 6: ['greaterv', 2], 7: ['isset', 1], 8: ['isset.v', 1],
  9: ['has', 1], 10: ['obj.in.room', 2], 11: ['posn', 5], 12: ['controller', 1], 13: ['have.key', 0], 15: ['compare.strings', 2],
  16: ['obj.in.box', 5], 17: ['center.posn', 5], 18: ['right.posn', 5],
};

export function loadWords(dir: string): Map<number, string> {
  const m = new Map<number, string>();
  const f = findGameFile(dir, 'WORDS.TOK');
  if (!f) return m;
  const vocab = parseWords(fs.readFileSync(f));
  for (const [w, id] of vocab.words) if (!m.has(id)) m.set(id, w);
  return m;
}

/** Decode an AGI 0xff condition block with proper 0xfc (A || B) bracketing. */
function decodeConds(b: Buffer, start: number, words: Map<number, string>): { expr: string; next: number } | { error: string } {
  let p = start;
  const top: string[] = [];
  let orGroup: string[] | null = null;
  let neg = false;
  for (;;) {
    const t = b[p++]!;
    if (t === 0xff) break;
    if (t === 0xfd) { neg = true; continue; }
    if (t === 0xfc) {
      if (orGroup === null) orGroup = [];
      else { top.push(`(${orGroup.join(' || ')})`); orGroup = null; }
      continue;
    }
    let atom: string;
    if (t === 14) {
      const n = b[p++]!;
      const ws: string[] = [];
      for (let i = 0; i < n; i++) {
        const id = b.readUInt16LE(p); p += 2;
        ws.push(id === 9999 ? '*' : id === 1 ? 'any' : (words.get(id) ?? `#${id}`));
      }
      atom = `${neg ? '!' : ''}said(${ws.join(' ')})`;
    } else {
      const d = TESTS[t];
      if (!d) return { error: `?? bad test ${t} at ${p - 1}` };
      const a = Array.from(b.subarray(p, p + d[1]));
      p += d[1];
      atom = `${neg ? '!' : ''}${d[0]}(${a.join(',')})`;
    }
    (orGroup ?? top).push(atom);
    neg = false;
  }
  if (orGroup !== null) top.push(`(${orGroup.join(' || ')})`);
  return { expr: top.join(' && '), next: p };
}

export interface Disasm { lines: string[]; ok: boolean }

export function disassemble(b: Buffer, words: Map<number, string>, msgs: Record<number, string>): Disasm {
  const end = 2 + b.readUInt16LE(0);
  const lines: string[] = [];
  const closes: number[] = [];
  let p = 2;
  const ind = () => '  '.repeat(closes.length);
  const msg = (n: number) => JSON.stringify(msgs[n] ?? `<msg ${n}?>`);
  while (p < end) {
    while (closes.length && closes[closes.length - 1]! <= p) { closes.pop(); lines.push(`${ind()}}`); }
    const at = p;
    const op = b[p++]!;
    if (op === 0xff) {
      const c = decodeConds(b, p, words);
      if ('error' in c) return { lines: [...lines, c.error], ok: false };
      p = c.next;
      const size = b.readUInt16LE(p);
      p += 2;
      lines.push(`${ind()}if (${c.expr}) {`);
      closes.push(p + size);
    } else if (op === 0xfe) {
      const off = b.readInt16LE(p);
      p += 2;
      lines.push(`${ind()}goto ${p + off}`);
    } else {
      const n = ACTION_ARGC[op];
      if (n === undefined || op > 169) return { lines: [...lines, `?? bad op ${op} at ${at}`], ok: false };
      const a = Array.from(b.subarray(p, p + n));
      p += n;
      const name = NAMES[op] ?? `cmd${op}`;
      if (op === 101) lines.push(`${ind()}print(${msg(a[0]!)})`);
      else if (op === 151) lines.push(`${ind()}print.at(${msg(a[0]!)}, ${a.slice(1).join(',')})`);
      else lines.push(`${ind()}${name}(${a.join(',')})`);
    }
  }
  while (closes.length) { closes.pop(); lines.push(`${ind()}}`); }
  return { lines, ok: p === end };
}

/**
 * Condensed view for puzzle analysis: only the lines that move the player or change the inventory/score,
 * each prefixed with the innermost enclosing conditions (said() resolved to words).
 */
export function summarize(b: Buffer, words: Map<number, string>, interesting: (op: number, a: number[]) => string | null): string[] {
  const end = 2 + b.readUInt16LE(0);
  const out: string[] = [];
  const stack: { cond: string; close: number }[] = [];
  let p = 2;
  while (p < end) {
    while (stack.length && stack[stack.length - 1]!.close <= p) stack.pop();
    const op = b[p++]!;
    if (op === 0xff) {
      const c = decodeConds(b, p, words);
      if ('error' in c) break;
      p = c.next;
      const size = b.readUInt16LE(p);
      p += 2;
      stack.push({ cond: c.expr, close: p + size });
    } else if (op === 0xfe) {
      p += 2;
    } else if (op !== 0) {
      const n = ACTION_ARGC[op]!;
      const a = Array.from(b.subarray(p, p + n));
      p += n;
      const what = interesting(op, a);
      if (what) out.push(`${stack.map((x) => `[${x.cond}]`).join('')} => ${what}`);
    }
  }
  return out;
}
