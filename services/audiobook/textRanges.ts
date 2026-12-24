import type { Book, PdfPageRange } from '../../types';
import type { BookPageIndex, TextRangeSelection } from './types';
import { AUDIOBOOK_DEFAULT_MAX_PAGES } from './config';
import { splitIntoSentences } from './sentences';

const DEFAULT_SLICE_CHARS = 20_000;

/**
 * Resolves exact page boundaries (new PDFs) or recovers approximate page
 * boundaries in memory for legacy books created by `services/pdf.ts` without
 * modifying `Book.content` or `localStorage`.
 */
export const buildBookPageIndex = (book: Pick<Book, 'content' | 'pageRanges'>): BookPageIndex => {
  if (book.pageRanges && book.pageRanges.length > 0) {
    const clamped = book.pageRanges.map(r => ({
      page: r.page,
      start: Math.max(0, Math.min(r.start, book.content.length)),
      end: Math.max(0, Math.min(r.end, book.content.length)),
    }));
    return {
      precision: 'exact',
      pages: clamped,
      pageCount: clamped.length,
    };
  }

  const content = book.content;
  if (!content.includes('\n\n')) {
    return {
      precision: 'none',
      pages: [],
      pageCount: 0,
    };
  }

  const rawParts = content.split('\n\n');
  // services/pdf.ts appends `\n\n` after every page, leaving a single trailing empty element.
  const endsWithSeparator = content.endsWith('\n\n');
  const pageTexts = endsWithSeparator ? rawParts.slice(0, -1) : rawParts;

  const pages: PdfPageRange[] = [];
  let offset = 0;
  for (let i = 0; i < pageTexts.length; i++) {
    const text = pageTexts[i];
    pages.push({
      page: i + 1,
      start: offset,
      end: offset + text.length,
    });
    offset += text.length + 2; // length of '\n\n'
  }

  return {
    precision: 'approximate',
    pages,
    pageCount: pages.length,
  };
};

/**
 * Computes a clamped 1-indexed inclusive page selection and its exact character
 * offsets within `book.content`.
 */
export const selectPageRange = (
  index: BookPageIndex,
  requestedStartPage: number,
  requestedEndPage: number,
): TextRangeSelection | null => {
  if (index.pageCount === 0) return null;
  const startPage = Math.max(1, Math.min(Math.floor(requestedStartPage), index.pageCount));
  const endPage = Math.max(startPage, Math.min(Math.floor(requestedEndPage), index.pageCount));
  const first = index.pages[startPage - 1];
  const last = index.pages[endPage - 1];
  return {
    source: 'pages',
    startPage,
    endPage,
    startOffset: first.start,
    endOffset: last.end,
    precision: index.precision,
  };
};

export interface InitialSelectionHint {
  text: string;
  fromHere?: boolean;
  startOffset?: number;
  endOffset?: number;
}

export type PageRangeValidation =
  | { valid: true; selection: TextRangeSelection }
  | { valid: false; error: string };

/**
 * Validates user-entered 1-indexed inclusive page bounds and enforces the
 * max-pages cap (default 20 pages) instead of silently altering the range.
 */
export const validatePageRangeInput = (
  index: BookPageIndex,
  startRaw: string,
  endRaw: string,
  maxPages: number = AUDIOBOOK_DEFAULT_MAX_PAGES,
): PageRangeValidation => {
  if (index.pageCount === 0) {
    return { valid: false, error: 'This book has no page boundaries. Select by text offset instead.' };
  }
  if (!startRaw.trim() || !endRaw.trim()) {
    return { valid: false, error: 'Enter both start and end page numbers.' };
  }
  if (!/^\d+$/.test(startRaw.trim()) || !/^\d+$/.test(endRaw.trim())) {
    return { valid: false, error: 'Page numbers must be whole numbers.' };
  }
  const startPage = Number(startRaw.trim());
  const endPage = Number(endRaw.trim());
  if (startPage < 1 || startPage > index.pageCount || endPage < 1 || endPage > index.pageCount) {
    return { valid: false, error: `Page numbers must be between 1 and ${index.pageCount}.` };
  }
  if (endPage < startPage) {
    return { valid: false, error: 'End page must be greater than or equal to start page.' };
  }
  if (endPage - startPage + 1 > maxPages) {
    return { valid: false, error: `Select at most ${maxPages} pages per batch (currently ${endPage - startPage + 1}).` };
  }
  const selection = selectPageRange(index, startPage, endPage);
  if (!selection) {
    return { valid: false, error: 'Invalid page range.' };
  }
  return { valid: true, selection };
};

export type SliceRangeValidation =
  | { valid: true; selection: TextRangeSelection }
  | { valid: false; error: string };

