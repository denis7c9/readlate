import { StreamingMp3Encoder } from './mp3EncoderCore';

type WorkerRequest =
  | { type: 'init'; jobId: number; sampleRate: number; kbps: number }
  | { type: 'append'; jobId: number; samples: ArrayBuffer }
  | { type: 'flush'; jobId: number }
  | { type: 'cancel'; jobId: number };

type WorkerResponse =
  | { type: 'ready'; jobId: number }
  | { type: 'appended'; jobId: number; durationSec: number }
  | { type: 'done'; jobId: number; bytes: ArrayBuffer; durationSec: number }
  | { type: 'error'; jobId: number; message: string };

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
}

const ctx = self as unknown as WorkerScope;
let activeJobId: number | null = null;
let encoder: StreamingMp3Encoder | null = null;

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init': {
        activeJobId = msg.jobId;
        encoder = new StreamingMp3Encoder(msg.sampleRate, msg.kbps);
        ctx.postMessage({ type: 'ready', jobId: msg.jobId });
        break;
      }
      case 'append': {
        if (!encoder || activeJobId !== msg.jobId) {
          throw new Error('MP3 encoder stream is not initialized for this job.');
        }
        encoder.append(new Int16Array(msg.samples));
        ctx.postMessage({ type: 'appended', jobId: msg.jobId, durationSec: encoder.durationSec });
        break;
      }
      case 'flush': {
        if (!encoder || activeJobId !== msg.jobId) {
          throw new Error('MP3 encoder stream is not initialized for this job.');
        }
        const durationSec = encoder.durationSec;
        const bytes = encoder.finish();
        encoder = null;
        activeJobId = null;
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        ctx.postMessage({ type: 'done', jobId: msg.jobId, bytes: buffer, durationSec }, [buffer]);
        break;
      }
      case 'cancel': {
        if (activeJobId === msg.jobId) {
          encoder = null;
          activeJobId = null;
        }
        break;
      }
    }
  } catch (err) {
    encoder = null;
    activeJobId = null;
    ctx.postMessage({
      type: 'error',
      jobId: msg.jobId,
      message: err instanceof Error ? err.message : 'MP3 encoding failed.',
    });
  }
};
