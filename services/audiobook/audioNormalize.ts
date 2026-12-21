import { parsePcmMimeType } from '../audio';
import { AUDIOBOOK_TARGET_SAMPLE_RATE } from './config';
import type { AudiobookMode, NormalizedPcm } from './types';

const readAscii = (view: DataView, offset: number, length: number): string => {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
};

/** Detects whether binary bytes start with a RIFF/WAVE header. */
export const isWavBytes = (data: ArrayBuffer): boolean => {
  if (data.byteLength < 12) return false;
  const view = new DataView(data);
  return readAscii(view, 0, 4) === 'RIFF' && readAscii(view, 8, 4) === 'WAVE';
};

export const isWavMimeType = (mimeType?: string): boolean => {
  if (!mimeType) return false;
  const lower = mimeType.toLowerCase();
  return lower.includes('audio/wav') || lower.includes('audio/x-wav') || lower.includes('audio/wave');
};

export const isPcmMimeType = (mimeType?: string): boolean => {
  if (!mimeType) return false;
  const lower = mimeType.toLowerCase();
  return lower.includes('audio/l16') || lower.includes('audio/pcm') || lower.includes('codec=pcm');
};

export interface ParsedAudioChunk {
  samples: Float32Array; // mono float32 in [-1, 1]
  sampleRate: number;
  channels: number;
  sourceFormat: 'wav' | 'pcm';
}

/**
 * Parses a RIFF/WAVE container strictly by walking chunks (never assumes a
 * fixed 44-byte header). Supports PCM (format 1: 8/16/24/32-bit) and IEEE float
 * (format 3: 32-bit).
 */
export const parseWavToMonoFloat = (data: ArrayBuffer): ParsedAudioChunk => {
  if (!isWavBytes(data)) {
    throw new Error('Invalid WAV header.');
  }
  const view = new DataView(data);
  let offset = 12;

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= data.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || bodyStart + 16 > data.byteLength) {
        throw new Error('Truncated WAV fmt chunk.');
      }
      audioFormat = view.getUint16(bodyStart, true);
      channels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      // Guard against streaming WAV writers leaving placeholder 0xFFFFFFFF size,
      // but reject genuinely truncated WAV data chunks.
      const maxAvailable = data.byteLength - bodyStart;
      if (chunkSize !== 0xffffffff && chunkSize > maxAvailable) {
        throw new Error('Truncated WAV data chunk.');
      }
      dataSize = chunkSize === 0xffffffff ? maxAvailable : chunkSize;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    offset = bodyStart + paddedSize;
    if (offset <= bodyStart && chunkSize !== 0) break;
  }

  if (channels < 1 || sampleRate < 1 || dataOffset < 0 || dataSize <= 0) {
    throw new Error('WAV file is missing required fmt or data chunk.');
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV audio format: ${audioFormat}.`);
  }

  const bytesPerSample = bitsPerSample / 8;
  if (!Number.isInteger(bytesPerSample) || bytesPerSample <= 0) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}.`);
  }

  const frameSize = bytesPerSample * channels;
  const frameCount = Math.floor(dataSize / frameSize);
  if (frameCount <= 0) {
    throw new Error('WAV data chunk contains no audio frames.');
  }

  const mono = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const sampleOffset = dataOffset + frame * frameSize + ch * bytesPerSample;
      let val = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        val = view.getFloat32(sampleOffset, true);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        val = view.getInt16(sampleOffset, true) / 32768;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        val = (view.getUint8(sampleOffset) - 128) / 128;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const b0 = view.getUint8(sampleOffset);
        const b1 = view.getUint8(sampleOffset + 1);
        const b2 = view.getInt8(sampleOffset + 2);
        const int24 = (b2 << 16) | (b1 << 8) | b0;
        val = int24 / 8388608;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        val = view.getInt32(sampleOffset, true) / 2147483648;
      } else {
        throw new Error(`Unsupported WAV PCM bit depth: ${bitsPerSample}.`);
      }
      sum += val;
    }
    mono[frame] = Math.max(-1, Math.min(1, sum / channels));
  }

  return { samples: mono, sampleRate, channels, sourceFormat: 'wav' };
};

/**
 * Parses raw 16-bit little-endian PCM (legacy Gemini TTS response format) into
 * mono float32 samples in [-1, 1].
 */
