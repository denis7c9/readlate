import { describe, expect, it, vi } from 'vitest';
import { extractPdfWithPageRanges, extractTextFromPdf } from './pdf';

function pdfFile() {
  const file = new File(['pdf bytes'], 'book.pdf', { type: 'application/pdf' });
  const bytes = new ArrayBuffer(8);
  // jsdom does not implement Blob.arrayBuffer.
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
  return { file, bytes };
}

describe('PDF text extraction', () => {
  it('keeps page order and skips non-text marked-content records', async () => {
    const { file, bytes } = pdfFile();
    const getPage = vi.fn(async (page: number) => ({
      getTextContent: async () => ({
        items: [{ type: 'beginMarkedContent' }, { str: `Page ${page}` }, { str: 'text' }],
      }),
    }));
    const getDocument = vi.fn(() => ({ promise: Promise.resolve({ numPages: 2, getPage }) }));
    vi.stubGlobal('pdfjsLib', { getDocument });
    expect(await extractTextFromPdf(file)).toBe('Page 1 text\n\nPage 2 text\n\n');
    expect(getDocument).toHaveBeenCalledWith(bytes);
    expect(getPage.mock.calls).toEqual([[1], [2]]);
  });

  it('records exact 1-indexed page offsets including empty pages', async () => {
    const { file } = pdfFile();
    const pages = ['First page.', '', 'Third page!'];
    const getPage = vi.fn(async (page: number) => ({
      getTextContent: async () => ({
        items: pages[page - 1] ? [{ str: pages[page - 1] }] : [],
      }),
    }));
    vi.stubGlobal('pdfjsLib', {
      getDocument: () => ({ promise: Promise.resolve({ numPages: 3, getPage }) }),
    });
    const result = await extractPdfWithPageRanges(file);
    expect(result.content).toBe('First page.\n\n\n\nThird page!\n\n');
    expect(result.pageRanges).toEqual([
      { page: 1, start: 0, end: 11 },
      { page: 2, start: 13, end: 13 },
      { page: 3, start: 15, end: 26 },
    ]);
    expect(result.content.slice(result.pageRanges[0].start, result.pageRanges[0].end)).toBe('First page.');
    expect(result.content.slice(result.pageRanges[1].start, result.pageRanges[1].end)).toBe('');
    expect(result.content.slice(result.pageRanges[2].start, result.pageRanges[2].end)).toBe('Third page!');
  });

  it('reports an unreadable PDF as a parsing error', async () => {
    const { file } = pdfFile();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('pdfjsLib', {
      getDocument: () => ({ promise: Promise.reject(new Error('Invalid PDF')) }),
    });
    await expect(extractTextFromPdf(file)).rejects.toThrow('Could not parse PDF file.');
  });
});