export const validateSliceRangeInput = (
  contentLength: number,
  index: BookPageIndex,
  startRaw: string,
  endRaw: string,
): SliceRangeValidation => {
  if (!startRaw.trim() || !endRaw.trim()) {
    return { valid: false, error: 'Enter both start and end character offsets.' };
  }
  if (!/^\d+$/.test(startRaw.trim()) || !/^\d+$/.test(endRaw.trim())) {
    return { valid: false, error: 'Character offsets must be non-negative whole numbers.' };
  }
  const startOffset = Number(startRaw.trim());
  const endOffset = Number(endRaw.trim());
  if (startOffset >= contentLength || endOffset > contentLength) {
    return { valid: false, error: `Character offsets must be within 0–${contentLength.toLocaleString()}.` };
  }
  if (endOffset <= startOffset) {
    return { valid: false, error: 'End character offset must be greater than start offset.' };
  }
  return {
    valid: true,
    selection: {
      source: 'text-slice',
      startOffset,
      endOffset,
      precision: index.precision,
    },
  };
};

export interface SelectionResolution {
  selection: TextRangeSelection | null;
  error?: string;
}

const locateSelection = (
  content: string,
  index: BookPageIndex,
  hint: InitialSelectionHint,
): SelectionResolution => {
  if (
    typeof hint.startOffset === 'number'
    && typeof hint.endOffset === 'number'
    && hint.startOffset >= 0
    && hint.endOffset > hint.startOffset
    && hint.endOffset <= content.length
  ) {
    const span = findPagesForOffsets(index, hint.startOffset, hint.endOffset);
    return {
      selection: {
        source: 'selection',
        startOffset: hint.startOffset,
        endOffset: hint.endOffset,
        startPage: span?.startPage,
        endPage: span?.endPage,
        precision: index.precision,
      },
    };
  }

  const trimmed = hint.text.trim();
  if (!trimmed) {
    return { selection: null, error: 'Selection is empty.' };
  }
  const firstIdx = content.indexOf(trimmed);
  if (firstIdx < 0) {
    return {
      selection: null,
      error: 'Could not locate the exact selection in the book text. Adjust the text offset manually.',
    };
  }
  const secondIdx = content.indexOf(trimmed, firstIdx + 1);
  if (secondIdx >= 0) {
    return {
      selection: null,
      error: 'This selected phrase appears multiple times in the book. Select a longer phrase or use text offsets.',
    };
  }
  const startOffset = firstIdx;
  const endOffset = firstIdx + trimmed.length;
  const span = findPagesForOffsets(index, startOffset, endOffset);
  return {
    selection: {
      source: 'selection',
      startOffset,
      endOffset,
      startPage: span?.startPage,
      endPage: span?.endPage,
      precision: index.precision,
    },
  };
};

export const resolveInitialSelection = (
  content: string,
  index: BookPageIndex,
  hint: InitialSelectionHint,
  maxPages = AUDIOBOOK_DEFAULT_MAX_PAGES,
): SelectionResolution => {
  const resolved = locateSelection(content, index, hint);
  if (!hint.fromHere || !resolved.selection) return resolved;

  const { startOffset: anchor, startPage } = resolved.selection;
  const page = startPage ? index.pages[startPage - 1] : undefined;
  // Never reach back into an earlier page (often unpunctuated front matter).
  const blockStart = page?.start ?? content.lastIndexOf('\n', anchor) + 1;
  const blockEnd = page?.end ?? Math.min(content.length, anchor + 1);
  const sentences = splitIntoSentences(content.slice(blockStart, blockEnd), blockStart);
  const sentence = sentences.find(s => s.startOffset <= anchor && anchor < s.endOffset);
  const startOffset = sentence && (page || anchor - sentence.startOffset < DEFAULT_SLICE_CHARS)
    ? sentence.startOffset : anchor;
  const last = startPage ? index.pages[Math.min(index.pageCount, startPage + maxPages - 1) - 1] : undefined;
  return {
    selection: {
      source: 'from-here',
      startOffset,
      endOffset: last?.end ?? Math.min(content.length, startOffset + DEFAULT_SLICE_CHARS),
      startPage,
      endPage: last?.page,
      precision: index.precision,
    },
  };
};

/** Suggest only a page to preview. Never remove pages or change the default range. */
export const suggestAfterContents = (content: string, index: BookPageIndex): number | undefined => {
  let inContents = false;
  for (const page of index.pages.slice(0, AUDIOBOOK_DEFAULT_MAX_PAGES)) {
    const text = content.slice(page.start, page.end).trim();
    if (!text) continue;
    const heading = /^(?:\d+\s+)?(?:(?:table of )?contents|оглавление|содержание)(?:\s|$)/iu.test(text);
    if (!inContents && !heading) continue;
    const references = text.match(/(?:\.{3}|…|(?:\.\s){3})\s*\d+/g)?.length ?? 0;
    if (!inContents) {
      if (heading && references >= 2) inContents = true;
    } else if (!heading && references === 0) {
      return page.page;
    }
  }
  return undefined;
};

