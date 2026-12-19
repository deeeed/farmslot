#!/usr/bin/env node
// Live canary: `analytics.query` cost rollup on a running gateway versus the run-detail cost
// subtotal (`runCostSummaryForRun`, the string the run Cost tab shows) for the same runs.
//
// Usage (sandbox gateway with a private runs dir):
//   FARMSLOT_GATEWAY=ws://127.0.0.1:8817/ws FARMSLOT_HOME=<sandbox home> \
//     node apps/command-center/scripts/prove-analytics-cost.mjs --runs-dir <dir> \
//     [--session <id> --session-project <project>]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { runCostSummaryForRun } from '@farmslot/review-dispatch';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const runsDir = option('--runs-dir');
const sessionId = option('--session');
const sessionProject = option('--session-project') ?? 'unattributed';
assert(runsDir, '--runs-dir is required');

async function rpc(method, params) {
  const { stdout } = await run(
    process.execPath,
    [path.join(here, 'cdp.mjs'), 'gateway', method, JSON.stringify(params)],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

const started = Date.now();
const result = await rpc('analytics.query', {
  since: '2000-01-01T00:00:00.000Z',
  include: ['cost'],
});
const cost = result.cost;
assert(cost, 'analytics.query returned no cost section');

const rows = [];
for (const top of cost.topRuns.filter((r) => r.kind === 'run')) {
  const record = JSON.parse(await readFile(path.join(runsDir, `${top.runId}.json`), 'utf8'));
  const summary = runCostSummaryForRun(record);
  const match = /\$([0-9.]+)/.exec(summary?.subtotal ?? '');
  const detail = match ? Number(match[1]) : 0;
  // Run detail leaves a conversation shared with an earlier run unallocated and prices local
  // inference at $0; analytics counts that growth (`carried`) and a local shadow value. Compare
  // the rest exactly, and report the carried growth beside it.
  const comparable = top.slices
    .filter((s) => !s.carried && s.billing !== 'local')
    .reduce((sum, s) => sum + s.valueUsd, 0);
  const carried = top.slices.filter((s) => s.carried).reduce((sum, s) => sum + s.valueUsd, 0);
  // Run detail rounds to cents (4 places under $1); compare at that precision.
  const digits = detail < 1 ? 4 : 2;
  rows.push({
    runId: top.runId.slice(0, 8),
    project: top.project,
    analyticsUsd: Number(comparable.toFixed(4)),
    runDetail: summary?.subtotal ?? null,
    carriedGrowthUsd: Number(carried.toFixed(4)),
    unpriced: top.unpricedReceipts,
    ok: detail.toFixed(digits) === comparable.toFixed(digits),
  });
}
console.table(rows);
const failures = rows.filter((r) => !r.ok);
assert.equal(
  failures.length,
  0,
  `analytics value differs from run detail: ${JSON.stringify(failures)}`,
);
assert(rows.length > 0, 'no priced runs in the rollup');

if (sessionId) {
  // Scope to the session's project: a cheap chat turn rarely ranks among the top runs.
  const scoped = await rpc('analytics.query', {
    since: '2000-01-01T00:00:00.000Z',
    include: ['cost'],
    projects: [sessionProject],
  });
  const session = scoped.cost.topRuns.find((r) => r.runId === `session:${sessionId}`);
  assert(session, `native session ${sessionId} is missing from the cost rollup`);
  console.log(
    `native session ${sessionId}: project=${session.project} value=$${session.valueUsd.toFixed(4)} tokens=${session.totalTokens} flows=${Object.keys(scoped.cost.byFlow).join(',')}`,
  );
}
console.log(
  `PASS ${rows.length} runs match run-detail subtotals · totals value=$${cost.totals.valueUsd.toFixed(2)} billed=$${cost.totals.billedUsd.toFixed(2)} · ${Date.now() - started}ms`,
);
