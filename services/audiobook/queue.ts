import { activeVoices, checkPiper, LOCAL_BATCH_SIZE, needsGemini, speakWithPiper, translateLocally } from './piper';
import { languageName } from '../languages';
import {
  AUDIOBOOK_DEFAULT_PAUSE_MS,
  AUDIOBOOK_MP3_KBPS,
  AUDIOBOOK_PIPELINE_VERSION,
  AUDIOBOOK_TARGET_SAMPLE_RATE,
  AUDIOBOOK_TRANSLATION_MODEL,
  AUDIOBOOK_TTS_MODEL,
  BuildEnvFlags,
  getBuildEnvFlags,
} from './config';
import { buildBilingualTtsScript, buildTranslationOnlyText } from './chunker';
import {
  concatInt16Arrays,
  createSilencePcm,
  normalizeAudioToPcm,
} from './audioNormalize';
import {
  AudiobookStore,
  getDefaultAudiobookStore,
  isQuotaError,
  StorageQuotaError,
} from './db';
import {
  AudiobookApiError,
  AudiobookProvider,
} from './geminiClient';
import { buildAudioCacheKey, buildJobId, buildTranslationCacheKey } from './keys';
import { acquireGenerationLock, AcquiredLock } from './tabLock';
import type {
  AudiobookConfig,
  AudiobookJobError,
  AudiobookJobState,
  AudiobookPartPlan,
  PartAudioRecord,
  PartAudioSegment,
  PartTranslationRecord,
  TextRangeSelection,
  TranslatedSentence,
} from './types';

export type EncodePartFn = (
  samples: Int16Array,
  sampleRate: number,
  kbps: number,
) => Promise<{ blob: Blob; durationSec: number }>;

export interface QueueRunnerDeps {
  store?: AudiobookStore;
  provider: AudiobookProvider;
  encodePart: EncodePartFn;
  getEnvFlags?: () => BuildEnvFlags;
  acquireLock?: () => Promise<AcquiredLock | null>;
  onStateChange?: (state: AudiobookJobState) => void;
}

export interface StartJobInput {
  bookId: string;
  contentHash: string;
  range: TextRangeSelection;
  parts: AudiobookPartPlan[];
  config: AudiobookConfig;
  existingJob?: AudiobookJobState;
  /** Maximum number of *newly* missing parts to prepare in this run (e.g. 1 for first part / next). */
  maxPartsToPrepare?: number;
}

/**
 * Returns the contiguous 1-indexed part numbers ready starting from part 1
 * (stops at the first missing part).
 */
export const getContiguousReadyPartNumbers = (readyNumbers: number[], totalParts: number): number[] => {
  const readySet = new Set(readyNumbers);
  const contiguous: number[] = [];
  for (let p = 1; p <= totalParts; p++) {
    if (!readySet.has(p)) break;
    contiguous.push(p);
  }
  return contiguous;
};

/**
 * Normalizes persisted job state on reload: never auto-runs after reload.
 */
export const normalizeRestoredJobState = (job: AudiobookJobState): AudiobookJobState => {
  if (job.status === 'running') {
    return {
      ...job,
      status: 'paused',
      currentPhase: undefined,
    };
  }
  return job;
};

function translationModel(config: AudiobookConfig) {
  const local = config.localTranslation;
  return local && config.mode !== 'original'
    ? `ollama-v1/${local.model}/${local.style}`
    : AUDIOBOOK_TRANSLATION_MODEL;
}

export const getTranslationKey = (
  bookId: string,
  contentHash: string,
  part: AudiobookPartPlan,
  config: AudiobookConfig,
) =>
  buildTranslationCacheKey({
    bookId,
    contentHash,
    startOffset: part.startOffset,
    endOffset: part.endOffset,
    targetLanguage: config.targetLanguage,
    translationModel: translationModel(config),
    pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
  });

// Gemini cache identifiers stay byte-for-byte compatible with existing jobs.
const speechSettings = (config: AudiobookConfig) => ({
  ttsModel: config.piper ? 'piper-1.9.2' : AUDIOBOOK_TTS_MODEL,
  voice: activeVoices(config).join('+'),
  ttsStrategy: config.piper ? 'per-segment' as const : config.ttsStrategy,
});

