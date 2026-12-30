// The AGI text parser: lowercase, strip apostrophes/quotes, split on punctuation/hyphens,
// match the longest vocabulary phrase at each position, with fast 1-edit typo recovery.
import type { Vocabulary } from '../../../shared/agi/logic';

export interface ParsedLine {
  /** Word ids in order (ignored filler words, id 0, are dropped). */
  ids: number[];
  /** The source text of each non-ignored word (plus the first unknown word if any), for %wN codes. */
  texts: string[];
  /** 1-based index of the first unknown word, or 0 if every word was understood. */
  unknown: number;
  /** Single-word typo corrections applied as [rawToken, matchedWord]. */
  corrections: [string, string][];
}

// Single-word vocabulary buckets indexed by word length, cached per Vocabulary instance.
const singleWordIndex = new WeakMap<Vocabulary, Map<number, string[]>>();

function getSingleWordsByLen(vocab: Vocabulary): Map<number, string[]> {
  let byLen = singleWordIndex.get(vocab);
  if (byLen) return byLen;
  byLen = new Map<number, string[]>();
  for (const word of vocab.words.keys()) {
    if (word.includes(' ') || word.length < 3) continue;
    let bucket = byLen.get(word.length);
    if (!bucket) { bucket = []; byLen.set(word.length, bucket); }
    bucket.push(word);
  }
  singleWordIndex.set(vocab, byLen);
  return byLen;
}

/** True iff Levenshtein edit distance between `a` and `b` is exactly 1. */
function isEditDist1(a: string, b: string): boolean {
  const la = a.length, lb = b.length;
  const diff = la - lb;
  if (diff < -1 || diff > 1) return false;
  if (diff === 0) {
    let mismatches = 0;
    for (let i = 0; i < la; i++) {
      if (a.charCodeAt(i) !== b.charCodeAt(i) && ++mismatches > 1) return false;
    }
    return mismatches === 1;
  }
  // Ensure `short` has length one less than `long`.
  const short = diff < 0 ? a : b;
  const long = diff < 0 ? b : a;
  let i = 0, j = 0, skipped = false;
  while (i < short.length && j < long.length) {
    if (short.charCodeAt(i) === long.charCodeAt(j)) {
      i++;
      j++;
    } else if (!skipped) {
      skipped = true;
      j++;
    } else {
      return false;
    }
  }
  return true;
}

/** Find a unique 1-edit match in `vocab` for an unknown single token (length >= 4), preferring same first letter. */
function recoverTypo(tok: string, vocab: Vocabulary): string | null {
  if (tok.length < 4) return null;
  const byLen = getSingleWordsByLen(vocab);
  const firstChar = tok.charCodeAt(0);
  const sameFirst: string[] = [];
  const otherFirst: string[] = [];
  for (let len = tok.length - 1; len <= tok.length + 1; len++) {
    const bucket = byLen.get(len);
    if (!bucket) continue;
    for (let k = 0; k < bucket.length; k++) {
      const cand = bucket[k]!;
      if (!isEditDist1(tok, cand)) continue;
      if (cand.charCodeAt(0) === firstChar) sameFirst.push(cand);
      else otherFirst.push(cand);
    }
  }
  const pool = sameFirst.length > 0 ? sameFirst : otherFirst;
  if (pool.length === 0) return null;
  if (pool.length === 1) return pool[0]!;
  // If multiple candidates map to the exact same vocabulary group id, they are synonyms — still unambiguous.
  const firstId = vocab.words.get(pool[0]!);
  for (let k = 1; k < pool.length; k++) {
    if (vocab.words.get(pool[k]!) !== firstId) return null;
  }
  return pool[0]!;
}

export function parseLine(line: string, vocab: Vocabulary): ParsedLine {
  const tokens = line
    .toLowerCase()
    .replace(/['"]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const ids: number[] = [];
  const texts: string[] = [];
  const corrections: [string, string][] = [];
  let unknown = 0;
  let i = 0;
  let wordNo = 0;
  while (i < tokens.length) {
    let matched = false;
    for (let n = Math.min(vocab.maxWordLen, tokens.length - i); n >= 1; n--) {
      const phrase = tokens.slice(i, i + n).join(' ');
      const id = vocab.words.get(phrase);
      if (id !== undefined) {
        if (id !== 0) {
          wordNo++;
          ids.push(id);
          texts.push(phrase);
        }
        i += n;
        matched = true;
        break;
      }
    }
    if (!matched) {
      const tok = tokens[i]!;
      const recovered = recoverTypo(tok, vocab);
      if (recovered !== null) {
        const id = vocab.words.get(recovered)!;
        corrections.push([tok, recovered]);
        if (id !== 0) {
          wordNo++;
          ids.push(id);
          texts.push(recovered);
        }
        i++;
      } else {
        wordNo++;
        texts.push(tok);
        unknown = wordNo;
        break;
      }
    }
  }
  return { ids, texts, unknown, corrections };
}

/** said(pattern): id 1 matches any single word, 9999 matches the rest of the line. */
export function matchSaid(pattern: number[], input: number[]): boolean {
  let i = 0;
  for (const id of pattern) {
    if (id === 9999) return true;
    if (i >= input.length) return false;
    if (id !== 1 && id !== input[i]) return false;
    i++;
  }
  return i === input.length;
}
