import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildAudiobookFilename,
  concatInt16Arrays,
  createSilencePcm,
  encodePcmToWavBuffer,
  isWavBytes,
  normalizeAudioToPcm,
} from './audioNormalize';
import { StreamingMp3Encoder } from './mp3EncoderCore';
import { assemblePerSegmentPcm } from './queue';
import type { AudiobookPartPlan, PartAudioSegment } from './types';

const makeTonePcm = (freqHz: number, durationMs: number, sampleRate: number): Int16Array => {
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 16000);
  }
  return out;
};

const makeWavWithExtraChunk = (samples: Int16Array, sampleRate: number): ArrayBuffer => {
  const junkBody = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
  const dataBytes = samples.length * 2;
  const total = 12 + (8 + 16) + (8 + junkBody.length) + (8 + dataBytes);
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  const writeStr = (pos: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(pos + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, total - 8, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'JUNK');
  view.setUint32(40, junkBody.length, true);
  new Uint8Array(buf, 44, junkBody.length).set(junkBody);
  const dataHeader = 44 + junkBody.length;
  writeStr(dataHeader, 'data');
  view.setUint32(dataHeader + 4, dataBytes, true);
  new Int16Array(buf, dataHeader + 8).set(samples);
  return buf;
};

describe('audio normalization and MP3 streaming', () => {
  it('distinguishes WAV (with extra chunks) from raw PCM and resamples to 24 kHz mono', () => {
    const tone16k = makeTonePcm(440, 200, 16000);
    const wav = makeWavWithExtraChunk(tone16k, 16000);
    expect(isWavBytes(wav)).toBe(true);
    const normWav = normalizeAudioToPcm(wav, 'audio/wav', 24000);
    expect(normWav.sampleRate).toBe(24000);
    expect(normWav.samples.length).toBe(4800);

    const raw24k = makeTonePcm(440, 200, 24000);
    const rawBuf = raw24k.buffer as ArrayBuffer;
    expect(isWavBytes(rawBuf)).toBe(false);
    const normPcm = normalizeAudioToPcm(rawBuf, 'audio/L16;codec=pcm;rate=24000', 24000);
    expect(normPcm.samples.length).toBe(4800);

    // Must not mistake malformed WAV MIME bytes as raw PCM or accept unknown MIME
    expect(() => normalizeAudioToPcm(rawBuf, 'audio/wav', 24000)).toThrow(/RIFF\/WAVE/);
    expect(() => normalizeAudioToPcm(rawBuf, 'application/octet-stream', 24000)).toThrow(/Unsupported audio MIME/);

    // Truncated WAV data chunk (claims more bytes than present) must throw
    const validWav = encodePcmToWavBuffer(raw24k, 24000);
    const truncated = validWav.slice(0, validWav.byteLength - 100);
    expect(() => normalizeAudioToPcm(truncated, 'audio/wav', 24000)).toThrow(/Truncated WAV/);
  });

  it('encodes EN1 -> 1s silence -> RU1 -> 1s silence -> EN2 -> 1s silence -> RU2 with single boundary pause', () => {
    const sr = 24000;
    const part: AudiobookPartPlan = {
      index: 0,
      partNumber: 1,
      startOffset: 0,
      endOffset: 50,
      text: 'One. Two.',
      wordCount: 2,
      charCount: 9,
      estimatedSeconds: 4,
      sentences: [
        { id: 1, text: 'One.', startOffset: 0, endOffset: 4, wordCount: 1 },
        { id: 2, text: 'Two.', startOffset: 5, endOffset: 9, wordCount: 1 },
      ],
    };

    const makeSeg = (sentenceId: number, kind: 'original' | 'translation', freq: number): PartAudioSegment => {
      const pcm = makeTonePcm(freq, 500, sr);
      return {
        sentenceId,
        kind,
        mimeType: 'audio/wav',
        sampleRate: sr,
        channels: 1,
        pcmBytes: encodePcmToWavBuffer(pcm, sr).slice(44), // raw PCM samples
      };
    };

    const part1Pcm = assemblePerSegmentPcm(part, [
      makeSeg(1, 'original', 440),
      makeSeg(1, 'translation', 660),
      makeSeg(2, 'original', 520),
      makeSeg(2, 'translation', 780),
    ], 1000, sr);

    // 4 x 0.5s tones + 3 x 1.0s inter-segment pauses = 5.0s (no trailing silence!)
    expect(part1Pcm.length / sr).toBeCloseTo(5.0, 2);

    // Check pause window between EN1 (0..0.5s) and RU1 (1.5..2.0s) is silent
    const silenceSlice = part1Pcm.subarray(Math.round(0.6 * sr), Math.round(1.4 * sr));
    const maxAbsSilence = silenceSlice.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(maxAbsSilence).toBe(0);

    // Check active EN1 / RU1 regions are non-silent
    const en1Max = part1Pcm.subarray(1000, 5000).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const ru1Max = part1Pcm.subarray(Math.round(1.6 * sr), Math.round(1.9 * sr)).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(en1Max).toBeGreaterThan(5000);
    expect(ru1Max).toBeGreaterThan(5000);

    // Stream two parts with EXACTLY ONE 1s gap between parts through ONE encoder.
    const encoder = new StreamingMp3Encoder(sr, 64);
    encoder.append(part1Pcm);
    encoder.append(createSilencePcm(1000, sr));
    encoder.append(concatInt16Arrays([makeTonePcm(440, 500, sr), createSilencePcm(1000, sr), makeTonePcm(660, 500, sr)]));
    const mp3 = encoder.finish();

    expect(mp3.byteLength).toBeGreaterThan(5000);
    // Valid MPEG frame sync word (0xFF 0xE0+) or ID3 tag
    const isSync = mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0;
    const isId3 = mp3[0] === 0x49 && mp3[1] === 0x44 && mp3[2] === 0x33;
    expect(isSync || isId3).toBe(true);
    // 5.0s (part 1) + 1.0s (single boundary pause) + 2.0s (part 2) = 8.0s
    expect(encoder.durationSec).toBeCloseTo(8.0, 2);

    // If ffprobe/ffmpeg are installed, verify real container decode and duration.
    let hasFfprobe = false;
    try {
      execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
      hasFfprobe = true;
    } catch {
      hasFfprobe = false;
    }
    if (hasFfprobe) {
      const dir = mkdtempSync(join(tmpdir(), 'readlate-mp3-'));
      const mp3Path = join(dir, 'sample.mp3');
      try {
        writeFileSync(mp3Path, mp3);
        const raw = execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,sample_rate,channels', '-of', 'json', mp3Path],
          { encoding: 'utf8' },
        );
        const meta = JSON.parse(raw) as {
          format: { duration: string };
          streams: Array<{ codec_name: string; sample_rate: string; channels: number }>;
        };
        expect(meta.streams[0].codec_name).toBe('mp3');
        expect(Number(meta.streams[0].sample_rate)).toBe(sr);
        expect(meta.streams[0].channels).toBe(1);
        expect(Number(meta.format.duration)).toBeCloseTo(8.0, 0);
        // Decode entire MP3 to null sink with strict error check
        execFileSync('ffmpeg', ['-v', 'error', '-i', mp3Path, '-f', 'null', '-']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('marks incomplete exports clearly in filename', () => {
    expect(buildAudiobookFilename('My Great Book', 'bilingual', [1, 2, 3], 12))
      .toBe('my-great-book-bilingual-parts-1-3-of-12-incomplete.mp3');
    expect(buildAudiobookFilename('My Great Book', 'original', [1, 2, 3], 3))
      .toBe('my-great-book-original-parts-1-3.mp3');
  });
});
