// pcm.ts — 16 kHz mono signed 16-bit PCM: WAV framing and the live level meter.

export const VOICE_SAMPLE_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_SECOND = VOICE_SAMPLE_RATE * BYTES_PER_SAMPLE;
export const VOICE_MAX_DURATION_MS = 120_000;

const WAV_HEADER_BYTES = 44;
/** What a gateway accepts unless its operator changed it: 65 s of this format. */
export const DEFAULT_MAX_UPLOAD_BYTES = 2_097_152;
/** 100 ms of audio per level: about ten updates a second. */
const LEVEL_WINDOW_BYTES = BYTES_PER_SECOND / 10;
const METER_CELLS = 16;
const METER_BLOCKS = '▁▂▃▄▅▆▇█';
/** The meter spans this range below full scale; quieter audio shows the lowest block. */
const METER_FLOOR_DB = -60;
/** About -66 dBFS. A real microphone's room noise is louder; a muted or virtual input is not. */
const FLAT_RMS = 0.0005;
export const FLAT_SILENCE_MS = 2_500;

/** The most PCM one recording may hold: the maximum duration, or less if the WAV has to be smaller. */
export function maxPcmBytes(maxUploadBytes: number): number {
  const samples = Math.floor((maxUploadBytes - WAV_HEADER_BYTES) / BYTES_PER_SAMPLE);
  return Math.min((VOICE_MAX_DURATION_MS / 1_000) * BYTES_PER_SECOND, samples * BYTES_PER_SAMPLE);
}

export function pcmDurationMs(bytes: number): number {
  return (bytes / BYTES_PER_SECOND) * 1_000;
}

export function encodeWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16); // Size of the format chunk.
  header.writeUInt16LE(1, 20); // PCM.
  header.writeUInt16LE(1, 22); // Mono.
  header.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Loudness of a stretch of audio, both from 0 to 1. */
export interface PcmLevel {
  rms: number;
  peak: number;
}

export function measurePcm(pcm: Buffer): PcmLevel {
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  if (samples === 0) return { rms: 0, peak: 0 };
  let sumOfSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = pcm.readInt16LE(i * BYTES_PER_SAMPLE) / 32_768;
    sumOfSquares += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  return { rms: Math.sqrt(sumOfSquares / samples), peak };
}

export function meterBlock({ rms }: PcmLevel): string {
  const db = rms > 0 ? 20 * Math.log10(rms) : METER_FLOOR_DB;
  const height = Math.min(1, Math.max(0, 1 - db / METER_FLOOR_DB));
  return METER_BLOCKS[Math.round(height * (METER_BLOCKS.length - 1))]!;
}

/** Follows a PCM stream, whose chunks may split a sample or a window anywhere. */
export class PcmMeter {
  private rest: Buffer = Buffer.alloc(0);
  private levels: PcmLevel[] = [];
  private measuredMs = 0;
  private flatMs = 0;

  /** Whether the chunk completed at least one level. */
  push(chunk: Buffer): boolean {
    const audio = Buffer.concat([this.rest, chunk]);
    let read = 0;
    for (; read + LEVEL_WINDOW_BYTES <= audio.length; read += LEVEL_WINDOW_BYTES) {
      const level = measurePcm(audio.subarray(read, read + LEVEL_WINDOW_BYTES));
      this.levels = [...this.levels, level].slice(-METER_CELLS);
      this.measuredMs += 100;
      this.flatMs = level.rms < FLAT_RMS ? this.flatMs + 100 : 0;
    }
    this.rest = audio.subarray(read);
    return read > 0;
  }

  get elapsedMs(): number {
    return this.measuredMs;
  }

  /** Near zero for so long that the input is muted, or not a microphone. */
  get flat(): boolean {
    return this.flatMs >= FLAT_SILENCE_MS;
  }

  get clipping(): boolean {
    return (this.levels.at(-1)?.peak ?? 0) >= 0.99;
  }

  get blocks(): string {
    return this.levels.map(meterBlock).join('').padStart(METER_CELLS, METER_BLOCKS[0]);
  }
}
