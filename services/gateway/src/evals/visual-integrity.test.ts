import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { EvalMedia } from '@farmslot/protocol';

import { scanResultPackageArtifacts } from './package-artifacts.js';
import { newlyDeclaredSymbols } from './visual-dirty-baseline.js';
import { captureVisualEvidence } from './visual-evidence.js';
import {
  SHORT_MP4,
  STREAMED_WEBM,
  VALID_MP4,
  VALID_PNG,
  VALID_WEBM,
  VALID_WEBP,
} from './visual-integrity.test-support.js';
import { probeImageBytes, probeVideoFile } from './visual-media-probe.js';

type Files = Record<string, string | Buffer | object>;

/** Writes a real task directory and captures it the way package finalization does. */
async function capture(t: TestContext, files: Files) {
  const taskDir = await mkdtemp(path.join(tmpdir(), 'visual-integrity-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(taskDir, 'artifacts', file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(
      full,
      typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content),
    );
  }
  const run = { id: 'run-1', familyId: 'family-1' };
  const artifacts = await scanResultPackageArtifacts(taskDir, run);
  const evidence = await captureVisualEvidence(taskDir, run, artifacts);
  return {
    valid: summarize(evidence.visualEvidence),
    rejected: summarize(evidence.rejectedVisualEvidence ?? []),
    evidence,
  };
}

function summarize(media: EvalMedia[]) {
  return Object.fromEntries(
    media.map((entry) => [
      entry.artifact.path.slice('artifacts/'.length),
      entry.visualIntegrity?.reasons?.join(',') ?? entry.visualIntegrity?.status,
    ]),
  );
}

test('keeps readable media and records the measured video length', async (t) => {
  const { valid, rejected, evidence } = await capture(t, {
    'recipe-fixed-proof/run.mp4': VALID_MP4,
    'recipe-fixed-proof/run.webm': VALID_WEBM,
    'recipe-fixed-proof/final.png': VALID_PNG,
    'recipe-fixed-proof/final.webp': VALID_WEBP,
    'recipe-fixed-proof/result.json': { status: 'pass', durationMs: 200 },
  });
  assert.deepEqual(rejected, {});
  assert.deepEqual(valid, {
    'recipe-fixed-proof/final.png': 'valid',
    'recipe-fixed-proof/final.webp': 'valid',
    'recipe-fixed-proof/run.mp4': 'valid',
    'recipe-fixed-proof/run.webm': 'valid',
  });
  const video = evidence.visualEvidence.find(({ artifact }) => artifact.path.endsWith('run.mp4'));
  assert.equal(video?.visualIntegrity?.durationMs, 1600);
});

test('rejects a video shorter than one second', async (t) => {
  const { valid, rejected, evidence } = await capture(t, {
    'recipe-fixed-proof/run.mp4': SHORT_MP4,
  });
  assert.deepEqual(valid, {});
  assert.deepEqual(rejected, { 'recipe-fixed-proof/run.mp4': 'sub_1s_clip' });
  assert.equal(evidence.rejectedVisualEvidence?.[0]?.visualIntegrity?.durationMs, 300);
});

test('reads the MP4 header when ffprobe is not installed', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'visual-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = async (bytes: Buffer) => {
    await writeFile(path.join(dir, 'clip.mp4'), bytes);
    return probeVideoFile(path.join(dir, 'clip.mp4'), '/nonexistent/ffprobe');
  };
  assert.deepEqual(await probe(VALID_MP4), { readable: true, durationMs: 1600 });
  assert.deepEqual(await probe(SHORT_MP4), { readable: true, durationMs: 300 });
  assert.equal((await probe(VALID_MP4.subarray(0, -40))).readable, false);
  assert.equal((await probe(Buffer.from('no'))).readable, false);
});

