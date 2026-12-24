import { describe, expect, it, vi } from 'vitest';
import { buildBookPageIndex, hashText, selectPageRange } from './textRanges';
import { planAudiobookParts } from './chunker';
import { encodePcmToWavBuffer } from './audioNormalize';
import { MemoryAudiobookStore, StorageQuotaError } from './db';
import {
  AudiobookApiError,
  AudiobookProvider,
  classifyGeminiError,
  getNextPacificMidnightEpochMs,
  validateTranslationResponse,
} from './geminiClient';
import { AudiobookQueueRunner, getContiguousReadyPartNumbers, normalizeRestoredJobState } from './queue';
import type { AudiobookConfig } from './types';

const makeWav = (durationMs = 200, sampleRate = 24000) => {
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) pcm[i] = Math.round(Math.sin(i * 0.08) * 10000);
  return { bytes: encodePcmToWavBuffer(pcm, sampleRate), mimeType: 'audio/wav' };
};

const makeRawPcm = (durationMs = 200, sampleRate = 24000) => {
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) pcm[i] = Math.round(Math.cos(i * 0.08) * 10000);
  return { bytes: pcm.buffer as ArrayBuffer, mimeType: `audio/L16;codec=pcm;rate=${sampleRate}` };
};

const fakeEncode = async (samples: Int16Array, sampleRate: number) => ({
  blob: new Blob([new Uint8Array(Math.max(16, Math.floor(samples.length / 4)))], { type: 'audio/mpeg' }),
  durationSec: samples.length / sampleRate,
});

const buildSampleBook = (partTargetCount = 3) => {
  const sentence = 'The harbor was calm as the morning ferry arrived beside the old stone pier.';
  const sentencesPerPart = 4;
  const pageText = Array(sentencesPerPart).fill(sentence).join(' ');
  const content = Array.from({ length: partTargetCount }, () => `${pageText}\n\n`).join('');
  const pageIndex = buildBookPageIndex({ content });
  const range = selectPageRange(pageIndex, 1, partTargetCount)!;
  const parts = planAudiobookParts(content, range, pageIndex, {
    minWords: 40,
    maxWords: 70,
    mode: 'bilingual',
  });
  return { content, contentHash: hashText(content), range, parts };
};

const defaultConfig: AudiobookConfig = {
  mode: 'bilingual',
  targetLanguage: 'ru',
  voice: 'Puck',
  ttsStrategy: 'batched',
  pauseMs: 1000,
};

describe('audiobook validation and error classification', () => {
  it('rejects empty, truncated, missing-ID, duplicate-ID, and placeholder translations', () => {
    const sentences = [
      { id: 1, text: 'Hello.', startOffset: 0, endOffset: 6, wordCount: 1 },
      { id: 2, text: 'World.', startOffset: 7, endOffset: 13, wordCount: 1 },
    ];
    expect(() => validateTranslationResponse('', sentences)).toThrow(/empty/);
    expect(() => validateTranslationResponse('{"items":[{"id":1,"translation":"Привет."}]}', sentences)).toThrow(/missed 1/);
    expect(() => validateTranslationResponse('{"items":[{"id":1,"translation":"Could not translate."},{"id":2,"translation":"Мир."}]}', sentences)).toThrow(/empty or incomplete/);
    expect(() => validateTranslationResponse('{"items":[{"id":1,"translation":"А"},{"id":1,"translation":"Б"}]}', sentences)).toThrow(/duplicate/);
    expect(() => validateTranslationResponse('{"items":[{"id":1,"translation":"А"},{"id":2,"translation":"Б"}]}', sentences, 'MAX_TOKENS')).toThrow(/stopped early/);

    const ok = validateTranslationResponse(
      '{"items":[{"id":2,"translation":"Мир."},{"id":1,"translation":"Привет."}]}',
      sentences,
    );
    expect(ok).toEqual([
      { id: 1, translation: 'Привет.' },
      { id: 2, translation: 'Мир.' },
    ]);
  });

  it('classifies daily, minute, and unknown 429 errors without leaking raw payloads', () => {
    const now = Date.UTC(2026, 11, 21, 18, 0, 0);
    const daily = classifyGeminiError({ status: 429, message: 'Quota exceeded per day secret-token' }, now);
    expect(daily.kind).toBe('rate_limit_daily');
    expect(daily.retryAt).toBe(getNextPacificMidnightEpochMs(now));
    expect(daily.message).not.toContain('secret-token');

    const minute = classifyGeminiError({ status: 429, message: 'Rate limit exceeded per minute. Please retry in 23s' }, now);
    expect(minute.kind).toBe('rate_limit_minute');
    expect(minute.retryAfterSeconds).toBe(23);
    expect(minute.retryAt).toBe(now + 23_000);

    const unknown = classifyGeminiError({ status: 429, message: 'RESOURCE_EXHAUSTED' }, now);
    expect(unknown.kind).toBe('rate_limit_unknown');
    expect(unknown.retryAt).toBeUndefined();
  });
});

