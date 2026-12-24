import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import AudiobookPanel from './AudiobookPanel';
import Library from './Library';
import { MemoryAudiobookStore } from '../services/audiobook/db';
import { encodePcmToWavBuffer } from '../services/audiobook/audioNormalize';
import type { AudiobookProvider } from '../services/audiobook/geminiClient';
import type { Book } from '../types';

const makeWav = (durationMs = 200) => {
  const frames = Math.round((durationMs / 1000) * 24000);
  const pcm = new Int16Array(frames);
  pcm.fill(1000);
  return { bytes: encodePcmToWavBuffer(pcm, 24000), mimeType: 'audio/wav' };
};

const fakeEncode = async (samples: Int16Array, sampleRate: number) => ({
  blob: new Blob([new Uint8Array(Math.max(16, Math.floor(samples.length / 4)))], { type: 'audio/mpeg' }),
  durationSec: samples.length / sampleRate,
});

describe('Library and AudiobookPanel UI', () => {
  it('opens Listen button on each legacy book card without opening reader or altering storage', () => {
    const legacyBooks: Book[] = [
      { id: '1', title: 'Legacy One', content: 'Page 1.\n\nPage 2.\n\n', progress: 37, createdAt: 100 },
      { id: '2', title: 'Legacy Two', content: 'No breaks here at all.', progress: 12, createdAt: 200 },
    ];
    localStorage.setItem('lingoreader_books', JSON.stringify(legacyBooks));
    localStorage.setItem('lingoreader_progress', JSON.stringify({ '1': 37, '2': 12 }));

    const onSelectBook = vi.fn();
    const onListenBook = vi.fn();
    render(
      <Library
        books={legacyBooks}
        onSelectBook={onSelectBook}
        onListenBook={onListenBook}
        onRefresh={() => undefined}
        isDarkMode={true}
        toggleTheme={() => undefined}
        targetLanguage="ru"
        onChangeTargetLanguage={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Listen to Legacy One' }));
    expect(onListenBook).toHaveBeenCalledWith(legacyBooks[0]);
    expect(onSelectBook).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Listen to Legacy Two' }));
    expect(onListenBook).toHaveBeenCalledWith(legacyBooks[1]);
    expect(JSON.parse(localStorage.getItem('lingoreader_progress')!)).toEqual({ '1': 37, '2': 12 });
  });

  it('blocks generation when Free Tier is unconfirmed and makes zero calls on open/settings change', async () => {
    const book: Book = {
      id: 'legacy-1',
      title: 'Legacy Novel',
      content: 'Hello world. This is a sample sentence.\n\nSecond page text.\n\n',
      progress: 40,
      createdAt: 0,
    };
    const provider: AudiobookProvider = {
      translateSentences: vi.fn(),
      synthesizeSpeech: vi.fn(),
    };
    render(
      <AudiobookPanel
        book={book}
        targetLanguage="ru"
        isDarkMode={true}
        onClose={() => undefined}
        storeOverride={new MemoryAudiobookStore()}
        providerOverride={provider}
        encodePartOverride={fakeEncode}
        envFlagsOverride={{ apiKeyPresent: true, freeTierConfirmed: false }}
      />,
    );

    expect(screen.getByText(/until Free Tier is confirmed/i)).toBeTruthy();
    expect(screen.getByText(/Approximate page numbers/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Prepare first part' })).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('Audiobook mode'), { target: { value: 'original' } });
    fireEvent.change(screen.getByLabelText('Voice'), { target: { value: 'Kore' } });
    expect(provider.translateSentences).not.toHaveBeenCalled();
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('prepares first part, shows audio player & incomplete download label, and keeps reading progress intact', async () => {
    const pageText = Array(10).fill('The morning train arrived right on time beside the quiet station platform.').join(' ');
    const book: Book = {
      id: 'book-20',
      title: 'Twenty Pages',
      content: Array.from({ length: 12 }, () => `${pageText}\n\n`).join(''),
      progress: 55,
      createdAt: 0,
    };
    localStorage.setItem('lingoreader_books', JSON.stringify([book]));
    localStorage.setItem('lingoreader_progress', JSON.stringify({ 'book-20': 55 }));

    const createObjectUrl = vi.fn(() => 'blob:mock-audio');
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createObjectUrl, revokeObjectURL: revokeObjectUrl }));

    const provider: AudiobookProvider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
      ),
      synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(300)),
    };

    const store = new MemoryAudiobookStore();
    render(
      <AudiobookPanel
        book={book}
        targetLanguage="ru"
        isDarkMode={true}
        onClose={() => undefined}
        storeOverride={store}
        providerOverride={provider}
        encodePartOverride={fakeEncode}
        envFlagsOverride={{ apiKeyPresent: true, freeTierConfirmed: true }}
      />,
    );

    // Zero calls before clicking Prepare; button unlocks once initial load completes.
    expect(provider.translateSentences).not.toHaveBeenCalled();
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare first part' })).toHaveProperty('disabled', false));

    fireEvent.click(screen.getByRole('button', { name: 'Prepare first part' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download part' })).toBeTruthy());
    expect(provider.translateSentences).toHaveBeenCalledTimes(1);
    expect(provider.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Incomplete recording:/i)).toBeTruthy();

    // Reading progress and books in localStorage MUST be completely untouched.
    expect(JSON.parse(localStorage.getItem('lingoreader_progress')!)).toEqual({ 'book-20': 55 });

    // Deleting cached audio keeps the book and its reading progress untouched.
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete audio' }));
    await waitFor(() => expect(screen.getByText(/Cached audio deleted/i)).toBeTruthy());
    expect(JSON.parse(localStorage.getItem('lingoreader_books')!)).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('lingoreader_progress')!)).toEqual({ 'book-20': 55 });
  });

  it('validates 20-page limit, restores unfinished 1-20 job on reopen without skipping, and handles Escape', async () => {
    const content = Array.from({ length: 25 }, () => `${'A long day passed. '.repeat(25)}\n\n`).join('');
    const book: Book = { id: 'book-25', title: 'Twenty Five', content, progress: 0, createdAt: 0 };
    const store = new MemoryAudiobookStore();
    const provider: AudiobookProvider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
      ),
      synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200)),
    };
    const onClose = vi.fn();

    const { unmount } = render(
      <AudiobookPanel
        book={book}
        targetLanguage="ru"
        isDarkMode={true}
        onClose={onClose}
        storeOverride={store}
        providerOverride={provider}
        encodePartOverride={fakeEncode}
        envFlagsOverride={{ apiKeyPresent: true, freeTierConfirmed: true }}
      />,
    );

    // Entering 1-25 must show validation error and block Prepare
    fireEvent.change(screen.getByLabelText('End page'), { target: { value: '25' } });
    expect(screen.getByText(/at most 20 pages/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Prepare first part' })).toHaveProperty('disabled', true);

    // Restore valid 1-20 range, wait for initial load, and prepare first part
    fireEvent.change(screen.getByLabelText('End page'), { target: { value: '20' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare first part' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare first part' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy());

    // Escape closes modal
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();

    // Reopen panel: MUST restore exact unfinished 1-20 range (NOT jump to 2-21!)
    render(
      <AudiobookPanel
        book={book}
        targetLanguage="ru"
        isDarkMode={true}
        onClose={onClose}
        storeOverride={store}
        providerOverride={provider}
        encodePartOverride={fakeEncode}
        envFlagsOverride={{ apiKeyPresent: true, freeTierConfirmed: true }}
      />,
    );
    await waitFor(() => expect((screen.getByLabelText('Start page') as HTMLInputElement).value).toBe('1'));
    expect((screen.getByLabelText('End page') as HTMLInputElement).value).toBe('20');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  });

  it('blocks Prepare until initial restore finishes, preserves RU job language when library switches to EN, and keeps Pause working after Delete audio', async () => {
    const content = Array.from({ length: 25 }, () => `${'A long day passed. '.repeat(25)}\n\n`).join('');
    const book: Book = { id: 'book-recheck', title: 'Recheck', content, progress: 0, createdAt: 0 };
    const store = new MemoryAudiobookStore();
    const onChangeTargetLanguage = vi.fn();

    const ttsDeferred: { resolve: (() => void) | null } = { resolve: null };
    let holdTts = false;
    const provider: AudiobookProvider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
      ),
      synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(() => {
        if (holdTts) {
          return new Promise(resolve => {
            ttsDeferred.resolve = () => resolve(makeWav(200));
          });
        }
        return Promise.resolve(makeWav(200));
      }),
    };

    // 1. Delay listJobsByBook ONCE on initial open: Prepare MUST stay disabled while loading.
    let releaseJobs!: () => void;
    let delayedOnce = false;
    const origListJobs = store.listJobsByBook.bind(store);
    store.listJobsByBook = async id => {
      if (!delayedOnce) {
        delayedOnce = true;
        await new Promise<void>(resolve => { releaseJobs = resolve; });
      }
      return origListJobs(id);
    };

    const { unmount } = render(
      <AudiobookPanel
        book={book}
        targetLanguage="ru"
        onChangeTargetLanguage={onChangeTargetLanguage}
        isDarkMode={true}
        onClose={() => undefined}
        storeOverride={store}
        providerOverride={provider}
        encodePartOverride={fakeEncode}
        envFlagsOverride={{ apiKeyPresent: true, freeTierConfirmed: true }}
      />,
    );
    expect(screen.getByText(/Loading saved audiobook progress/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Prepare first part' })).toHaveProperty('disabled', true);
    releaseJobs();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare first part' })).toHaveProperty('disabled', false));

    // Prepare first part in RU
    fireEvent.click(screen.getByRole('button', { name: 'Prepare first part' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy());
    unmount();

    // 2. Reopen with library default EN: panel MUST restore saved RU job, keeping Resume & Download part!
    store.listJobsByBook = origListJobs;
    render(
      <AudiobookPanel
        book={book}
        targetLanguage="en"
        onChangeTargetLanguage={onChangeTargetLanguage}
        isDarkMode={true}
        onClose={() => undefined}
        storeOverride={store}
        providerOverride={provider}
        encodePartOverride={fakeEncode}
        envFlagsOverride={{ apiKeyPresent: true, freeTierConfirmed: true }}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy());
    await screen.findByRole('button', { name: 'Download part' });
    expect((screen.getByLabelText('Audiobook translation language') as HTMLSelectElement).value).toBe('ru');

    // 3. Delete audio, start Prepare again with delayed TTS: Pause MUST appear and End page MUST be disabled.
    const deleteBtn = screen.getByRole('button', { name: 'Delete audio' }) as HTMLButtonElement;
    await waitFor(() => expect(deleteBtn.disabled).toBe(false));
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(deleteBtn);
    await waitFor(() => expect(screen.getByText(/Cached audio deleted/i)).toBeTruthy());

    holdTts = true;
    const prepareAgain = screen.getByRole('button', { name: 'Prepare first part' });
    await waitFor(() => expect(prepareAgain).toHaveProperty('disabled', false));
    fireEvent.click(prepareAgain);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy());
    expect((screen.getByLabelText('End page') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    ttsDeferred.resolve?.();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy());
  });
});

it('moves past contents only on request, preserving the manual page selector', async () => {
  const content = ['Title', 'Contents First ... 3 Second ... 12', ...Array(24).fill('Chapter text.')].join('\n\n');
  const book = { id: 'toc', title: 'Book', content, progress: 0, createdAt: 0 };
  const provider = { translateSentences: vi.fn(), synthesizeSpeech: vi.fn() };
  render(<AudiobookPanel book={book} targetLanguage="ru" isDarkMode={false} onClose={vi.fn()}
    storeOverride={new MemoryAudiobookStore()} providerOverride={provider} />);
  const button = screen.getByRole('button', { name: /Skip contents/ });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  expect(screen.getByLabelText('Start page')).toHaveProperty('value', '1');
  fireEvent.click(button);
  expect(screen.getByLabelText('Start page')).toHaveProperty('value', '3');
  expect(screen.getByLabelText('End page')).toHaveProperty('value', '22');
  expect(provider.translateSentences).not.toHaveBeenCalled();
  expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
});

it('previews the sentence or the exact word and prepares only the chosen excerpt', async () => {
  const content = 'Contents ... 1\n\nPreface. A ferry arrived. We boarded.\n\n';
  const book = { id: 'ferry', title: 'Book', content, progress: 0, createdAt: 0 };
  const startOffset = content.indexOf('ferry');
  const store = new MemoryAudiobookStore();
  const provider: AudiobookProvider = {
    translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) => sentences.map(s => ({ id: s.id, translation: 'Перевод' }))),
    synthesizeSpeech: vi.fn(async () => makeWav()),
  };
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() }));
  const props = { book, targetLanguage: 'ru' as const, isDarkMode: false, onClose: vi.fn(),
    storeOverride: store, providerOverride: provider, encodePartOverride: fakeEncode,
    envFlagsOverride: { apiKeyPresent: true, freeTierConfirmed: true } };
  const view = render(<AudiobookPanel {...props}
    initialSelection={{ text: 'ferry', startOffset, endOffset: startOffset + 5, fromHere: true }} />);
  expect(screen.getByText('“A ferry arrived. We boarded.”')).toBeTruthy();
  const checkbox = screen.getByRole('checkbox');
  await waitFor(() => expect(checkbox).toHaveProperty('disabled', false));
  fireEvent.click(checkbox);
  expect(screen.getByText('“ferry arrived. We boarded.”')).toBeTruthy();
  expect(provider.translateSentences).not.toHaveBeenCalled();
  const prepare = screen.getByRole('button', { name: 'Prepare first part' });
  await waitFor(() => expect(prepare).toHaveProperty('disabled', false));
  fireEvent.click(prepare);
  await screen.findByRole('button', { name: 'Download part' });
  expect(vi.mocked(provider.translateSentences).mock.calls[0][0].sentences.map(s => s.text))
    .toEqual(['ferry arrived.', 'We boarded.']);
  view.unmount();
  render(<AudiobookPanel {...props} />);
  await screen.findByRole('button', { name: 'Download part' });
  expect(screen.getByText('“ferry arrived. We boarded.”')).toBeTruthy();
  expect(provider.synthesizeSpeech).toHaveBeenCalledTimes(1);
});

