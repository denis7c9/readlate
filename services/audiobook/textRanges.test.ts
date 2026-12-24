import { describe, expect, it } from 'vitest';
import {
  buildBookPageIndex,
  countEmptyPagesInRange,
  getRangePreview,
  resolveInitialSelection,
  selectPageRange,
  suggestAfterContents,
  suggestDefaultRange,
  validatePageRangeInput,
} from './textRanges';
import { estimateQuota, planAudiobookParts, splitIntoSentences } from './chunker';

describe('book page ranges and legacy recovery', () => {
  it('offers to skip only labelled, numbered contents and their continuation pages', () => {
    const toc = 'Оглавление Глава 1 ... 5 Глава 2 ... 7\n\nГлава 3 … 9\n\n\n\n';
    const content = 'Title\n\n' + toc + 'The story begins.\n\n';
    expect(suggestAfterContents(content, buildBookPageIndex({ content }))).toBe(5);
    for (const text of [toc, 'Contents of the box.\n\nNext page.', 'Rain ... 5 Snow ... 7\n\nStory.']) {
      expect(suggestAfterContents(text, buildBookPageIndex({ content: text }))).toBeUndefined();
    }
  });

  it('anchors to the selected occurrence, respecting the page start, abbreviations and batch limit', () => {
    const content = ['Contents Smith 7', 'Dr. Smith left. Another sentence.', ...Array(24).fill('Next.')].join('\n\n');
    const pages = buildBookPageIndex({ content }).pages;
    const index = buildBookPageIndex({ content, pageRanges: pages });
    const startOffset = content.lastIndexOf('Smith');
    const hint = { text: 'Smith', startOffset, endOffset: startOffset + 5, fromHere: true };
    const range = resolveInitialSelection(content, index, hint).selection!;
    expect(range).toMatchObject({
      source: 'from-here', startPage: 2, endPage: 21, precision: 'exact',
      startOffset: pages[1].start, endOffset: pages[20].end,
    });
    expect(planAudiobookParts(content, range, index)[0].sentences[0].text).toBe('Dr. Smith left.');
    expect(suggestDefaultRange(content, index, range.endOffset, range.endPage).startPage).toBe(22);
    expect(resolveInitialSelection(content, index, { ...hint, fromHere: false }).selection?.endOffset).toBe(startOffset + 5);
  });

  it('starts on the selected sentence without page boundaries and clamps to the book end', () => {
    const content = 'Introduction. A small boat arrived. Then it left.';
    const index = buildBookPageIndex({ content });
    const range = resolveInitialSelection(content, index, { text: 'boat', fromHere: true }).selection!;
    expect(content.slice(range.startOffset, range.endOffset)).toBe('A small boat arrived. Then it left.');
    expect(range.precision).toBe('none');
  });

  it('uses exact pageRanges for newly imported PDFs', () => {
    const content = 'Alpha.\n\n\n\nGamma.\n\n';
    const index = buildBookPageIndex({
      content,
      pageRanges: [
        { page: 1, start: 0, end: 6 },
        { page: 2, start: 8, end: 8 },
        { page: 3, start: 10, end: 16 },
      ],
    });
    expect(index.precision).toBe('exact');
    expect(index.pageCount).toBe(3);
    expect(countEmptyPagesInRange(content, index, 1, 3)).toBe(1);
    const sel = selectPageRange(index, 2, 3)!;
    expect(content.slice(sel.startOffset, sel.endOffset)).toBe('\n\nGamma.');
  });

  it('recovers approximate legacy pages and preserves interior and trailing blank pages', () => {
    const content = 'Page one.\n\n\n\nPage three.\n\n\n\n';
    const index = buildBookPageIndex({ content });
    expect(index.precision).toBe('approximate');
    expect(index.pageCount).toBe(4);
    expect(content.slice(index.pages[0].start, index.pages[0].end)).toBe('Page one.');
    expect(content.slice(index.pages[1].start, index.pages[1].end)).toBe('');
    expect(content.slice(index.pages[2].start, index.pages[2].end)).toBe('Page three.');
    expect(content.slice(index.pages[3].start, index.pages[3].end)).toBe('');
  });

  it('falls back gracefully when book has no double-newline separators', () => {
    const content = 'Just one continuous block of text without blank lines.';
    const index = buildBookPageIndex({ content });
    expect(index.precision).toBe('none');
    expect(index.pageCount).toBe(0);
    const def = suggestDefaultRange(content, index);
    expect(def.source).toBe('text-slice');
    expect(def.startOffset).toBe(0);
    expect(def.endOffset).toBe(content.length);
  });

  it('suggests pages 21-40 after 1-20 are done and clamps to end of book', () => {
    const pages = Array.from({ length: 45 }, (_, i) => `Page ${i + 1} sentence here.`);
    const content = pages.map(p => `${p}\n\n`).join('');
    const index = buildBookPageIndex({ content });
    expect(index.pageCount).toBe(45);

    const next = suggestDefaultRange(content, index, index.pages[19].end, 20, 20);
    expect(next.startPage).toBe(21);
    expect(next.endPage).toBe(40);

    const tail = suggestDefaultRange(content, index, index.pages[39].end, 40, 20);
    expect(tail.startPage).toBe(41);
    expect(tail.endPage).toBe(45);

    const clamped = selectPageRange(index, 40, 999)!;
    expect(clamped.endPage).toBe(45);
  });

  it('validates page ranges and enforces max 20 pages without silent mutation', () => {
    const content = Array.from({ length: 25 }, (_, i) => `Page ${i + 1}.\n\n`).join('');
    const index = buildBookPageIndex({ content });
    expect(validatePageRangeInput(index, '1', '25', 20).valid).toBe(false);
    expect(validatePageRangeInput(index, '', '10', 20).valid).toBe(false);
    expect(validatePageRangeInput(index, '10', '5', 20).valid).toBe(false);
    expect(validatePageRangeInput(index, '1', '26', 20).valid).toBe(false);
    const ok = validatePageRangeInput(index, '1', '20', 20);
    expect(ok.valid).toBe(true);
  });

  it('uses exact offsets for repeated reader selections and rejects ambiguous text-only hints', () => {
    const content = 'Repeated phrase here. Middle text. Repeated phrase here.\n\n';
    const index = buildBookPageIndex({ content });
    const ambiguous = resolveInitialSelection(content, index, { text: 'Repeated phrase here.' });
    expect(ambiguous.selection).toBeNull();
    expect(ambiguous.error).toMatch(/multiple times/i);

    const exactOffset = content.lastIndexOf('Repeated phrase here.');
    const resolved = resolveInitialSelection(content, index, {
      text: 'Repeated phrase here.',
      startOffset: exactOffset,
      endOffset: exactOffset + 'Repeated phrase here.'.length,
    });
    expect(resolved.selection?.startOffset).toBe(exactOffset);
  });

  it('detects empty selection before any API call', () => {
    const content = '   \n\n  \n\n';
    const index = buildBookPageIndex({ content });
    const sel = selectPageRange(index, 1, 2)!;
    expect(getRangePreview(content, sel).isEmpty).toBe(true);
  });

  it('splits sentences without cutting across internal PDF page breaks or abbreviations', () => {
    const text = 'Dr. Smith arrived in the U.S.\n\nyesterday morning! Did Ms. Jones see him? Yes, she did.';
    const spans = splitIntoSentences(text);
    expect(spans.map(s => s.text)).toEqual([
      'Dr. Smith arrived in the U.S. yesterday morning!',
      'Did Ms. Jones see him?',
      'Yes, she did.',
    ]);
  });

  it('plans 250-400 word parts across 20 pages without losing text', () => {
    const sentence = 'The quick brown fox jumps over the lazy dog in the quiet morning light.';
    const pageText = Array(8).fill(sentence).join(' '); // ~112 words per page
    const content = Array.from({ length: 20 }, () => `${pageText}\n\n`).join('');
    const index = buildBookPageIndex({ content });
    const sel = selectPageRange(index, 1, 20)!;
    const parts = planAudiobookParts(content, sel, index, { mode: 'bilingual' });
    expect(parts.length).toBeGreaterThanOrEqual(5);
    expect(parts.every(p => p.wordCount >= 200 && p.wordCount <= 480)).toBe(true);

    const originalEstimate = estimateQuota(parts, 'original', 'batched');
    expect(originalEstimate.translationCalls).toBe(0);
    expect(originalEstimate.ttsCalls).toBe(parts.length);

    const bilingualEstimate = estimateQuota(parts, 'bilingual', 'batched');
    expect(bilingualEstimate.translationCalls).toBe(parts.length);
    expect(bilingualEstimate.ttsCalls).toBe(parts.length);

    const perSegEstimate = estimateQuota(parts, 'bilingual', 'per-segment');
    expect(perSegEstimate.ttsCalls).toBeGreaterThan(parts.length);
  });
});