describe('AudiobookQueueRunner', () => {
  it('blocks all API calls when Free Tier is unconfirmed or key is missing', async () => {
    const sample = buildSampleBook(2);
    const store = new MemoryAudiobookStore();
    const translateSentences = vi.fn();
    const synthesizeSpeech = vi.fn();
    const provider: AudiobookProvider = { translateSentences, synthesizeSpeech };

    const runnerNoConfirm = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: false }),
    });
    const res1 = await runnerNoConfirm.run({
      bookId: 'b1', ...sample, config: defaultConfig,
    });
    expect(res1.status).toBe('error');
    expect(res1.lastError?.kind).toBe('free_tier_unconfirmed');
    expect(translateSentences).not.toHaveBeenCalled();
    expect(synthesizeSpeech).not.toHaveBeenCalled();

    const runnerNoKey = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: false, freeTierConfirmed: true }),
    });
    const res2 = await runnerNoKey.run({
      bookId: 'b1', ...sample, config: defaultConfig,
    });
    expect(res2.lastError?.kind).toBe('missing_key');
    expect(translateSentences).not.toHaveBeenCalled();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('saves part 3 translation before 429 on TTS, keeps parts 1-2, and retries only TTS on resume', async () => {
    const sample = buildSampleBook(3);
    expect(sample.parts.length).toBeGreaterThanOrEqual(3);
    const store = new MemoryAudiobookStore();
    let ttsAttempts = 0;

    const translateSentences = vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
      sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
    );
    const synthesizeSpeech = vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => {
      ttsAttempts += 1;
      if (ttsAttempts === 3) {
        throw new AudiobookApiError({
          kind: 'rate_limit_daily',
          message: 'Daily quota reached (429).',
          retryAt: Date.now() + 3600_000,
        });
      }
      // Mix WAV and raw PCM responses across parts!
      return ttsAttempts % 2 === 1 ? makeWav(300) : makeRawPcm(300);
    });

    const provider: AudiobookProvider = { translateSentences, synthesizeSpeech };
    const runner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });

    const firstRun = await runner.run({ bookId: 'book-1', ...sample, config: defaultConfig });
    expect(firstRun.status).toBe('rate_limited');
    expect(firstRun.partNumbersReady).toEqual([1, 2]);
    expect(getContiguousReadyPartNumbers(firstRun.partNumbersReady, sample.parts.length)).toEqual([1, 2]);
    expect(translateSentences).toHaveBeenCalledTimes(3);
    expect(synthesizeSpeech).toHaveBeenCalledTimes(3);

    // Simulate reload: persisted running state must normalize to paused.
    expect(normalizeRestoredJobState({ ...firstRun, status: 'running' }).status).toBe('paused');

    // Resume in a fresh runner instance using the same store.
    translateSentences.mockClear();
    synthesizeSpeech.mockClear();
    const resumedRunner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });
    const secondRun = await resumedRunner.run({ bookId: 'book-1', ...sample, config: defaultConfig });
    expect(secondRun.status).toBe('completed');
    // Part 3 translation was cached -> only remaining unstarted parts (after part 3) are translated.
    expect(translateSentences).toHaveBeenCalledTimes(sample.parts.length - 3);
    expect(synthesizeSpeech).toHaveBeenCalledTimes(sample.parts.length - 2);
  });

  it('reuses cached translations when changing voice', async () => {
    const sample = buildSampleBook(1);
    const store = new MemoryAudiobookStore();
    const translateSentences = vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
      sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
    );
    const synthesizeSpeech = vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200));
    const provider: AudiobookProvider = { translateSentences, synthesizeSpeech };
    const runner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });

    await runner.run({ bookId: 'b1', ...sample, config: { ...defaultConfig, voice: 'Puck' } });
    expect(translateSentences).toHaveBeenCalledTimes(1);
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1);

    translateSentences.mockClear();
    synthesizeSpeech.mockClear();
    await runner.run({ bookId: 'b1', ...sample, config: { ...defaultConfig, voice: 'Kore' } });
    expect(translateSentences).toHaveBeenCalledTimes(0);
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
  });

  it('makes zero translation calls in original mode and prevents duplicate runs / other tab overlap', async () => {
    const sample = buildSampleBook(1);
    const store = new MemoryAudiobookStore();
    const translateSentences = vi.fn();
    let releaseTts!: () => void;
    const synthesizeSpeech = vi.fn(() => new Promise<{ bytes: ArrayBuffer; mimeType: string }>(resolve => {
      releaseTts = () => resolve(makeWav(200));
    }));

    const provider: AudiobookProvider = { translateSentences, synthesizeSpeech };
    const runner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });

    const p1 = runner.run({ bookId: 'b1', ...sample, config: { ...defaultConfig, mode: 'original' } });
    // Trigger duplicate run while first is in-flight
    const p2 = runner.run({ bookId: 'b1', ...sample, config: { ...defaultConfig, mode: 'original' } });
    await vi.waitFor(() => expect(synthesizeSpeech).toHaveBeenCalledTimes(1));
    releaseTts();
    const [r1] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('completed');
    expect(translateSentences).not.toHaveBeenCalled();
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1);

    // Other tab holding lock blocks execution
    const blockedRunner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
      acquireLock: async () => null,
    });
    const sample2 = buildSampleBook(2);
    const blocked = await blockedRunner.run({ bookId: 'b2', ...sample2, config: defaultConfig });
    expect(blocked.lastError?.kind).toBe('busy_other_tab');
  });

  it('handles storage quota full gracefully without losing saved parts', async () => {
    const sample = buildSampleBook(2);
    const store = new MemoryAudiobookStore();
    let audioPuts = 0;
    const origPutAudio = store.putAudio.bind(store);
    store.putAudio = async record => {
      audioPuts += 1;
      if (audioPuts === 2) throw new StorageQuotaError();
      return origPutAudio(record);
    };

    const provider: AudiobookProvider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
      ),
      synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200)),
    };
    const runner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });

    const result = await runner.run({ bookId: 'b1', ...sample, config: defaultConfig });
    expect(result.status).toBe('error');
    expect(result.lastError?.kind).toBe('storage_full');
    expect(result.partNumbersReady).toEqual([1]);
  });

  it('handles pause cleanly and stops before next part', async () => {
    const sample = buildSampleBook(3);
    const store = new MemoryAudiobookStore();
    let runnerRef!: AudiobookQueueRunner;
    const provider: AudiobookProvider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` })),
      ),
      synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => {
        runnerRef.pause();
        return makeWav(200);
      }),
    };
    runnerRef = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });
    const res = await runnerRef.run({ bookId: 'b1', ...sample, config: defaultConfig });
    expect(res.status).toBe('paused');
    expect(provider.synthesizeSpeech).toHaveBeenCalledTimes(1);
  });

  it('supports per-segment bilingual mode and resumes mid-part on 429', async () => {
    const content = 'First sentence. Second sentence.\n\n';
    const pageIndex = buildBookPageIndex({ content });
    const range = selectPageRange(pageIndex, 1, 1)!;
    const parts = planAudiobookParts(content, range, pageIndex, { mode: 'bilingual' });
    const store = new MemoryAudiobookStore();
    let ttsCount = 0;

    const provider: AudiobookProvider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: `Предложение ${s.id}.` })),
      ),
      synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => {
        ttsCount += 1;
        if (ttsCount === 3) {
          throw new AudiobookApiError({ kind: 'rate_limit_minute', message: '429 minute', retryAfterSeconds: 10 });
        }
        return makeWav(200);
      }),
    };

    const config: AudiobookConfig = { ...defaultConfig, ttsStrategy: 'per-segment' };
    const runner = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });

    const r1 = await runner.run({ bookId: 'b1', contentHash: hashText(content), range, parts, config });
    expect(r1.status).toBe('rate_limited');
    expect(r1.partNumbersReady).toEqual([]);
    expect(ttsCount).toBe(3);

    // Resume retries only the remaining 2 segments (not the first 2 already saved!)
    const r2 = await runner.run({ bookId: 'b1', contentHash: hashText(content), range, parts, config });
    expect(r2.status).toBe('completed');
    expect(r2.partNumbersReady).toEqual([1]);
    expect(provider.translateSentences).toHaveBeenCalledTimes(1);
    expect(ttsCount).toBe(5); // 2 saved + 1 failed + 2 remaining
  });

  it('honors immediate pause() called right after run() before lock resolves (0 API calls)', async () => {
    const sample = buildSampleBook(2);
    const store = new MemoryAudiobookStore();
    const translateSentences = vi.fn<AudiobookProvider['translateSentences']>();
    const synthesizeSpeech = vi.fn<AudiobookProvider['synthesizeSpeech']>();
    let releaseLockAcquire!: () => void;
    const runner = new AudiobookQueueRunner({
      store,
      provider: { translateSentences, synthesizeSpeech },
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
      acquireLock: () => new Promise(resolve => {
        releaseLockAcquire = () => resolve({ isStillOwned: () => true, release: () => undefined });
      }),
    });

    const promise = runner.run({ bookId: 'b1', ...sample, config: defaultConfig });
    runner.pause();
    releaseLockAcquire();
    const result = await promise;
    expect(result.status).toBe('paused');
    expect(translateSentences).not.toHaveBeenCalled();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('does not advance completed page progress until the entire range finishes', async () => {
    const content = Array.from({ length: 25 }, () => `${'A long day passed. '.repeat(25)}\n\n`).join('');
    const pageIndex = buildBookPageIndex({ content });
    const range = selectPageRange(pageIndex, 1, 20)!;
    const parts = planAudiobookParts(content, range, pageIndex, { mode: 'original' });
    expect(parts.length).toBeGreaterThan(2);

    const store = new MemoryAudiobookStore();
    const runner = new AudiobookQueueRunner({
      store,
      provider: {
        translateSentences: vi.fn<AudiobookProvider['translateSentences']>(),
        synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200)),
      },
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });

    // Prepare only the first part of 1-20.
    const r = await runner.run({
      bookId: 'b25',
      contentHash: hashText(content),
      range,
      parts,
      config: { ...defaultConfig, mode: 'original' },
      maxPartsToPrepare: 1,
    });
    expect(r.partNumbersReady).toEqual([1]);
    // BookAudioProgressRecord must NOT advance past page 1 or skip unread text inside page 1-20.
    expect(await store.getBookProgress('b25')).toBeUndefined();
  });

  it('stops cleanly when tab lock ownership is lost or encoder fails', async () => {
    const sample = buildSampleBook(2);
    const store = new MemoryAudiobookStore();
    let stillOwned = true;
    const runnerLost = new AudiobookQueueRunner({
      store,
      provider: {
        translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) => {
          stillOwned = false; // simulate lock takeover by another tab
          return sentences.map(s => ({ id: s.id, translation: `Перевод ${s.id}.` }));
        }),
        synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200)),
      },
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
      acquireLock: async () => ({ isStillOwned: () => stillOwned, release: () => undefined }),
    });
    const lostRes = await runnerLost.run({ bookId: 'b1', ...sample, config: defaultConfig });
    expect(lostRes.status).toBe('paused');
    expect(lostRes.lastError?.kind).toBe('busy_other_tab');

    const runnerEncErr = new AudiobookQueueRunner({
      store: new MemoryAudiobookStore(),
      provider: {
        translateSentences: vi.fn<AudiobookProvider['translateSentences']>(),
        synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200)),
      },
      encodePart: async () => { throw new Error('Worker crashed'); },
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });
    const encRes = await runnerEncErr.run({
      bookId: 'b2',
      ...sample,
      config: { ...defaultConfig, mode: 'original' },
    });
    expect(encRes.status).toBe('error');
    expect(encRes.lastError?.kind).toBe('encoding_error');
  });

  it('aborts with zero provider calls when initial putJob fails', async () => {
    const sample = buildSampleBook(1);
    const store = new MemoryAudiobookStore();
    store.putJob = async () => { throw new Error('IndexedDB write failed'); };
    const translateSentences = vi.fn<AudiobookProvider['translateSentences']>();
    const synthesizeSpeech = vi.fn<AudiobookProvider['synthesizeSpeech']>();
    const runner = new AudiobookQueueRunner({
      store,
      provider: { translateSentences, synthesizeSpeech },
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });
    const res = await runner.run({ bookId: 'b-fail', ...sample, config: defaultConfig });
    expect(res.status).toBe('error');
    expect(res.lastError?.kind).toBe('storage_unavailable');
    expect(translateSentences).not.toHaveBeenCalled();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('aborts before issuing a second TTS call when putJob fails mid-run', async () => {
    const sample = buildSampleBook(2);
    expect(sample.parts.length).toBeGreaterThanOrEqual(2);
    const store = new MemoryAudiobookStore();
    const origPutJob = store.putJob.bind(store);
    let writes = 0;
    store.putJob = async job => {
      writes += 1;
      if (writes >= 2) throw new Error('IndexedDB write failed mid-run');
      return origPutJob(job);
    };
    const synthesizeSpeech = vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => makeWav(200));
    const runner = new AudiobookQueueRunner({
      store,
      provider: {
        translateSentences: vi.fn<AudiobookProvider['translateSentences']>(),
        synthesizeSpeech,
      },
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });
    const res = await runner.run({
      bookId: 'b-mid-fail',
      ...sample,
      config: { ...defaultConfig, mode: 'original' },
    });
    expect(res.status).toBe('error');
    expect(res.lastError?.kind).toBe('storage_unavailable');
    expect(synthesizeSpeech).toHaveBeenCalledTimes(0);
  });

  it('resolves cleanly without rejection when putJob fails while handling 429', async () => {
    const sample = buildSampleBook(1);
    const store = new MemoryAudiobookStore();
    const origPutJob = store.putJob.bind(store);
    let failWrites = false;
    store.putJob = async job => {
      if (failWrites) throw new Error('IndexedDB write failed during 429');
      return origPutJob(job);
    };
    const runner = new AudiobookQueueRunner({
      store,
      provider: {
        translateSentences: vi.fn<AudiobookProvider['translateSentences']>(),
        synthesizeSpeech: vi.fn<AudiobookProvider['synthesizeSpeech']>(async () => {
          failWrites = true;
          throw new AudiobookApiError({ kind: 'rate_limit_minute', message: '429 minute' });
        }),
      },
      encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: true, freeTierConfirmed: true }),
    });
    const res = await runner.run({
      bookId: 'b-429-putfail',
      ...sample,
      config: { ...defaultConfig, mode: 'original' },
    });
    expect(res.status).toBe('error');
    expect(res.lastError?.kind).toBe('storage_unavailable');
  });
});

describe('Piper audiobook speech', () => {
  const piper = { original: 'en_US-lessac-medium', translation: 'ru_RU-irina-medium' };

  function setup(allowCloud = true) {
    const store = new MemoryAudiobookStore();
    const provider = {
      translateSentences: vi.fn<AudiobookProvider['translateSentences']>(async ({ sentences }) =>
        sentences.map(s => ({ id: s.id, translation: 'Перевод ' + s.id }))),
      synthesizeSpeech: vi.fn(async () => makeWav()),
    };
    const calls: { text: string; voice: string }[] = [];
    const local = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      if (url === 'http://127.0.0.1:8765/voices') return Response.json([...Object.values(piper), 'en_US-amy-medium']);
      expect(url).toBe('http://127.0.0.1:8765/synthesize');
      calls.push(JSON.parse(String(init.body)));
      return new Response(makeWav(50, 22050).bytes);
    });
    vi.stubGlobal('fetch', local);
    const runner = new AudiobookQueueRunner({
      provider, store, encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: allowCloud, freeTierConfirmed: allowCloud }),
    });
    const sample = buildSampleBook(1);
    const run = (options: Partial<AudiobookConfig> = {}) => runner.run({
      bookId: 'piper-test', ...sample, config: { ...defaultConfig, piper, ...options },
    });
    return { run, provider, local, calls, sample };
  }

  it('handles local originals without a key and keeps both translation modes gated', async () => {
    const { run, provider, calls, local } = setup(false);
    expect((await run()).lastError?.kind).toBe('missing_key');
    expect((await run({ mode: 'translation' })).lastError?.kind).toBe('missing_key');
    expect(local).not.toHaveBeenCalled();
    expect((await run({ mode: 'original' })).status).toBe('completed');
    expect(calls.map(c => c.voice)).toEqual([piper.original]);
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
    expect(provider.translateSentences).not.toHaveBeenCalled();
  });

  it('keeps Piper voices separate from Gemini audio, reuses translations and resumes cached audio offline', async () => {
    const { run, provider, calls, local, sample } = setup();
    const hybrid = await run();
    expect(hybrid.status).toBe('completed');
    expect(hybrid.piper).toEqual(piper);
    expect(calls).toEqual(sample.parts[0].sentences.flatMap(s => [
      { text: s.text, voice: piper.original },
      { text: 'Перевод ' + s.id, voice: piper.translation },
    ]));
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
    local.mockClear();
    expect((await run()).status).toBe('completed');
    expect(local).not.toHaveBeenCalled();
    expect((await run({ piper: { ...piper, original: 'en_US-amy-medium' } })).id).not.toBe(hybrid.id);
    expect(calls.some(c => c.voice === 'en_US-amy-medium')).toBe(true);
    expect((await run({ piper: undefined })).id).not.toBe(hybrid.id);
    expect(provider.synthesizeSpeech).toHaveBeenCalledOnce();
    expect(provider.translateSentences).toHaveBeenCalledOnce();
  });

  it('checks availability and language before translation without switching to cloud speech', async () => {
    const { run, provider, local } = setup();
    local.mockRejectedValueOnce(new Error('offline'));
    expect((await run()).lastError?.message).toContain('Piper unavailable');
    expect((await run({ targetLanguage: 'de' })).lastError?.kind).toBe('model_error');
    expect(provider.translateSentences).not.toHaveBeenCalled();
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('resumes interrupted speech at the first missing segment', async () => {
    const { run, provider, local, calls, sample } = setup();
    const normal = local.getMockImplementation()!;
    local.mockImplementationOnce(normal).mockImplementationOnce(normal).mockRejectedValueOnce(new Error('lost server'));
    expect((await run()).lastError?.kind).toBe('network');
    expect(calls).toHaveLength(1);
    expect((await run()).status).toBe('completed');
    expect(calls).toHaveLength(sample.parts[0].sentences.length * 2);
    expect(provider.translateSentences).toHaveBeenCalledOnce();
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
  });
});

describe('local translation with Piper', () => {
  const localTranslation = { model: 'qwen3:8b', style: 'natural' } as const;
  const piper = { original: 'en_US-lessac-medium', translation: 'ru_RU-irina-medium' };

  function setup() {
    const content = 'The boat arrived. '.repeat(10);
    const pageIndex = buildBookPageIndex({ content });
    const range = { source: 'text-slice', startOffset: 0, endOffset: content.length, precision: 'none' } as const;
    const parts = planAudiobookParts(content, range, pageIndex);
    const provider = { translateSentences: vi.fn(), synthesizeSpeech: vi.fn() };
    const batches: number[][] = [];
    const voices: string[] = [];
    const local = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/voices')) return Response.json(Object.values(piper));
      const data = JSON.parse(String(init.body));
      if (url.endsWith('/translate')) {
        expect(data.language).toBe('ru');
        const ids = data.sentences.map((s: { id: number }) => s.id);
        batches.push(ids);
        return Response.json({ items: ids.map((id: number) => ({ id, translation: 'Лодка прибыла.' })) });
      }
      voices.push(data.voice);
      return new Response(makeWav(20).bytes);
    });
    vi.stubGlobal('fetch', local);
    const runner = new AudiobookQueueRunner({
      provider, store: new MemoryAudiobookStore(), encodePart: fakeEncode,
      getEnvFlags: () => ({ apiKeyPresent: false, freeTierConfirmed: false }),
    });
    const run = (options: Partial<AudiobookConfig> = {}) => runner.run({
      bookId: 'offline', contentHash: hashText(content), range, parts,
      config: { ...defaultConfig, piper, localTranslation, ...options },
    });
    return { run, provider, batches, voices, local };
  }

  it('uses only local translation and speech and separates styles, models and cloud cache keys', async () => {
    const { run, provider, batches, voices } = setup();
    const bilingual = await run();
    expect(bilingual.status).toBe('completed');
    expect(batches).toEqual([[1, 2, 3, 4, 5, 6, 7, 8], [9, 10]]);
    expect(voices).toEqual(Array(10).fill([piper.original, piper.translation]).flat());
    expect((await run({ mode: 'translation' })).status).toBe('completed');
    expect(voices.at(-1)).toBe(piper.translation);
    expect(batches).toHaveLength(2);
    for (const settings of [{ style: 'literary' }, { model: 'qwen3:14b' }] as const) {
      const other = await run({ localTranslation: { ...localTranslation, ...settings } });
      expect(other.id).not.toBe(bilingual.id);
      expect(other.status).toBe('completed');
    }
    expect(batches).toHaveLength(6);
    expect((await run({ piper: undefined })).lastError?.kind).toBe('missing_key');
    expect((await run({ localTranslation: undefined })).lastError?.kind).toBe('missing_key');
    expect(provider.translateSentences).not.toHaveBeenCalled();
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('resumes at the first missing batch after invalid output and never falls back to Gemini', async () => {
    const { run, provider, batches, voices, local } = setup();
    const normal = local.getMockImplementation()!;
    local.mockImplementationOnce(normal).mockImplementationOnce(normal)
      .mockResolvedValueOnce(Response.json({ items: [{ id: 9, translation: 'Лодка.' }] }));
    expect((await run()).lastError?.kind).toBe('invalid_response');
    expect(voices).toHaveLength(0);
    expect((await run()).status).toBe('completed');
    expect(batches).toEqual([[1, 2, 3, 4, 5, 6, 7, 8], [9, 10]]);
    expect(provider.translateSentences).not.toHaveBeenCalled();
    expect(provider.synthesizeSpeech).not.toHaveBeenCalled();
  });
});
