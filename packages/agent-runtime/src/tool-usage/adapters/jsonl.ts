import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A file's lines, streamed. A transcript can outgrow the longest string V8 can build
 * (run 43761124's reviewer wrote an 826 MB pi transcript and a 1.6 GB native journal),
 * so a whole-file read throws `Invalid string length`; this holds one line at a time.
 * A missing file still throws.
 */
export async function* fileLines(file: string): AsyncGenerator<string> {
  const handle = await open(file, 'r');
  const stream = handle.createReadStream();
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    yield* lines;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** Complete JSONL objects, streamed. A missing file throws; a malformed line is skipped. */
export async function* jsonLines(file: string): AsyncGenerator<JsonRecord> {
  for await (const line of fileLines(file)) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      // A runner still writing leaves a partial last line; the complete records stand.
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (isRecord(value)) yield value;
  }
}

/** Every complete JSONL object of a file small enough to hold at once. */
export async function readJsonLines(file: string): Promise<JsonRecord[]> {
  const records: JsonRecord[] = [];
  for await (const record of jsonLines(file)) records.push(record);
  return records;
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** `{ tokensBefore }` when the transcript records a usable count, else nothing. */
export function tokensBefore(value: unknown): { tokensBefore?: number } {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? { tokensBefore: value }
    : {};
}

export function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** ISO time from an ISO string or epoch seconds/milliseconds. */
export function isoTime(value: unknown): string | undefined {
  if (typeof value === 'string') return Number.isFinite(Date.parse(value)) ? value : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}