export const getAudioKey = (
  bookId: string,
  contentHash: string,
  part: AudiobookPartPlan,
  config: AudiobookConfig,
) =>
  buildAudioCacheKey({
    bookId,
    contentHash,
    startOffset: part.startOffset,
    endOffset: part.endOffset,
    mode: config.mode,
    targetLanguage: config.targetLanguage,
    translationModel: translationModel(config),
    ...speechSettings(config),
    pauseMs: config.pauseMs,
    pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
  });

export const getJobIdForPlan = (
  bookId: string,
  contentHash: string,
  range: TextRangeSelection,
  config: AudiobookConfig,
): string =>
  buildJobId({
    bookId,
    contentHash,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
    mode: config.mode,
    targetLanguage: config.targetLanguage,
    translationModel: translationModel(config),
    ...speechSettings(config),
    pauseMs: config.pauseMs,
    pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
  });

export const scanReadyParts = async (
  store: AudiobookStore,
  bookId: string,
  contentHash: string,
  parts: AudiobookPartPlan[],
  config: AudiobookConfig,
): Promise<{ ready: Map<number, PartAudioRecord>; partialSegmentsCount: number }> => {
  const ready = new Map<number, PartAudioRecord>();
  let partialSegmentsCount = 0;
  for (const part of parts) {
    const record = await store.getAudio(getAudioKey(bookId, contentHash, part, config));
    if (!record) continue;
    if (record.complete && record.mp3Blob.size > 0) {
      ready.set(part.partNumber, record);
    } else if (record.segments && record.segments.length > 0) {
      partialSegmentsCount += record.segments.length;
    }
  }
  return { ready, partialSegmentsCount };
};

/**
 * Assembles per-segment bilingual audio as:
 * EN1 -> pause -> RU1 -> pause -> EN2 -> pause -> RU2
 * (No trailing silence is appended after the last segment so that exporting or
 * chaining multiple parts inserts exactly one inter-part pause at boundaries.)
 */
export const assemblePerSegmentPcm = (
  part: AudiobookPartPlan,
  segments: PartAudioSegment[],
  pauseMs: number = AUDIOBOOK_DEFAULT_PAUSE_MS,
  sampleRate: number = AUDIOBOOK_TARGET_SAMPLE_RATE,
): Int16Array => {
  const silence = createSilencePcm(pauseMs, sampleRate);
  const byKey = new Map<string, PartAudioSegment>();
  for (const seg of segments) {
    byKey.set(`${seg.sentenceId}:${seg.kind}`, seg);
  }
  const chunks: Int16Array[] = [];
  for (let i = 0; i < part.sentences.length; i++) {
    const s = part.sentences[i];
    const orig = byKey.get(`${s.id}:original`);
    const trans = byKey.get(`${s.id}:translation`);
    if (!orig || !trans) {
      throw new Error(`Missing bilingual audio segment for sentence ${s.id}.`);
    }
    if (i > 0) chunks.push(silence);
    chunks.push(new Int16Array(orig.pcmBytes));
    chunks.push(silence);
    chunks.push(new Int16Array(trans.pcmBytes));
  }
  return concatInt16Arrays(chunks);
};

class LocalPipelineError extends Error {
  constructor(public readonly info: AudiobookJobError) {
    super(info.message);
    this.name = 'LocalPipelineError';
  }
}

export class AudiobookQueueRunner {
  private readonly store: AudiobookStore;
  private readonly provider: AudiobookProvider;
  private readonly encodePart: EncodePartFn;
  private readonly getEnvFlags: () => BuildEnvFlags;
  private readonly acquireLock: () => Promise<AcquiredLock | null>;
  private readonly onStateChange?: (state: AudiobookJobState) => void;

  private isRunning = false;
  private pauseRequested = false;
  private activeRunId = 0;
  private abortController: AbortController | null = null;

  constructor(deps: QueueRunnerDeps) {
    this.store = deps.store ?? getDefaultAudiobookStore();
    this.provider = deps.provider;
    this.encodePart = deps.encodePart;
    this.getEnvFlags = deps.getEnvFlags ?? getBuildEnvFlags;
    this.acquireLock = deps.acquireLock ?? acquireGenerationLock;
    this.onStateChange = deps.onStateChange;
  }

  get running(): boolean {
    return this.isRunning;
  }

  pause(): void {
    this.pauseRequested = true;
    this.abortController?.abort();
  }