test('uses the length the recorder noted when the container has none', async (t) => {
  const { valid, rejected, evidence } = await capture(t, {
    'recipe-fixed-proof/noted.webm': STREAMED_WEBM,
    'recipe-fixed-proof/noted.webm.timeline.json': { framesMs: [0, 100], durationMs: 300 },
    'recipe-fixed-proof/unknown.webm': STREAMED_WEBM,
  });
  assert.deepEqual(rejected, { 'recipe-fixed-proof/noted.webm': 'sub_1s_clip' });
  assert.deepEqual(valid, { 'recipe-fixed-proof/unknown.webm': 'valid' });
  assert.equal(evidence.visualEvidence[0]?.visualIntegrity?.durationMs, undefined);
});

test('rejects empty, corrupt and truncated media', async (t) => {
  const { valid, rejected } = await capture(t, {
    'recipe-fixed-proof/empty.mp4': '',
    'recipe-fixed-proof/empty.png': '',
    'recipe-fixed-proof/noise.mp4': 'these bytes are not a video',
    'recipe-fixed-proof/noise.png': 'these bytes are not an image',
    'recipe-fixed-proof/cut.mp4': VALID_MP4.subarray(0, -40),
    'recipe-fixed-proof/cut.png': VALID_PNG.subarray(0, -14),
  });
  assert.deepEqual(valid, {});
  assert.deepEqual([...new Set(Object.values(rejected))], ['unreadable_media']);
  assert.equal(Object.keys(rejected).length, 6);
  assert.equal(probeImageBytes(Buffer.from('<svg xmlns="x"><path/></svg>\n')).readable, true);
});

test('rejects media of a run that lost its connection', async (t) => {
  const { valid, rejected } = await capture(t, {
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': { status: 'fail', error: 'Connection timed out' },
    'recipe-fixed-proof/screens/early.png': VALID_PNG,
    'recipe-fixed-proof/screens/late.png': VALID_PNG,
    'recipe-fixed-proof/steps.json': [
      { id: 'open', ok: true, screenshot: 'screens/early.png' },
      { id: 'tap', ok: false, error: 'Connection timed out', screenshot: 'screens/late.png' },
    ],
  });
  assert.deepEqual(valid, { 'recipe-fixed-proof/screens/early.png': 'valid' });
  assert.deepEqual(rejected, {
    'recipe-baseline-run/still.png': 'timeout_or_error_frame',
    'recipe-fixed-proof/screens/late.png': 'timeout_or_error_frame',
  });
});

test('a baseline that fails on the reported bug stays valid; a failed after run does not', async (t) => {
  const failure = { status: 'fail', error: 'Timed out waiting for the balance row' };
  const { valid, rejected } = await capture(t, {
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': failure,
    'recipe-fixed-proof/still.png': VALID_PNG,
    'recipe-fixed-proof/result.json': failure,
    // An earlier passing step does not make up for the timeout.
    'recipe-fixed-proof/steps.json': [{ id: 'open', ok: true }],
    'recipe-after/still.png': VALID_PNG,
    'recipe-after/steps.json': { steps: [{ status: 'fail', error: 'Expected 2, saw 1' }] },
  });
  assert.deepEqual(valid, { 'recipe-baseline-run/still.png': 'valid' });
  assert.deepEqual(rejected, {
    'recipe-after/still.png': 'timeout_or_error_frame',
    'recipe-fixed-proof/still.png': 'timeout_or_error_frame',
  });
});

test('rejects media that only ever shows the lock screen', async (t) => {
  const { valid, rejected } = await capture(t, {
    'recipe-runs/locked/a.png': VALID_PNG,
    'recipe-runs/locked/observation.json': { screen: 'LockScreen', state: 'visible' },
    'recipe-runs/told/a.png': VALID_PNG,
    'recipe-runs/told/result.json': { status: 'pass', summary: 'Stuck on the lock screen' },
    'recipe-runs/unlocked/a.png': VALID_PNG,
    'recipe-runs/unlocked/steps.json': [
      { ok: true, screen: { name: 'LockScreen' } },
      { ok: true, screen: { name: 'Home' }, note: 'no longer stuck on the lock screen' },
    ],
  });
  assert.deepEqual(valid, { 'recipe-runs/unlocked/a.png': 'valid' });
  assert.deepEqual(rejected, {
    'recipe-runs/locked/a.png': 'lock_screen_only',
    'recipe-runs/told/a.png': 'lock_screen_only',
  });
});