/**
 * Suggests the default range (up to 20 pages) starting right after the last
 * fully prepared page/offset.
 */
export const suggestDefaultRange = (
  content: string,
  index: BookPageIndex,
  lastCompletedEndOffset: number = 0,
  lastCompletedEndPage?: number,
  maxPages: number = AUDIOBOOK_DEFAULT_MAX_PAGES,
  initialSelection?: InitialSelectionHint,
): TextRangeSelection => {
  if (initialSelection && initialSelection.text.trim().length > 0) {
    const resolved = resolveInitialSelection(content, index, initialSelection, maxPages);
    if (resolved.selection) return resolved.selection;
  }

  if (index.pageCount > 0) {
    let startPage = 1;
    if (typeof lastCompletedEndPage === 'number' && lastCompletedEndPage >= 1) {
      startPage = Math.min(index.pageCount, lastCompletedEndPage + 1);
    } else if (lastCompletedEndOffset > 0) {
      const next = index.pages.find(p => p.start >= lastCompletedEndOffset || p.end > lastCompletedEndOffset);
      startPage = next ? next.page : index.pageCount;
    }
    const endPage = Math.min(index.pageCount, startPage + maxPages - 1);
    const selected = selectPageRange(index, startPage, endPage);
    if (selected) return selected;
  }

  const safeStart = Math.max(0, Math.min(lastCompletedEndOffset, content.length));
  const startOffset = safeStart < content.length ? safeStart : 0;
  const endOffset = Math.min(content.length, startOffset + DEFAULT_SLICE_CHARS);
  return {
    source: 'text-slice',
    startOffset,
    endOffset,
    precision: index.precision,
  };
};

export const findPagesForOffsets = (
  index: BookPageIndex,
  startOffset: number,
  endOffset: number,
): { startPage: number; endPage: number } | null => {
  if (index.pageCount === 0) return null;
  let startPage = index.pages[0].page;
  let endPage = index.pages[index.pages.length - 1].page;
  for (const p of index.pages) {
    if (p.end >= startOffset) {
      startPage = p.page;
      break;
    }
  }
  for (let i = index.pages.length - 1; i >= 0; i--) {
    const p = index.pages[i];
    if (p.start <= endOffset) {
      endPage = Math.max(startPage, p.page);
      break;
    }
  }
  return { startPage, endPage };
};

export const getRangePreview = (
  content: string,
  selection: TextRangeSelection,
  previewChars: number = 140,
): { rawText: string; trimmedText: string; startPreview: string; endPreview: string; isEmpty: boolean; wordCount: number } => {
  const safeStart = Math.max(0, Math.min(selection.startOffset, content.length));
  const safeEnd = Math.max(safeStart, Math.min(selection.endOffset, content.length));
  const rawText = content.slice(safeStart, safeEnd);
  const trimmedText = rawText.replace(/\s+/g, ' ').trim();
  if (!trimmedText) {
    return { rawText, trimmedText: '', startPreview: '', endPreview: '', isEmpty: true, wordCount: 0 };
  }
  const words = trimmedText.split(/\s+/);
  const startPreview = trimmedText.length > previewChars
    ? `${trimmedText.slice(0, previewChars).trimEnd()}…`
    : trimmedText;
  const endPreview = trimmedText.length > previewChars
    ? `…${trimmedText.slice(trimmedText.length - previewChars).trimStart()}`
    : trimmedText;
  return {
    rawText,
    trimmedText,
    startPreview,
    endPreview,
    isEmpty: false,
    wordCount: words.length,
  };
};

/**
 * Counts pages covered by a book that are completely blank (whitespace-only)
 * inside a selected page range.
 */
export const countEmptyPagesInRange = (
  content: string,
  index: BookPageIndex,
  startPage?: number,
  endPage?: number,
): number => {
  if (!index.pages.length || startPage === undefined || endPage === undefined) return 0;
  let empty = 0;
  for (let p = startPage; p <= endPage; p++) {
    const entry = index.pages[p - 1];
    if (!entry) continue;
    if (content.slice(entry.start, entry.end).trim().length === 0) empty++;
  }
  return empty;
};

/**
 * Produces a stable, fast FNV-1a hex hash for cache invalidation without
 * storing copies of book text in logs.
 */
export const hashText = (input: string): string => {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
};
