import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import { BASELINE_MARKER_DIR } from '../core/artifact-copy-policy.js';
import { buildRunRecord } from '../runs/store.js';

const execCalls: string[][] = [];
let execHandler: (argv: string[]) => { exitCode: number; stdout: string; stderr: string } = () => ({
  exitCode: 1,
  stdout: '',
  stderr: 'unexpected call',
});

const realConfig = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    loadSlotVars: async () => ({ projectName: 'fixture', slotId: 'slot-1', remoteRepo: '/repo' }),
  },
});

const realExec = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...realExec,
    execArgvOnSlot: async (_vars: unknown, argv: string[]) => {
      execCalls.push(argv);
      return execHandler(argv);
    },
  },
});

const { markerBaselineVerifier } = await import('./baseline-debug-marker.js');

const ticket = 'TAT-4800';
const reviewBase = '1'.repeat(40);
const dispatchBase = '2'.repeat(40);
const mergeBase = '7'.repeat(40);
const markerSha = 'a'.repeat(40);

test('capture inspects a marker commit only once across multiple eligible bases and checks base file for console shadowing', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marker-capture-once-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = buildRunRecord({ project: 'fixture', flowType: 'fix-bug', ticketOrPr: ticket });
  run.slotId = 'slot-1';
  run.taskFile = path.join(dir, 'TASK.md');

  const commitShow = `${markerSha}\0${mergeBase}\0debug(${ticket}): add reproduction marker\0\ndiff --git a/src/order.ts b/src/order.ts\nindex 123abcd..456abcd 100644\n--- a/src/order.ts\n+++ b/src/order.ts\n@@ -10,0 +11 @@\n+  console.warn('[${ticket}] BUG_MARKER: repro');\n`;

  // 1. Clean base file -> single git show for the commit + single base file read, receipt pinned to mergeBase.
  execCalls.length = 0;
  execHandler = (argv) => {
    if (argv.includes('--unified=0')) return { exitCode: 0, stdout: commitShow, stderr: '' };
    if (argv.at(-1) === `${mergeBase}:src/order.ts`) {
      return { exitCode: 0, stdout: 'export function submit() { return true; }\n', stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: 'not found' };
  };

  const verifier = markerBaselineVerifier(run, null);
  const io = { readText: async () => null };
  assert.equal(
    await verifier(
      markerSha,
      [reviewBase, dispatchBase, mergeBase],
      io,
      path.join(dir, 'artifacts'),
    ),
    true,
  );
  // Second check with a different subset including mergeBase reuses the cached commit show.
  assert.equal(await verifier(markerSha, [mergeBase], io, path.join(dir, 'artifacts')), true);

  const commitShowCalls = execCalls.filter((argv) => argv.includes('--unified=0'));
  const baseFileCalls = execCalls.filter((argv) => argv.at(-1) === `${mergeBase}:src/order.ts`);
  assert.equal(commitShowCalls.length, 1, 'git show for the marker commit must run only once');
  assert.equal(baseFileCalls.length, 1, 'base file source read must run only once');

  const receipt = JSON.parse(
    await readFile(
      path.join(dir, 'artifacts', BASELINE_MARKER_DIR, `${mergeBase}-${markerSha}.json`),
      'utf8',
    ),
  ) as { baseSha: string; markerSha: string; ticket: string };
  assert.equal(receipt.baseSha, mergeBase);
  assert.equal(receipt.markerSha, markerSha);
  assert.equal(receipt.ticket, ticket);

  // 2. Shadowed `console` in the surrounding base file -> rejected even when commit diff looks clean.
  execCalls.length = 0;
  execHandler = (argv) => {
    if (argv.includes('--unified=0')) return { exitCode: 0, stdout: commitShow, stderr: '' };
    if (argv.at(-1) === `${mergeBase}:src/order.ts`) {
      return {
        exitCode: 0,
        stdout: 'const console = { warn: () => sideEffect() };\nexport function submit() {}\n',
        stderr: '',
      };
    }
    return { exitCode: 1, stdout: '', stderr: 'not found' };
  };
  const shadowedVerifier = markerBaselineVerifier(run, null);
  assert.equal(
    await shadowedVerifier(
      markerSha,
      [reviewBase, dispatchBase, mergeBase],
      io,
      path.join(dir, 'artifacts'),
    ),
    false,
  );
  assert.equal(
    execCalls.filter((argv) => argv.includes('--unified=0')).length,
    1,
    'failed shadowed check still ran commit git show only once',
  );
});