  private async emit(state: AudiobookJobState, runId: number, abortOnFailure: boolean = true): Promise<void> {
    if (runId !== this.activeRunId) return;
    state.updatedAt = Date.now();
    try {
      await this.store.putJob({ ...state });
    } catch (error) {
      const info: AudiobookJobError = isQuotaError(error)
        ? {
            kind: 'storage_full',
            message: 'Browser storage is full. Previously saved parts are kept; free space or delete cached audio.',
          }
        : {
            kind: 'storage_unavailable',
            message: 'Could not save audiobook state to browser storage. No further API requests were sent.',
          };
      state.lastError = info;
      state.status = 'error';
      state.currentPhase = undefined;
      if (abortOnFailure) {
        if (runId === this.activeRunId) {
          this.onStateChange?.({ ...state });
        }
        throw new LocalPipelineError(info);
      }
    }
    if (runId === this.activeRunId) {
      this.onStateChange?.({ ...state });
    }
  }

  private notifyOnly(state: AudiobookJobState, runId: number): void {
    state.updatedAt = Date.now();
    if (runId === this.activeRunId) {
      this.onStateChange?.({ ...state });
    }
  }

  /**
   * Advances `lastCompletedEndOffset` / `lastCompletedEndPage` ONLY when an
   * entire selected range completes so reopening an unfinished range resumes
   * it without skipping unread text inside the same page.
   */
  private async markRangeCompleted(
    bookId: string,
    range: TextRangeSelection,
  ): Promise<void> {
    const prev = await this.store.getBookProgress(bookId);
    const nextOffset = Math.max(prev?.lastCompletedEndOffset ?? 0, range.endOffset);
    const nextPage = range.endPage !== undefined
      ? Math.max(prev?.lastCompletedEndPage ?? 0, range.endPage)
      : prev?.lastCompletedEndPage;
    await this.store.putBookProgress({
      ...prev,
      bookId,
      lastCompletedEndOffset: nextOffset,
      lastCompletedEndPage: nextPage,
      updatedAt: Date.now(),
    });
  }

  private toJobError(error: unknown): AudiobookJobError {
    if (error instanceof StorageQuotaError || isQuotaError(error)) {
      return {
        kind: 'storage_full',
        message: 'Browser storage is full. Previously saved parts are kept; free space or delete cached audio.',
      };
    }
    if (error instanceof AudiobookApiError) {
      return error.info;
    }
    if (error instanceof LocalPipelineError) {
      return error.info;
    }
    return {
      kind: 'storage_unavailable',
      message: error instanceof Error ? error.message : 'Local processing or storage failed. Saved parts remain available.',
    };
  }

  private ensureCanIssueRequest(lock: AcquiredLock): void {
    if (this.pauseRequested) {
      throw new LocalPipelineError({ kind: 'busy_other_tab', message: 'Paused.' });
    }
    if (!lock.isStillOwned()) {
      throw new LocalPipelineError({
        kind: 'busy_other_tab',
        message: 'Generation lock was lost to another tab or expired. Saved parts remain available; click Resume to continue safely.',
      });
    }
  }

