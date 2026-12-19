// Read-path benchmark for the analytics sink: the previous whole-corpus read versus month-file
// pruning plus the append-tail parsed cache, on a generated 30k-record sink.
// Usage: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx scripts/analytics-read-bench.ts
import { mkdtempSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import type { AnalyticsRecord, RunAnalyticsRecord } from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'farmslot-analytics-bench-'));
const dir = path.join(root, 'analytics');
process.env.FARMSLOT_ANALYTICS_DIR = dir;

const { readAnalyticsRecords } = await import('../src/runs/analytics-sink.js');
const { aggregateAnalytics } = await import('../src/runs/analytics-aggregate.js');

const TOTAL = 30_000;
const NOW = '2026-12-19T12:00:00.000Z';
const YEAR_MS = 365 * 86_400_000;

function record(i: number): RunAnalyticsRecord {
  const ts = new Date(Date.parse(NOW) - Math.floor((i / TOTAL) * YEAR_MS)).toISOString();
  return {
    schemaVersion: 3,
    kind: 'run',
    ts,
    runId: `bench-${i}`,
    project: `project-${i % 7}`,
    host: 'hostA',
    slotId: 'hostA-slot-1',
    flowType: 'dev',
    lane: 'production',
    runner: 'claude',
    model: 'claude-opus-5',
    status: i % 9 === 0 ? 'failed' : 'done',
    outcome: 'success',
    failedStep: null,
    failureReason: null,
    steps: [{ name: 'monitor', status: 'done', durationMs: 60_000 + (i % 100) }],
    wallMs: 120_000,
    idleMs: 1000,
    nudgeCount: 0,
    reviewLoops: 1,
    ciResult: 'passed',
    ciPollCount: 2,
    ciInlineFixAttempts: 0,
    humanReviewersRequestingChanges: null,
    hostLoad: null,
    totalTokens: 1000,
    tokensByModel: { 'claude-opus-5': 1000 },
    templateKey: null,
    usage: {
      totals: {
        inputTokens: 600,
        outputTokens: 200,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1000,
        valueUsd: 0.5,
        billedUsd: 0,
        cacheSavingsUsd: 0.01,
        receipts: 1,
        unpricedReceipts: 0,
      },
      slices: [],
      coverage: 'full',
      sharedSessions: 0,
    },
  };
}

/** The read path before this change: every month file, every query, fully parsed. */
async function previousRead(): Promise<{
  records: AnalyticsRecord[];
  files: number;
  bytes: number;
}> {
  const records: AnalyticsRecord[] = [];
  let files = 0;
  let bytes = 0;
  for (const file of (await readdir(dir)).sort()) {
    const content = await readFile(path.join(dir, file), 'utf-8');
    files++;
    bytes += Buffer.byteLength(content);
    for (const line of content.split('\n')) if (line.trim()) records.push(JSON.parse(line));
  }
  return { records, files, bytes };
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await fn();
  return { value, ms: Math.round((performance.now() - start) * 10) / 10 };
}

await mkdir(dir, { recursive: true });
const byMonth = new Map<string, string[]>();
for (let i = 0; i < TOTAL; i++) {
  const r = record(i);
  const lines = byMonth.get(r.ts.slice(0, 7)) ?? [];
  lines.push(JSON.stringify(r));
  byMonth.set(r.ts.slice(0, 7), lines);
}
for (const [month, lines] of byMonth)
  await writeFile(path.join(dir, `events-${month}.ndjson`), `${lines.join('\n')}\n`);

const params = { window: '7d' as const, include: ['cost' as const] };
const since = new Date(Date.parse(NOW) - 14 * 86_400_000).toISOString();

const before = await timed(async () => {
  const read = await previousRead();
  aggregateAnalytics(read.records, params, NOW);
  return read;
});
const cold = await timed(async () => {
  const read = await readAnalyticsRecords({ since });
  aggregateAnalytics(read.records, params, NOW);
  return read;
});
const warm = await timed(async () => {
  const read = await readAnalyticsRecords({ since });
  aggregateAnalytics(read.records, params, NOW);
  return read;
});
await appendFile(
  path.join(dir, 'events-2026-12.ndjson'),
  `${JSON.stringify({ ...record(0), runId: 'bench-new' })}\n`,
);
const tail = await timed(async () => {
  const read = await readAnalyticsRecords({ since });
  aggregateAnalytics(read.records, params, NOW);
  return read;
});

const row = (label: string, ms: number, filesRead: number, bytes: number, records: number) => ({
  label,
  ms,
  filesRead,
  bytesRead: bytes,
  recordsAggregated: records,
});
console.log(
  JSON.stringify(
    {
      corpus: { records: TOTAL, monthFiles: byMonth.size, query: params },
      results: [
        row(
          'before: whole corpus per query',
          before.ms,
          before.value.files,
          before.value.bytes,
          before.value.records.length,
        ),
        row(
          'after: cold (pruned months)',
          cold.ms,
          cold.value.stats.filesRead,
          cold.value.stats.bytesRead,
          cold.value.records.length,
        ),
        row(
          'after: steady state',
          warm.ms,
          warm.value.stats.filesRead,
          warm.value.stats.bytesRead,
          warm.value.records.length,
        ),
        row(
          'after: one appended record',
          tail.ms,
          tail.value.stats.filesRead,
          tail.value.stats.bytesRead,
          tail.value.records.length,
        ),
      ],
    },
    null,
    2,
  ),
);
await rm(root, { recursive: true, force: true });
