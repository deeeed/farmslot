import { appendFile, mkdir, open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { ANALYTICS_RECORD_SCHEMA_VERSION, type AnalyticsRecord } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { resourceRevisions } from '../resources/revisions.js';

// Append-only analytics sink, decoupled from the prunable run-history store.
// Month files `events-YYYY-MM.ndjson`; one line per terminal run or closed native session.

// Lazy so the store↔analytics import cycle (store emits, we read its test predicate)
// resolves at runtime rather than module-init time.
export function analyticsDir(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_ANALYTICS_DIR') &&
    isGatewayTestProcess(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-analytics');
  }
  return paths.state.analytics;
}

function monthFile(ts: string): string {
  // events-YYYY-MM.ndjson — month rotation keeps individual files small without a DB.
  return path.join(analyticsDir(), `events-${ts.slice(0, 7)}.ndjson`);
}

export async function appendAnalyticsRecord(record: AnalyticsRecord): Promise<void> {
  await mkdir(analyticsDir(), { recursive: true });
  await appendFile(monthFile(record.ts), `${JSON.stringify(record)}\n`, 'utf-8');
  // Every query includes corpus-wide dimensions and counts, even with a project filter.
  resourceRevisions.advance({ family: 'analytics', scope: 'farm' });
  if (
    record.project &&
    !/[/\\]/.test(record.project) &&
    record.project !== '.' &&
    record.project !== '..'
  )
    resourceRevisions.advance({ family: 'analytics', scope: 'farm', project: record.project });
}

export interface AnalyticsReadStats {
  /** Month files in the sink directory. */
  filesListed: number;
  /** Month files inside the requested range. */
  filesInRange: number;
  /** Files whose bytes were read from disk on this call (full or tail). */
  filesRead: number;
  bytesRead: number;
  linesParsed: number;
}

export interface AnalyticsReadResult {
  records: AnalyticsRecord[];
  parseFailures: number;
  stats: AnalyticsReadStats;
}

interface CachedMonth {
  ino: number;
  /** Bytes observed so far (a short read leaves the rest for the next call). */
  size: number;
  mtimeMs: number;
  /** Bytes consumed up to the last complete line; a partial trailing append waits. */
  offset: number;
  records: AnalyticsRecord[];
  parseFailures: number;
}

/** Parsed month files keyed by path. Files are append-only, so growth reads only the new tail. */
const monthCache = new Map<string, CachedMonth>();

/** Drop cached parses (tests that rewrite sink files in place). */
export function clearAnalyticsReadCache(): void {
  monthCache.clear();
}

function parseLines(text: string, into: CachedMonth): number {
  let parsed = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    parsed++;
    let record: AnalyticsRecord;
    try {
      record = JSON.parse(trimmed) as AnalyticsRecord;
    } catch {
      // A single corrupt line (partial append, manual edit) must not blind the whole
      // corpus. Count it so the query surface can report degraded coverage.
      into.parseFailures++;
      continue;
    }
    // Forward-compat: skip records written by a newer schema than this build understands.
    if (
      typeof record.schemaVersion === 'number' &&
      record.schemaVersion > ANALYTICS_RECORD_SCHEMA_VERSION
    )
      continue;
    into.records.push(record);
  }
  return parsed;
}

async function readMonth(file: string, stats: AnalyticsReadStats): Promise<CachedMonth> {
  const info = await stat(file);
  const cached = monthCache.get(file);
  if (
    cached &&
    cached.ino === info.ino &&
    cached.size === info.size &&
    cached.mtimeMs === info.mtimeMs
  )
    return cached;
  // Only verified growth of the same file continues from the last complete line; a replaced,
  // truncated or rewritten-in-place file is parsed again from the start.
  const grown = cached && cached.ino === info.ino && info.size > cached.size;
  const entry: CachedMonth = grown
    ? { ...cached, records: [...cached.records] }
    : { ino: info.ino, size: 0, mtimeMs: 0, offset: 0, records: [], parseFailures: 0 };
  const start = entry.offset;
  const length = info.size - start;
  let observed = start;
  if (length > 0) {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      observed = start + bytesRead;
      const lastNewline = bytesRead > 0 ? buffer.lastIndexOf(0x0a, bytesRead - 1) : -1;
      if (lastNewline >= 0) {
        stats.linesParsed += parseLines(buffer.toString('utf-8', 0, lastNewline + 1), entry);
        entry.offset = start + lastNewline + 1;
      }
      stats.filesRead++;
      stats.bytesRead += bytesRead;
    } finally {
      await handle.close();
    }
  }
  entry.size = observed;
  entry.mtimeMs = observed === info.size ? info.mtimeMs : 0;
  monthCache.set(file, entry);
  return entry;
}

/** First instant after the month named by `events-YYYY-MM.ndjson`. */
function monthEnd(name: string): string | null {
  const match = /^events-(\d{4})-(\d{2})\.ndjson$/.exec(name);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return new Date(Date.UTC(year, month, 1)).toISOString();
}

/**
 * Read sink records. `since` skips month files that end before it; later files are always read
 * so a newer record for the same run still wins over an older one inside the range.
 * Tolerates malformed lines (counted, not thrown).
 */
export async function readAnalyticsRecords(
  options: { since?: string | null } = {},
): Promise<AnalyticsReadResult> {
  const stats: AnalyticsReadStats = {
    filesListed: 0,
    filesInRange: 0,
    filesRead: 0,
    bytesRead: 0,
    linesParsed: 0,
  };
  let files: string[];
  try {
    files = await readdir(analyticsDir());
  } catch (err) {
    // A missing dir means the sink hasn't been created yet (no terminal runs emitted) — an
    // empty corpus is a valid state. Only ENOENT is swallowed; any other failure (permissions,
    // I/O) must surface rather than masquerade as "no analytics".
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return { records: [], parseFailures: 0, stats };
    throw err;
  }
  const months = files.filter((f) => monthEnd(f) !== null).sort();
  stats.filesListed = months.length;
  const records: AnalyticsRecord[] = [];
  let parseFailures = 0;
  for (const name of months) {
    const end = monthEnd(name);
    if (options.since && end && end <= options.since) continue;
    stats.filesInRange++;
    const month = await readMonth(path.join(analyticsDir(), name), stats);
    for (const record of month.records) records.push(record);
    parseFailures += month.parseFailures;
  }
  return { records, parseFailures, stats };
}

/** Every record in the sink. */
export function readAllAnalyticsRecords(): Promise<AnalyticsReadResult> {
  return readAnalyticsRecords();
}