  async run(input: StartJobInput): Promise<AudiobookJobState> {
    const { bookId, contentHash, range, parts, config, maxPartsToPrepare } = input;
    const jobId = getJobIdForPlan(bookId, contentHash, range, config);

    // Synchronously reserve this runner BEFORE any await so double-clicks and
    // immediate pause() calls cannot slip past the guard.
    if (this.isRunning) {
      try {
        const existing = await this.store.getJob(jobId);
        if (existing) return existing;
      } catch {
        // ignore read error on duplicate click
      }
      return input.existingJob ?? {
        id: jobId,
        bookId,
        range,
        mode: config.mode,
        targetLanguage: config.targetLanguage,
        translationModel: translationModel(config),
        ...speechSettings(config),
        voice: config.voice,
        piper: config.piper,
        localTranslation: config.localTranslation,
        pauseMs: config.pauseMs,
        pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
        contentHash,
        totalParts: parts.length,
        completedParts: 0,
        partNumbersReady: [],
        translationCallsMade: 0,
        ttsCallsMade: 0,
        status: 'paused',
        lastError: { kind: 'busy_other_tab', message: 'A preparation job is already running.' },
        updatedAt: Date.now(),
      };
    }

    this.isRunning = true;
    this.pauseRequested = false;
    const runId = ++this.activeRunId;
    let lock: AcquiredLock | null = null;

    const state: AudiobookJobState = {
      id: jobId,
      bookId,
      range,
      mode: config.mode,
      targetLanguage: config.targetLanguage,
      translationModel: translationModel(config),
      ...speechSettings(config),
      voice: config.voice,
      piper: config.piper,
      localTranslation: config.localTranslation,
      pauseMs: config.pauseMs,
      pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
      contentHash,
      totalParts: parts.length,
      completedParts: 0,
      partNumbersReady: [],
      translationCallsMade: input.existingJob?.translationCallsMade ?? 0,
      ttsCallsMade: input.existingJob?.ttsCallsMade ?? 0,
      status: 'paused',
      updatedAt: Date.now(),
    };

    try {
      if (parts.length === 0) {
        state.status = 'error';
        state.lastError = { kind: 'empty_text', message: 'Selected range contains no readable text.' };
        this.notifyOnly(state, runId);
        return state;
      }

      // Gate: enforce Free Tier confirmation and API key presence before lock or storage write.
      const flags = this.getEnvFlags();
      if (needsGemini(config) && !flags.apiKeyPresent) {
        state.status = 'error';
        state.lastError = {
          kind: 'missing_key',
          message: 'GEMINI_API_KEY is missing in this build. Saved parts remain playable, but new generation is blocked.',
        };
        this.notifyOnly(state, runId);
        return state;
      }
      if (needsGemini(config) && !flags.freeTierConfirmed) {
        state.status = 'error';
        state.lastError = {
          kind: 'free_tier_unconfirmed',
          message: 'Free Tier is not confirmed for this build. Verify the project has no paid billing in AI Studio and build with READLATE_FREE_TIER_CONFIRMED=true.',
        };
        this.notifyOnly(state, runId);
        return state;
      }

      if (this.pauseRequested) {
        state.status = 'paused';
        this.notifyOnly(state, runId);
        return state;
      }

      // Acquire cross-tab lock BEFORE reading/writing cache so state is authoritative.
      lock = await this.acquireLock();
      if (!lock) {
        state.status = 'paused';
        state.lastError = {
          kind: 'busy_other_tab',
          message: 'Another tab is already preparing audiobook parts. Wait for it to finish or pause it.',
        };
        this.notifyOnly(state, runId);
        return state;
      }

      if (this.pauseRequested) {
        state.status = 'paused';
        await this.emit(state, runId);
        return state;
      }

      // Re-read authoritative persisted state & cache under lock.
      const storedJob = await this.store.getJob(jobId);
      const { ready: readyMap } = await scanReadyParts(this.store, bookId, contentHash, parts, config);
      state.partNumbersReady = [...readyMap.keys()].sort((a, b) => a - b);
      state.completedParts = readyMap.size;
      state.translationCallsMade = storedJob?.translationCallsMade ?? state.translationCallsMade;
      state.ttsCallsMade = storedJob?.ttsCallsMade ?? state.ttsCallsMade;

      if (readyMap.size === parts.length) {
        state.status = 'completed';
        await this.markRangeCompleted(bookId, range);
        await this.emit(state, runId);
        return state;
      }

      state.status = 'running';
      state.lastError = undefined;
      await this.emit(state, runId);

      // Check local voices before spending translation quota. Never retry on Gemini TTS.
      if (config.piper) {
        this.ensureCanIssueRequest(lock);
        this.abortController = new AbortController();
        await checkPiper(config, this.abortController.signal);
        this.abortController = null;
      }

      const activeLock = lock;
      const speak = async (text: string, kind: 'original' | 'translation') => {
        this.ensureCanIssueRequest(activeLock);
        this.abortController = new AbortController();
        const signal = this.abortController.signal;
        const result = config.piper
          ? await speakWithPiper(text, config.piper[kind], signal)
          : await this.provider.synthesizeSpeech({ text, voice: config.voice, model: AUDIOBOOK_TTS_MODEL, signal });
        this.abortController = null;
        state.ttsCallsMade += 1;
        return result;
      };

      let newlyPreparedCount = 0;

      for (const part of parts) {
        if (readyMap.has(part.partNumber)) continue;
        if (this.pauseRequested) {
          state.status = 'paused';
          state.currentPhase = undefined;
          await this.emit(state, runId);
          return state;
        }
        if (maxPartsToPrepare !== undefined && newlyPreparedCount >= maxPartsToPrepare) {
          state.status = readyMap.size === parts.length ? 'completed' : 'paused';
          state.currentPhase = undefined;
          state.currentPartNumber = undefined;
          await this.emit(state, runId);
          return state;
        }

        state.currentPartNumber = part.partNumber;
        const translationKey = config.mode === 'original'
          ? null
          : getTranslationKey(bookId, contentHash, part, config);
        const audioKey = getAudioKey(bookId, contentHash, part, config);

        // 1. Translation step (cached independently of voice/ttsStrategy).
        let translations: TranslatedSentence[] = [];
        if (translationKey) {
          const cachedTr = await this.store.getTranslation(translationKey);
          const total = part.sentences.length;
          // Local batches save a validated prefix, so Resume can continue mid-part.
          if (cachedTr && cachedTr.items.length <= total &&
              (config.localTranslation || cachedTr.items.length === total) &&
              cachedTr.items.every((item, i) => item.id === part.sentences[i].id)) {
            translations = cachedTr.items;
          }
          while (translations.length < total) {
            this.ensureCanIssueRequest(lock);
            state.currentPhase = 'translating';
            state.translationProgress = config.localTranslation ? { done: translations.length, total } : undefined;
            await this.emit(state, runId);

            this.ensureCanIssueRequest(lock);
            this.abortController = new AbortController();
            const signal = this.abortController.signal;
            const batch = config.localTranslation
              ? part.sentences.slice(translations.length, translations.length + LOCAL_BATCH_SIZE)
              : part.sentences;
            const translatedItems = config.localTranslation
              ? await translateLocally(config.localTranslation, config.targetLanguage, batch, signal)
              : await this.provider.translateSentences({
                  sentences: batch,
                  targetLanguageName: languageName(config.targetLanguage),
                  model: AUDIOBOOK_TRANSLATION_MODEL,
                  signal,
                });
            if (translatedItems.length !== batch.length) {
              throw new LocalPipelineError({ kind: 'invalid_response', message: 'Incomplete translation. Resume to retry this batch.' });
            }
            translations = [...translations, ...translatedItems];
            if (state.translationProgress) state.translationProgress = { done: translations.length, total };
            this.abortController = null;
            state.translationCallsMade += 1;

            const trRecord: PartTranslationRecord = {
              key: translationKey,
              bookId,
              contentHash,
              startOffset: part.startOffset,
              endOffset: part.endOffset,
              targetLanguage: config.targetLanguage,
              translationModel: translationModel(config),
              pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
              items: translations,
              createdAt: Date.now(),
            };
            // Save translation BEFORE calling TTS.
            await this.store.putTranslation(trRecord);
            await this.emit(state, runId);

            if (this.pauseRequested) {
              state.status = 'paused';
              state.currentPhase = undefined;
              await this.emit(state, runId);
              return state;
            }
          }
        }

        // 2. TTS step
        state.currentPhase = 'synthesizing';
        state.translationProgress = undefined;
        await this.emit(state, runId);

        let finalPcm: Int16Array;
        let finalSampleRate = AUDIOBOOK_TARGET_SAMPLE_RATE;

        if (config.mode === 'bilingual' && state.ttsStrategy === 'per-segment') {
          const existingPartial = await this.store.getAudio(audioKey);
          const segments: PartAudioSegment[] = existingPartial?.segments ? [...existingPartial.segments] : [];
          const hasSegment = (sentenceId: number, kind: 'original' | 'translation') =>
            segments.some(seg => seg.sentenceId === sentenceId && seg.kind === kind);
          const translationMap = new Map(translations.map(t => [t.id, t.translation]));

          for (const sentence of part.sentences) {
            const steps: Array<{ kind: 'original' | 'translation'; text: string }> = [
              { kind: 'original', text: sentence.text },
              { kind: 'translation', text: translationMap.get(sentence.id) ?? '' },
            ];
            for (const step of steps) {
              if (hasSegment(sentence.id, step.kind)) continue;
              const audioRes = await speak(step.text, step.kind);

              let normalized;
              try {
                normalized = normalizeAudioToPcm(audioRes.bytes, audioRes.mimeType, AUDIOBOOK_TARGET_SAMPLE_RATE);
              } catch (normErr) {
                throw new LocalPipelineError({
                  kind: 'invalid_audio',
                  message: normErr instanceof Error ? normErr.message : 'TTS returned an unreadable audio format.',
                });
              }

              finalSampleRate = normalized.sampleRate;
              const pcmBuffer = normalized.samples.buffer.slice(
                normalized.samples.byteOffset,
                normalized.samples.byteOffset + normalized.samples.byteLength,
              ) as ArrayBuffer;

              segments.push({
                sentenceId: sentence.id,
                kind: step.kind,
                mimeType: audioRes.mimeType,
                sampleRate: normalized.sampleRate,
                channels: 1,
                pcmBytes: pcmBuffer,
              });

              const partialRecord: PartAudioRecord = {
                key: audioKey,
                bookId,
                translationKey,
                contentHash,
                startOffset: part.startOffset,
                endOffset: part.endOffset,
                mode: config.mode,
                targetLanguage: config.targetLanguage,
                ...speechSettings(config),
                pauseMs: config.pauseMs,
                pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
                sampleRate: normalized.sampleRate,
                channels: 1,
                durationSec: 0,
                mp3Blob: new Blob([], { type: 'audio/mpeg' }),
                complete: false,
                segments,
                createdAt: Date.now(),
              };
              await this.store.putAudio(partialRecord);
              await this.emit(state, runId);
            }
          }

          finalPcm = assemblePerSegmentPcm(part, segments, config.pauseMs, finalSampleRate);
        } else {
          const ttsText = config.mode === 'original'
            ? part.text
            : config.mode === 'translation'
              ? buildTranslationOnlyText(part.sentences, translations)
              : buildBilingualTtsScript(part.sentences, translations);

          const audioRes = await speak(ttsText, config.mode === 'translation' ? 'translation' : 'original');

          let normalized;
          try {
            normalized = normalizeAudioToPcm(audioRes.bytes, audioRes.mimeType, AUDIOBOOK_TARGET_SAMPLE_RATE);
          } catch (normErr) {
            throw new LocalPipelineError({
              kind: 'invalid_audio',
              message: normErr instanceof Error ? normErr.message : 'TTS returned an unreadable audio format.',
            });
          }
          finalSampleRate = normalized.sampleRate;
          finalPcm = normalized.samples;
        }

        // 3. Encode MP3 (in Web Worker) and persist audio BEFORE next request.
        state.currentPhase = 'encoding';
        await this.emit(state, runId);

        let encoded: { blob: Blob; durationSec: number };
        try {
          encoded = await this.encodePart(finalPcm, finalSampleRate, AUDIOBOOK_MP3_KBPS);
        } catch (encErr) {
          throw new LocalPipelineError({
            kind: 'encoding_error',
            message: encErr instanceof Error ? `MP3 encoding failed: ${encErr.message}` : 'MP3 encoding failed.',
          });
        }

        const audioRecord: PartAudioRecord = {
          key: audioKey,
          bookId,
          translationKey,
          contentHash,
          startOffset: part.startOffset,
          endOffset: part.endOffset,
          mode: config.mode,
          targetLanguage: config.targetLanguage,
          ...speechSettings(config),
          pauseMs: config.pauseMs,
          pipelineVersion: AUDIOBOOK_PIPELINE_VERSION,
          sampleRate: finalSampleRate,
          channels: 1,
          durationSec: encoded.durationSec,
          mp3Blob: encoded.blob,
          complete: true,
          createdAt: Date.now(),
        };
        await this.store.putAudio(audioRecord);

        readyMap.set(part.partNumber, audioRecord);
        newlyPreparedCount += 1;
        state.partNumbersReady = [...readyMap.keys()].sort((a, b) => a - b);
        state.completedParts = readyMap.size;
        if (readyMap.size === parts.length) {
          await this.markRangeCompleted(bookId, range);
        }
        await this.emit(state, runId);
      }

      state.status = readyMap.size === parts.length ? 'completed' : 'paused';
      state.currentPhase = undefined;
      state.currentPartNumber = undefined;
      await this.emit(state, runId);
      return state;
    } catch (error) {
      this.abortController = null;
      if (this.pauseRequested) {
        state.status = 'paused';
        state.currentPhase = undefined;
        await this.emit(state, runId, false);
        return state;
      }

      const info = this.toJobError(error);
      state.lastError = info;
      state.currentPhase = undefined;
      state.status = info.kind === 'rate_limit_daily'
        || info.kind === 'rate_limit_minute'
        || info.kind === 'rate_limit_unknown'
        ? 'rate_limited'
        : info.kind === 'busy_other_tab'
          ? 'paused'
          : 'error';
      if (info.kind === 'storage_full' || info.kind === 'storage_unavailable') {
        this.notifyOnly(state, runId);
      } else {
        await this.emit(state, runId, false);
      }
      return state;
    } finally {
      this.isRunning = false;
      this.abortController = null;
      lock?.release();
    }
  }
}
