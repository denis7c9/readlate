import {
  AUDIOBOOK_DEFAULT_PAUSE_MS,
  AUDIOBOOK_MAX_PART_CHARS,
  AUDIOBOOK_TARGET_MAX_WORDS,
  AUDIOBOOK_TARGET_MIN_WORDS,
  ESTIMATED_WORDS_PER_MINUTE,
} from './config';
import { findPagesForOffsets } from './textRanges';
import type {
  AudiobookMode,
  AudiobookPartPlan,
  BilingualTtsStrategy,
  BookPageIndex,
  QuotaEstimate,
  SentenceSpan,
  TextRangeSelection,
  TranslatedSentence,
} from './types';

import { countWords, splitIntoSentences } from './sentences';
export { splitIntoSentences } from './sentences';

/**
 * Splits a single extraordinarily long sentence along clause/space boundaries
 * so a single TTS request stays within safe length limits.
 */
const splitOversizedSentence = (sentence: SentenceSpan, maxChars: number): SentenceSpan[] => {
  if (sentence.text.length <= maxChars) return [sentence];
  const result: SentenceSpan[] = [];
  let cursor = 0;
  while (cursor < sentence.text.length) {
    let end = Math.min(sentence.text.length, cursor + maxChars);
    if (end < sentence.text.length) {
      const lastComma = sentence.text.lastIndexOf(',', end);
      const lastSpace = sentence.text.lastIndexOf(' ', end);
      if (lastComma > cursor + maxChars * 0.6) end = lastComma + 1;
      else if (lastSpace > cursor + maxChars * 0.5) end = lastSpace;
    }
    const piece = sentence.text.slice(cursor, end).trim();
    if (piece) {
      const ratioStart = cursor / sentence.text.length;
      const ratioEnd = end / sentence.text.length;
      const totalSpan = sentence.endOffset - sentence.startOffset;
      result.push({
        id: 0, // re-assigned below
        text: piece,
        startOffset: sentence.startOffset + Math.floor(totalSpan * ratioStart),
        endOffset: sentence.startOffset + Math.ceil(totalSpan * ratioEnd),
        wordCount: countWords(piece),
      });
    }
    cursor = end;
  }
  return result;
};

/**
 * Groups sentences into audiobook parts of ~250–400 words (and <= maxChars),
 * never crossing outside the selected range and never splitting normal sentences.
 */