it('offers local-only audiobook generation with no cloud key and no automatic network requests', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const book = { id: 'local', title: 'Book', content: 'One day.', progress: 0, createdAt: 0 };
  render(<AudiobookPanel book={book} targetLanguage="ru" isDarkMode={false} onClose={vi.fn()}
    storeOverride={new MemoryAudiobookStore()} envFlagsOverride={{ apiKeyPresent: false, freeTierConfirmed: false }} />);
  const engine = screen.getByLabelText('Speech engine');
  await waitFor(() => expect(engine).toHaveProperty('disabled', false));
  fireEvent.change(engine, { target: { value: 'piper' } });
  const button = screen.getByRole('button', { name: 'Prepare first part' });
  expect(button).toHaveProperty('disabled', true);
  expect(screen.getByText(/Hybrid mode sends text/)).toBeTruthy();
  const mode = screen.getByLabelText('Audiobook mode');
  await waitFor(() => expect(mode).toHaveProperty('disabled', false));
  fireEvent.change(mode, { target: { value: 'original' } });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  expect(screen.getByText(/No text is sent to Gemini/)).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it('restores a finished Piper book without another local or cloud request', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(['en_US-lessac-medium']))
    .mockResolvedValueOnce(new Response(makeWav().bytes));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:local'), revokeObjectURL: vi.fn() }));
  const book = { id: 'local-finished', title: 'Book', content: 'One day.\n\n', progress: 0, createdAt: 0 };
  const props = { book, targetLanguage: 'ru' as const, isDarkMode: false, onClose: vi.fn(),
    storeOverride: new MemoryAudiobookStore(), encodePartOverride: fakeEncode,
    envFlagsOverride: { apiKeyPresent: false, freeTierConfirmed: false } };
  const view = render(<AudiobookPanel {...props} />);
  const engine = screen.getByLabelText('Speech engine');
  await waitFor(() => expect(engine).toHaveProperty('disabled', false));
  fireEvent.change(engine, { target: { value: 'piper' } });
  const mode = screen.getByLabelText('Audiobook mode');
  await waitFor(() => expect(mode).toHaveProperty('disabled', false));
  fireEvent.change(mode, { target: { value: 'original' } });
  const button = screen.getByRole('button', { name: 'Prepare first part' });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
  await screen.findByRole('button', { name: 'Download part' });
  view.unmount();
  render(<AudiobookPanel {...props} />);
  await screen.findByRole('button', { name: 'Download part' });
  expect(screen.getByLabelText('Speech engine')).toHaveProperty('value', 'piper');
  expect(screen.getByLabelText('Audiobook mode')).toHaveProperty('value', 'original');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('unlocks both translation modes with Ollama and Piper, and rechecks the Gemini gate when switching back', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const book = { id: 'translated', title: 'Book', content: 'The boat arrived.', progress: 0, createdAt: 0 };
  render(<AudiobookPanel book={book} targetLanguage="ru" isDarkMode={false} onClose={vi.fn()}
    storeOverride={new MemoryAudiobookStore()} envFlagsOverride={{ apiKeyPresent: false, freeTierConfirmed: false }} />);
  const select = async (label: string, value: string) => {
    const field = screen.getByLabelText(label);
    await waitFor(() => expect(field).toHaveProperty('disabled', false));
    fireEvent.change(field, { target: { value } });
  };
  const button = screen.getByRole('button', { name: 'Prepare first part' });
  await select('Speech engine', 'piper');
  expect(button).toHaveProperty('disabled', true);
  await select('Translation engine', 'gpt-oss:20b');
  await select('Translation style', 'literary');
  expect(screen.getByText(/Ollama translates/)).toBeTruthy();
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  await select('Audiobook mode', 'translation');
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  await select('Translation engine', 'gemini');
  expect(screen.queryByLabelText('Translation style')).toBeNull();
  expect(button).toHaveProperty('disabled', true);
  expect(fetch).not.toHaveBeenCalled();
});
