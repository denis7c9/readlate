import type { SentenceSpan } from './types';

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc',
  'e.g', 'i.e', 'no', 'vol', 'ch', 'p', 'pp', 'fig', 'inc', 'ltd',
  'co', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep',
  'sept', 'oct', 'nov', 'dec', 'u.s', 'u.k', 'a.m', 'p.m',
]);

export const countWords = (text: string): number => {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
};

const isAbbreviationBeforeDot = (text: string, dotIndex: number): boolean => {
  let start = dotIndex - 1;
  while (start >= 0 && /[A-Za-z.]/.test(text[start])) start--;
  const token = text.slice(start + 1, dotIndex).toLowerCase();
  if (!token) return false;
  if (ABBREVIATIONS.has(token)) return true;
  // Single capital initial like "J. K. Rowling"
  if (/^[a-z]$/.test(token)) return true;
  // Initialism like "U.S"
  if (/^([a-z]\.)+[a-z]$/.test(token)) return true;
  return false;
};

/**
 * Splits a text slice into sentences while keeping exact offsets relative to
 * `baseOffset` (the start of the slice inside `book.content`).
 * Internal PDF page breaks (`\n\n`) do NOT split mid-sentence; whitespace is
 * normalized inside each sentence's `.text`.
 */
export const splitIntoSentences = (slice: string, baseOffset: number = 0): SentenceSpan[] => {
  if (!slice.trim()) return [];

  const spans: SentenceSpan[] = [];
  let start = 0;

  const pushSpan = (rawStart: number, rawEnd: number) => {
    let s = rawStart;
    let e = rawEnd;
    while (s < e && /\s/.test(slice[s])) s++;
    while (e > s && /\s/.test(slice[e - 1])) e--;
    if (e <= s) return;
    const normalized = slice.slice(s, e).replace(/\s+/g, ' ').trim();
    if (!normalized) return;
    spans.push({
      id: spans.length + 1,
      text: normalized,
      startOffset: baseOffset + s,
      endOffset: baseOffset + e,
      wordCount: countWords(normalized),
    });
  };

  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;

    // Handle ellipsis ("..." or "…") or repeated punctuation ("?!")
    let end = i;
    while (end + 1 < slice.length && (slice[end + 1] === '.' || slice[end + 1] === '!' || slice[end + 1] === '?')) {
      end++;
    }

    // Do not split on decimal numbers like 3.14
    if (ch === '.' && end === i && i > 0 && /\d/.test(slice[i - 1]) && i + 1 < slice.length && /\d/.test(slice[i + 1])) {
      continue;
    }

    // Do not split on common abbreviations like "Dr." or "U.S."
    if (ch === '.' && end === i && isAbbreviationBeforeDot(slice, i)) {
      continue;
    }

    // Include closing quotes / brackets attached to the punctuation
    while (end + 1 < slice.length && /["'”’»)\]]/.test(slice[end + 1])) {
      end++;
    }

    // A sentence ends if followed by whitespace or end-of-slice.
    const nextChar = slice[end + 1];
    if (nextChar !== undefined && !/\s/.test(nextChar)) {
      i = end;
      continue;
    }

    // Check next non-whitespace char: if it's lowercase after a dot, likely not a sentence break
    let peek = end + 1;
    while (peek < slice.length && /\s/.test(slice[peek])) peek++;
    if (peek < slice.length && ch === '.' && end === i && /^[a-zа-яё]/.test(slice[peek])) {
      i = end;
      continue;
    }

    pushSpan(start, end + 1);
    start = end + 1;
    i = end;
  }

  if (start < slice.length) {
    pushSpan(start, slice.length);
  }

  return spans;
};