export const planAudiobookParts = (
  content: string,
  selection: TextRangeSelection,
  pageIndex: BookPageIndex,
  options?: {
    minWords?: number;
    maxWords?: number;
    maxChars?: number;
    mode?: AudiobookMode;
    pauseMs?: number;
  },
): AudiobookPartPlan[] => {
  const minWords = options?.minWords ?? AUDIOBOOK_TARGET_MIN_WORDS;
  const maxWords = options?.maxWords ?? AUDIOBOOK_TARGET_MAX_WORDS;
  const maxChars = options?.maxChars ?? AUDIOBOOK_MAX_PART_CHARS;
  const mode = options?.mode ?? 'bilingual';
  const pauseMs = options?.pauseMs ?? AUDIOBOOK_DEFAULT_PAUSE_MS;

  const safeStart = Math.max(0, Math.min(selection.startOffset, content.length));
  const safeEnd = Math.max(safeStart, Math.min(selection.endOffset, content.length));
  const slice = content.slice(safeStart, safeEnd);

  const rawSentences = splitIntoSentences(slice, safeStart)
    .flatMap(s => splitOversizedSentence(s, maxChars));

  if (rawSentences.length === 0) return [];

  const groups: SentenceSpan[][] = [];
  let current: SentenceSpan[] = [];
  let currentWords = 0;
  let currentChars = 0;

  for (const sentence of rawSentences) {
    const addedWords = sentence.wordCount;
    const addedChars = sentence.text.length + (current.length > 0 ? 1 : 0);

    const wouldExceedHardLimit = current.length > 0 && (
      currentWords + addedWords > maxWords || currentChars + addedChars > maxChars
    );
    if (wouldExceedHardLimit) {
      groups.push(current);
      current = [];
      currentWords = 0;
      currentChars = 0;
    }

    current.push(sentence);
    currentWords += addedWords;
    currentChars += addedChars;

    if (currentWords >= minWords && currentWords <= maxWords) {
      // Check if remaining words would be too tiny (< 80 words): if so, wait for next iteration?
      // Keeping simple greedy boundary at minWords ensures ~250-400 words consistently.
      groups.push(current);
      current = [];
      currentWords = 0;
      currentChars = 0;
    }
  }

  if (current.length > 0) {
    // Merge a tiny trailing remainder into the previous part if it fits comfortably.
    if (groups.length > 0) {
      const prev = groups[groups.length - 1];
      const prevWords = prev.reduce((sum, s) => sum + s.wordCount, 0);
      const prevChars = prev.reduce((sum, s) => sum + s.text.length + 1, 0);
      if (prevWords + currentWords <= maxWords + 80 && prevChars + currentChars <= maxChars + 400) {
        prev.push(...current);
      } else {
        groups.push(current);
      }
    } else {
      groups.push(current);
    }
  }

  return groups.map((group, idx) => {
    const sentences = group.map((s, sIdx) => ({ ...s, id: sIdx + 1 }));
    const wordCount = sentences.reduce((sum, s) => sum + s.wordCount, 0);
    const text = sentences.map(s => s.text).join(' ');
    const startOffset = sentences[0].startOffset;
    const endOffset = sentences[sentences.length - 1].endOffset;
    const pages = findPagesForOffsets(pageIndex, startOffset, endOffset);

    const baseSpeechSec = (wordCount / ESTIMATED_WORDS_PER_MINUTE) * 60;
    const estimatedSeconds = mode === 'bilingual'
      ? Math.round(baseSpeechSec * 2.1 + sentences.length * 2 * (pauseMs / 1000))
      : Math.round(baseSpeechSec * (mode === 'translation' ? 1.05 : 1));

    return {
      index: idx,
      partNumber: idx + 1,
      startOffset,
      endOffset,
      startPage: pages?.startPage,
      endPage: pages?.endPage,
      text,
      wordCount,
      charCount: text.length,
      sentences,
      estimatedSeconds: Math.max(1, estimatedSeconds),
    };
  });
};

export const estimateQuota = (
  parts: AudiobookPartPlan[],
  mode: AudiobookMode,
  ttsStrategy: BilingualTtsStrategy,
): QuotaEstimate => {
  const partCount = parts.length;
  const totalWords = parts.reduce((sum, p) => sum + p.wordCount, 0);
  const totalSeconds = parts.reduce((sum, p) => sum + p.estimatedSeconds, 0);
  const totalSentences = parts.reduce((sum, p) => sum + p.sentences.length, 0);

  const translationCalls = mode === 'original' ? 0 : partCount;
  const ttsCalls = mode === 'bilingual' && ttsStrategy === 'per-segment'
    ? totalSentences * 2
    : partCount;

  return {
    partCount,
    translationCalls,
    ttsCalls,
    totalCalls: translationCalls + ttsCalls,
    totalWords,
    estimatedMinutes: Math.max(0.1, Math.round((totalSeconds / 60) * 10) / 10),
  };
};

/**
 * Formats a bilingual TTS script for batched mode using Gemini 3.8 inline
 * pause tags (not W3C SSML). Each pair is ordered Original -> pause ->
 * Translation -> pause.
 */
export const buildBilingualTtsScript = (
  sentences: SentenceSpan[],
  translations: TranslatedSentence[],
): string => {
  const map = new Map(translations.map(t => [t.id, t.translation.trim()]));
  const chunks: string[] = [];
  for (const s of sentences) {
    const tr = map.get(s.id);
    if (!tr) {
      throw new Error(`Missing translation for sentence ${s.id}`);
    }
    chunks.push(`${s.text} <short pause> ${tr}`);
  }
  return chunks.join(' <short pause> ');
};

export const buildTranslationOnlyText = (
  sentences: SentenceSpan[],
  translations: TranslatedSentence[],
): string => {
  const map = new Map(translations.map(t => [t.id, t.translation.trim()]));
  const chunks: string[] = [];
  for (const s of sentences) {
    const tr = map.get(s.id);
    if (!tr) {
      throw new Error(`Missing translation for sentence ${s.id}`);
    }
    chunks.push(tr);
  }
  return chunks.join(' ');
};