test('takes the phase from the recipe folder', async (t) => {
  const { evidence } = await capture(t, {
    'after.png': VALID_PNG,
    'before.png': VALID_PNG,
    'recipe-after/home.png': VALID_PNG,
    'recipe-baseline-run/after-tap.png': VALID_PNG,
    'recipe-baseline-run/run.mp4': VALID_MP4,
    'recipe-fixed-proof/before-tap.png': VALID_PNG,
    'recipe-runs/baseline-2/home.png': VALID_PNG,
  });
  assert.deepEqual(
    evidence.visualEvidence.map(({ artifact, role, phase }) => [artifact.path, role, phase]),
    [
      ['artifacts/after.png', 'eval-after', undefined],
      ['artifacts/before.png', 'eval-before', undefined],
      ['artifacts/recipe-after/home.png', 'eval-after', 'after'],
      ['artifacts/recipe-baseline-run/after-tap.png', 'eval-before', 'baseline'],
      ['artifacts/recipe-baseline-run/run.mp4', 'eval-video', 'baseline'],
      ['artifacts/recipe-fixed-proof/before-tap.png', 'eval-after', 'after'],
      ['artifacts/recipe-runs/baseline-2/home.png', 'eval-before', 'baseline'],
    ],
  );
});

const PATCH = `diff --git a/app/fees.ts b/app/fees.ts
--- a/app/fees.ts
+++ b/app/fees.ts
@@ -1,4 +1,9 @@ export function describeFees(row) {
 import { BigNumber } from 'bignumber.js';
-const total = sumFees(row);
+export function toSafeFeeAmount(value: string): BigNumber {
+  const parsedValue = new BigNumber(value);
+  return parsedValue;
+}
+const total = sumFees(row);
`;
const crash = (name: string) => ({
  status: 'fail',
  error: {
    message: '[BigNumber Error] Not a number: undefined',
    stack: `Error: [BigNumber Error] Not a number: undefined\n    at ${name} (ui.js:10:5)`,
  },
});

test('rejects a baseline whose crash names a function the patch adds', async (t) => {
  const { valid, rejected } = await capture(t, {
    'diff.txt': PATCH,
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': crash('toSafeFeeAmount'),
    'recipe-fixed-proof/still.png': VALID_PNG,
  });
  assert.deepEqual(valid, { 'recipe-fixed-proof/still.png': 'valid' });
  assert.deepEqual(rejected, { 'recipe-baseline-run/still.png': 'dirty_baseline' });
});

test('finds the patched function in a baseline log', async (t) => {
  const { rejected } = await capture(t, {
    'diff.txt': PATCH,
    'recipe-runs/baseline-1/still.png': VALID_PNG,
    'recipe-runs/baseline-1/logs/app.log':
      'boot ok\nUncaught Error: [BigNumber Error] Not a number\n    at toSafeFeeAmount (ui.js:1:2)\n',
  });
  assert.deepEqual(rejected, { 'recipe-runs/baseline-1/still.png': 'dirty_baseline' });
});

test('keeps a baseline crash in code the patch did not add', async (t) => {
  const { valid } = await capture(t, {
    'diff.txt': PATCH,
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': crash('describeFees'),
    // Prose about the fix is not a crash.
    'recipe-baseline-run/app.log': 'baseline build has no toSafeFeeAmount yet\n',
  });
  assert.deepEqual(valid, { 'recipe-baseline-run/still.png': 'valid' });
});

test('a patch declares only names its other lines do not already use', () => {
  assert.deepEqual([...newlyDeclaredSymbols(PATCH)], ['toSafeFeeAmount']);
});