export const parseRawPcmToMonoFloat = (data: ArrayBuffer, mimeType?: string): ParsedAudioChunk => {
  const { sampleRate, channels } = parsePcmMimeType(mimeType);
  const safeChannels = Math.max(1, channels);
  const view = new DataView(data);
  const totalSamples = Math.floor(data.byteLength / 2);
  const frameCount = Math.floor(totalSamples / safeChannels);
  if (frameCount <= 0) {
    throw new Error('PCM audio payload is empty.');
  }

  const mono = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    let sum = 0;
    for (let ch = 0; ch < safeChannels; ch++) {
      const sampleOffset = (frame * safeChannels + ch) * 2;
      sum += view.getInt16(sampleOffset, true) / 32768;
    }
    mono[frame] = Math.max(-1, Math.min(1, sum / safeChannels));
  }

  return { samples: mono, sampleRate, channels: safeChannels, sourceFormat: 'pcm' };
};

/** Linear resampling of mono float32 audio. */
export const resampleLinear = (
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array => {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    output[i] = s0 + (s1 - s0) * frac;
  }
  return output;
};

export const floatToInt16 = (samples: Float32Array): Int16Array => {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
};

/**
 * Normalizes WAV or raw PCM audio bytes to mono 16-bit LE PCM at the target
 * sample rate (default 24 kHz). Format detection prefers magic bytes over MIME
 * when they disagree.
 */
export const normalizeAudioToPcm = (
  data: ArrayBuffer,
  mimeType?: string,
  targetSampleRate: number = AUDIOBOOK_TARGET_SAMPLE_RATE,
): NormalizedPcm => {
  if (data.byteLength === 0) {
    throw new Error('Received empty audio response.');
  }
  const parsed = isWavBytes(data)
    ? parseWavToMonoFloat(data)
    : isWavMimeType(mimeType)
      ? (() => { throw new Error('Audio claimed WAV MIME type but lacks a valid RIFF/WAVE header.'); })()
      : isPcmMimeType(mimeType)
        ? parseRawPcmToMonoFloat(data, mimeType)
        : (() => { throw new Error(`Unsupported audio MIME type: ${mimeType || 'unknown'}.`); })();

  const resampled = resampleLinear(parsed.samples, parsed.sampleRate, targetSampleRate);
  const samples = floatToInt16(resampled);
  return {
    samples,
    sampleRate: targetSampleRate,
    channels: 1,
    durationSec: samples.length / targetSampleRate,
  };
};

export const createSilencePcm = (
  durationMs: number,
  sampleRate: number = AUDIOBOOK_TARGET_SAMPLE_RATE,
): Int16Array => {
  const frames = Math.max(0, Math.round((durationMs / 1000) * sampleRate));
  return new Int16Array(frames);
};

export const concatInt16Arrays = (chunks: Int16Array[]): Int16Array => {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

/** Creates a valid 16-bit mono WAV blob from normalized PCM (useful for tests/debug). */
export const encodePcmToWavBuffer = (samples: Int16Array, sampleRate: number): ArrayBuffer => {
  const dataLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);
  new Int16Array(buffer, 44).set(samples);
  return buffer;
};

export const slugifyForFilename = (title: string): string => {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9а-яё]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'book';
};

export const buildAudiobookFilename = (
  bookTitle: string,
  mode: AudiobookMode,
  partNumbers: number[],
  totalParts: number,
): string => {
  const slug = slugifyForFilename(bookTitle);
  const sorted = [...new Set(partNumbers)].sort((a, b) => a - b);
  if (sorted.length === 0) return `${slug}-${mode}.mp3`;
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const isComplete = sorted.length === totalParts && first === 1 && last === totalParts;
  if (sorted.length === 1) {
    return isComplete
      ? `${slug}-${mode}-part-${first}.mp3`
      : `${slug}-${mode}-part-${first}-of-${totalParts}-incomplete.mp3`;
  }
  const rangeLabel = `parts-${first}-${last}`;
  return isComplete
    ? `${slug}-${mode}-${rangeLabel}.mp3`
    : `${slug}-${mode}-${rangeLabel}-of-${totalParts}-incomplete.mp3`;
};

export const formatDuration = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
};
