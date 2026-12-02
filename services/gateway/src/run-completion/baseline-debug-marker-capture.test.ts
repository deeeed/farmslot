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

function batchOutput(blobs: Array<string | null>): string {
  return blobs
    .map((content, index) =>
      content === null
        ? `missing-${index} missing\n`
        : `${String(index + 1).repeat(40)} blob ${Buffer.byteLength(content, 'utf8')}\n${content}\n`,
    )
    .join('');
}

test('capture inspects marker commit once across bases and batches multi-file base blob reads in one slot call', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marker-capture-once-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = buildRunRecord({ project: 'fixture', flowType: 'fix-bug', ticketOrPr: ticket });
  run.slotId = 'slot-1';
  run.taskFile = path.join(dir, 'TASK.md');

  // Two files with console markers, including one path with spaces (Git trailing `\t`).
  const commitShow =
    `${markerSha}\0${mergeBase}\0debug(${ticket}): add reproduction marker\0\n` +
    `diff --git a/src/my order.ts b/src/my order.ts\n` +
    `index 123abcd..456abcd 100644\n` +
    `--- a/src/my order.ts\t\n` +
    `+++ b/src/my order.ts\t\n` +
    `@@ -1,0 +2 @@\n` +
    `+  console.warn('[${ticket}] BUG_MARKER: repro 1');\n` +
    `diff --git a/src/view.tsx b/src/view.tsx\n` +
    `index 123abcd..456abcd 100644\n` +
    `--- a/src/view.tsx\n` +
    `+++ b/src/view.tsx\n` +
    `@@ -1,0 +2 @@\n` +
    `+  console.info('[${ticket}] BUG_MARKER: repro 2');\n`;

  // 1. Clean base files -> 1 git show for the commit + 1 batched cat-file call for BOTH files.
  execCalls.length = 0;
  execHandler = (argv) => {
    if (argv.includes('--unified=0')) return { exitCode: 0, stdout: commitShow, stderr: '' };
    if (argv[0] === 'sh' && argv[2]?.includes('cat-file --batch')) {
      assert.deepEqual(argv.slice(4), [mergeBase, 'src/my order.ts', 'src/view.tsx']);
      return {
        exitCode: 0,
        stdout: batchOutput([
          'export function submit() {\n  return true;\n}\n',
          'export function View() {\n  return <div />;\n}\n',
        ]),
        stderr: '',
      };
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
  // Second check with an overlapping candidate list reuses both the commit show and cached blobs.
  assert.equal(await verifier(markerSha, [mergeBase], io, path.join(dir, 'artifacts')), true);

  const commitShowCalls = execCalls.filter((argv) => argv.includes('--unified=0'));
  const batchBlobCalls = execCalls.filter(
    (argv) => argv[0] === 'sh' && argv[2]?.includes('cat-file --batch'),
  );
  assert.equal(commitShowCalls.length, 1, 'git show for the marker commit must run only once');
  assert.equal(batchBlobCalls.length, 1, 'multi-file base blobs must be read in one batched call');

  const receipt = JSON.parse(
    await readFile(
      path.join(dir, 'artifacts', BASELINE_MARKER_DIR, `${mergeBase}-${markerSha}.json`),
      'utf8',
    ),
  ) as { baseSha: string; markerSha: string; ticket: string };
  assert.equal(receipt.baseSha, mergeBase);
  assert.equal(receipt.markerSha, markerSha);
  assert.equal(receipt.ticket, ticket);

  // 2. Shadowed `console` in the second base file -> rejected in one batched read.
  execCalls.length = 0;
  execHandler = (argv) => {
    if (argv.includes('--unified=0')) return { exitCode: 0, stdout: commitShow, stderr: '' };
    if (argv[0] === 'sh' && argv[2]?.includes('cat-file --batch')) {
      return {
        exitCode: 0,
        stdout: batchOutput([
          'export function submit() { return true; }\n',
          'const console = { info: () => sideEffect() };\nexport function View() {}\n',
        ]),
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
  assert.equal(
    execCalls.filter((argv) => argv[0] === 'sh' && argv[2]?.includes('cat-file --batch')).length,
    1,
    'failed shadowed check read all blobs in one batched slot call',
  );
});
