import { Mp3Encoder } from '@breezystack/lamejs';

const MP3_BLOCK_SIZE = 1152;

/**
 * Streaming mono MP3 encoder wrapper so large audiobooks can be pushed part by
 * part without keeping all uncompressed PCM in memory at once.
 */
export class StreamingMp3Encoder {
  private readonly encoder: Mp3Encoder;
  private readonly chunks: Uint8Array[] = [];
  private remainder: Int16Array = new Int16Array(0);
  private totalSamplesEncoded = 0;

  constructor(
    public readonly sampleRate: number,
    public readonly kbps: number,
  ) {
    this.encoder = new Mp3Encoder(1, sampleRate, kbps);
  }

  append(samples: Int16Array): void {
    if (samples.length === 0) return;
    let combined: Int16Array;
    if (this.remainder.length > 0) {
      combined = new Int16Array(this.remainder.length + samples.length);
      combined.set(this.remainder, 0);
      combined.set(samples, this.remainder.length);
    } else {
      combined = samples;
    }

    let offset = 0;
    while (offset + MP3_BLOCK_SIZE <= combined.length) {
      const frame = combined.subarray(offset, offset + MP3_BLOCK_SIZE);
      const mp3Buf = this.encoder.encodeBuffer(frame);
      if (mp3Buf.length > 0) {
        this.chunks.push(new Uint8Array(mp3Buf));
      }
      offset += MP3_BLOCK_SIZE;
    }

    this.totalSamplesEncoded += offset;
    this.remainder = offset < combined.length
      ? combined.slice(offset)
      : new Int16Array(0);
  }

  finish(): Uint8Array {
    if (this.remainder.length > 0) {
      const tail = this.encoder.encodeBuffer(this.remainder);
      if (tail.length > 0) {
        this.chunks.push(new Uint8Array(tail));
      }
      this.totalSamplesEncoded += this.remainder.length;
      this.remainder = new Int16Array(0);
    }
    const end = this.encoder.flush();
    if (end.length > 0) {
      this.chunks.push(new Uint8Array(end));
    }

    const totalBytes = this.chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const merged = new Uint8Array(totalBytes);
    let pos = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, pos);
      pos += chunk.byteLength;
    }
    this.chunks.length = 0;
    return merged;
  }

  get durationSec(): number {
    return (this.totalSamplesEncoded + this.remainder.length) / this.sampleRate;
  }
}
