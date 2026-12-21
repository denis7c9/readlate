import { AUDIOBOOK_MP3_KBPS, AUDIOBOOK_TARGET_SAMPLE_RATE } from './config';
import { createSilencePcm } from './audioNormalize';

type WorkerResponse =
  | { type: 'ready'; jobId: number }
  | { type: 'appended'; jobId: number; durationSec: number }
  | { type: 'done'; jobId: number; bytes: ArrayBuffer; durationSec: number }
  | { type: 'error'; jobId: number; message: string };

let nextJobId = 1;

const createWorker = (): Worker =>
  new Worker(new URL('./mp3Worker.ts', import.meta.url), { type: 'module' });

class Mp3StreamSession {
  private readonly worker: Worker;
  private readonly jobId: number;

  constructor(sampleRate: number, kbps: number) {
    this.worker = createWorker();
    this.jobId = nextJobId++;
    this.initPromise = this.sendAndWait(
      { type: 'init', jobId: this.jobId, sampleRate, kbps },
      'ready',
    ).then(() => undefined);
  }

  private readonly initPromise: Promise<void>;

  private sendAndWait(
    message: Record<string, unknown>,
    expectedType: WorkerResponse['type'],
    transfer?: Transferable[],
  ): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.worker.removeEventListener('message', onMessage);
        this.worker.removeEventListener('error', onError);
      };
      const onMessage = (event: MessageEvent<WorkerResponse>) => {
        const data = event.data;
        if (data.jobId !== this.jobId) return;
        if (data.type === 'error') {
          cleanup();
          reject(new Error(data.message));
          return;
        }
        if (data.type === expectedType) {
          cleanup();
          resolve(data);
        }
      };
      const onError = () => {
        cleanup();
        reject(new Error('MP3 encoder worker failed to load or execute.'));
      };
      this.worker.addEventListener('message', onMessage);
      this.worker.addEventListener('error', onError);
      if (transfer && transfer.length > 0) {
        this.worker.postMessage(message, transfer);
      } else {
        this.worker.postMessage(message);
      }
    });
  }

  async append(samples: Int16Array): Promise<void> {
    await this.initPromise;
    // Copy into a dedicated ArrayBuffer so transferring does not detach caller's memory.
    const owned = samples.slice();
    const buf = owned.buffer as ArrayBuffer;
    await this.sendAndWait({ type: 'append', jobId: this.jobId, samples: buf }, 'appended', [buf]);
  }

  async finish(): Promise<{ blob: Blob; durationSec: number }> {
    await this.initPromise;
    const response = await this.sendAndWait({ type: 'flush', jobId: this.jobId }, 'done');
    if (response.type !== 'done') throw new Error('Unexpected worker response.');
    return {
      blob: new Blob([response.bytes], { type: 'audio/mpeg' }),
      durationSec: response.durationSec,
    };
  }

  terminate(): void {
    this.worker.terminate();
  }
}

export interface EncodeResult {
  blob: Blob;
  durationSec: number;
}

/**
 * Encodes one part's PCM to a standalone MP3 blob in a lazy Web Worker.
 */
export const encodePcmToMp3 = async (
  samples: Int16Array,
  sampleRate: number = AUDIOBOOK_TARGET_SAMPLE_RATE,
  kbps: number = AUDIOBOOK_MP3_KBPS,
): Promise<EncodeResult> => {
  const session = new Mp3StreamSession(sampleRate, kbps);
  try {
    await session.append(samples);
    return await session.finish();
  } finally {
    session.terminate();
  }
};

/**
 * Streams an ordered sequence of parts into ONE MP3 encoder worker, inserting
 * exact silence between parts without ever holding all uncompressed PCM in
 * memory at once.
 */
export const encodePartsStreamToMp3 = async (
  count: number,
  loadPartPcm: (index: number) => Promise<Int16Array>,
  options?: {
    sampleRate?: number;
    kbps?: number;
    interPartPauseMs?: number;
    onProgress?: (encodedCount: number, total: number) => void;
  },
): Promise<EncodeResult> => {
  const sampleRate = options?.sampleRate ?? AUDIOBOOK_TARGET_SAMPLE_RATE;
  const kbps = options?.kbps ?? AUDIOBOOK_MP3_KBPS;
  const pauseMs = options?.interPartPauseMs ?? 0;
  const silence = pauseMs > 0 ? createSilencePcm(pauseMs, sampleRate) : null;

  const session = new Mp3StreamSession(sampleRate, kbps);
  try {
    for (let i = 0; i < count; i++) {
      if (i > 0 && silence && silence.length > 0) {
        await session.append(silence);
      }
      const pcm = await loadPartPcm(i);
      await session.append(pcm);
      options?.onProgress?.(i + 1, count);
    }
    return await session.finish();
  } finally {
    session.terminate();
  }
};

/**
 * Decodes an MP3 blob back to mono 16-bit PCM using the browser Web Audio API
 * (used when streaming cached part MP3s into a single merged MP3 export so we
 * don't need to keep redundant huge PCM copies in IndexedDB).
 */
export const decodeAudioBlobToPcm = async (
  blob: Blob,
  targetSampleRate: number = AUDIOBOOK_TARGET_SAMPLE_RATE,
): Promise<Int16Array> => {
  const AudioContextClass = window.AudioContext
    || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextClass) {
    throw new Error('Web Audio decoding is unavailable in this browser.');
  }
  const ctx = new AudioContextClass({ sampleRate: targetSampleRate });
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    const channels = audioBuffer.numberOfChannels;
    const length = audioBuffer.length;
    const out = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) {
        sum += audioBuffer.getChannelData(ch)[i];
      }
      const s = Math.max(-1, Math.min(1, sum / Math.max(1, channels)));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  } finally {
    await ctx.close().catch(() => undefined);
  }
};

export const triggerBlobDownload = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};
