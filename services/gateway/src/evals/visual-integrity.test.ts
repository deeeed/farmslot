import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';

import { type EvalMedia, isEvalVisualIntegrity } from '@farmslot/protocol';

import { scanResultPackageArtifacts } from './package-artifacts.js';
import { newlyDeclaredSymbols } from './visual-dirty-baseline.js';
import { captureVisualEvidence } from './visual-evidence.js';
import { checkVisualIntegrity } from './visual-integrity.js';
import {
  FAST_START_MP4,
  SHORT_MP4,
  STREAMED_WEBM,
  VALID_JPEG,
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
    'recipe-fixed-proof/run.webm.timeline.json': { durationMs: 1600 },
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
  // Cut right after the header: the length is still stated, but no frame follows.
  const mdat = FAST_START_MP4.indexOf('mdat', 0, 'latin1') - 4;
  assert.equal((await probe(FAST_START_MP4)).readable, true);
  assert.equal((await probe(FAST_START_MP4.subarray(0, mdat))).readable, false);
  assert.equal((await probe(VALID_WEBM)).readable, true);
  assert.equal((await probe(VALID_WEBM.subarray(0, 200))).readable, false);
  // Cut inside the first frame: a cluster has begun, but no whole block follows.
  const cluster = VALID_WEBM.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  assert.ok(cluster > 0);
  assert.equal((await probe(VALID_WEBM.subarray(0, cluster + 24))).readable, false);
  assert.equal((await probe(STREAMED_WEBM)).readable, true);
});

test('without ffprobe, trusts only a real length noted by the recorder', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'visual-noted-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'run.webm'), STREAMED_WEBM);
  const artifact = (name: string) => ({
    runId: 'run-1',
    familyId: 'family-1',
    path: `artifacts/${name}`,
    purpose: 'video',
    source: 'task-artifact' as const,
  });
  const check = async (durationMs?: number) => {
    await writeFile(path.join(dir, 'run.webm.timeline.json'), JSON.stringify({ durationMs }));
    const [checked] = await checkVisualIntegrity(
      [{ role: 'eval-video', source: 'eval-run', artifact: artifact('run.webm') }],
      {
        artifacts: [artifact('run.webm'), artifact('run.webm.timeline.json')],
        resolveFile: async (entry) => path.join(dir, path.basename(entry.path)),
        ffprobe: '/nonexistent/ffprobe',
      },
    );
    assert.equal(isEvalVisualIntegrity(checked.visualIntegrity), true);
    return checked.visualIntegrity?.reasons ?? checked.visualIntegrity?.status;
  };
  assert.equal(await check(1600), 'valid');
  assert.deepEqual(await check(300), ['sub_1s_clip']);
  assert.deepEqual(await check(-1), ['unreadable_media']);
  assert.deepEqual(await check(), ['unreadable_media']);
});

test('measures a streamed video from its frames', async (t) => {
  if (spawnSync('ffprobe', ['-version']).error) return t.skip('ffprobe is not installed');
  const { rejected, evidence } = await capture(t, { 'run.webm': STREAMED_WEBM });
  assert.deepEqual(rejected, { 'run.webm': 'sub_1s_clip' });
  const durationMs = evidence.rejectedVisualEvidence?.[0]?.visualIntegrity?.durationMs ?? 0;
  assert.ok(durationMs >= 200 && durationMs <= 300, String(durationMs));
});

interface PngHeader {
  width: number;
  height: number;
  depth: number;
  colorType: number;
  interlace?: number;
}

/** A PNG with the given header and that many bytes of decompressed pixel data. */
function png(header: PngHeader, pixelBytes: number): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, Buffer.from(type), body, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(header.width);
  ihdr.writeUInt32BE(header.height, 4);
  ihdr.set([header.depth, header.colorType, 0, 0, header.interlace ?? 0], 8);
  return Buffer.concat([
    VALID_PNG.subarray(0, 8),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(pixelBytes))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('reads past the framing of an image', async () => {
  const readable = async (bytes: Buffer) => (await probeImageBytes(bytes)).readable;
  const damaged = (bytes: Buffer, at: number) => {
    const copy = Buffer.from(bytes);
    copy[at] ^= 0xff;
    return copy;
  };
  assert.equal(await readable(VALID_PNG), true);
  assert.equal(await readable(damaged(VALID_PNG, VALID_PNG.indexOf('IDAT') + 9)), false);
  // The header claims three pixels per row; the data holds one.
  const widened = Buffer.from(VALID_PNG);
  widened[19] = 3;
  assert.equal(await readable(widened), false);
  assert.equal(await readable(png({ width: 5, height: 3, depth: 1, colorType: 0 }, 6)), true);
  assert.equal(await readable(png({ width: 5, height: 3, depth: 8, colorType: 2 }, 48)), true);
  assert.equal(await readable(png({ width: 5, height: 3, depth: 8, colorType: 2 }, 47)), false);
  assert.equal(await readable(png({ width: 5, height: 3, depth: 4, colorType: 2 }, 27)), false);
  // Adam7 at 5x3: passes of 1x1, 1x1, 0 rows, 2x1, 3x1, 2x2 and 5x1 pixels.
  const interlaced = { width: 5, height: 3, depth: 8, colorType: 2, interlace: 1 };
  assert.equal(await readable(png(interlaced, 52)), true);
  assert.equal(await readable(png(interlaced, 48)), false);
  assert.equal(await readable(VALID_JPEG), true);
  assert.equal(await readable(VALID_JPEG.subarray(0, -2)), false);
  // A photo cut short can still hold the end marker of its embedded thumbnail.
  const thumbnail = Buffer.from([0xff, 0xe1, 0, 6, 0xff, 0xd8, 0xff, 0xd9]);
  const photo = Buffer.concat([VALID_JPEG.subarray(0, 2), thumbnail, VALID_JPEG.subarray(2)]);
  assert.equal(await readable(photo), true);
  assert.equal(await readable(photo.subarray(0, -2)), false);
  assert.equal(await readable(VALID_WEBP), true);
  assert.equal(await readable(damaged(VALID_WEBP, 23)), false);
  assert.equal(await readable(Buffer.from('<svg xmlns="x"><path/></svg>\n')), true);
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
});

test('rejects media of a run that lost its connection', async (t) => {
  const { valid, rejected } = await capture(t, {
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': { status: 'fail', error: 'Connection timed out' },
    'recipe-after/seen.png': VALID_PNG,
    'recipe-after/observation.json': { status: 'fail', error: 'Connection timed out' },
    'recipe-after/steps.json': [{ ok: true, screenshot: 'seen.png' }],
    'recipe-fixed-proof/screens/early.png': VALID_PNG,
    'recipe-fixed-proof/screens/late.png': VALID_PNG,
    'recipe-fixed-proof/steps.json': [
      { id: 'open', ok: true, screenshot: 'screens/early.png' },
      { id: 'tap', ok: false, error: 'Connection timed out', screenshot: 'screens/late.png' },
    ],
  });
  assert.deepEqual(valid, { 'recipe-fixed-proof/screens/early.png': 'valid' });
  assert.deepEqual(rejected, {
    'recipe-after/seen.png': 'timeout_or_error_frame',
    'recipe-baseline-run/still.png': 'timeout_or_error_frame',
    'recipe-fixed-proof/screens/late.png': 'timeout_or_error_frame',
  });
});

test('an observation about one file does not speak for another', async (t) => {
  const lost = 'Connection timed out';
  const { valid, rejected } = await capture(t, {
    'recipe-runs/named/early.png': VALID_PNG,
    'recipe-runs/named/late.png': VALID_PNG,
    'recipe-runs/named/observation.json': { screenshot: 'late.png', error: lost },
    'recipe-runs/named/steps.json': [{ ok: true, screenshot: 'early.png' }],
    'recipe-runs/listed/early.png': VALID_PNG,
    'recipe-runs/listed/late.png': VALID_PNG,
    'recipe-runs/listed/observation.json': [{ screenshot: 'late.png', screen: 'LockScreen' }],
    // Neither prose nor the capture tool's temporary path is about another file.
    'recipe-runs/prose/still.png': VALID_PNG,
    'recipe-runs/prose/observation.json': { error: `${lost} saving still.png` },
    'recipe-runs/temporary/still.png': VALID_PNG,
    'recipe-runs/temporary/observation.json': { screenshot: '/tmp/cap/still.png', error: lost },
  });
  assert.deepEqual(valid, {
    'recipe-runs/listed/early.png': 'valid',
    'recipe-runs/named/early.png': 'valid',
  });
  assert.deepEqual(rejected, {
    'recipe-runs/listed/late.png': 'lock_screen_only',
    'recipe-runs/named/late.png': 'timeout_or_error_frame',
    'recipe-runs/prose/still.png': 'timeout_or_error_frame',
    'recipe-runs/temporary/still.png': 'timeout_or_error_frame',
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
    // The step that took the still passed, yet the only screen anyone saw was locked.
    'recipe-runs/owned/a.png': VALID_PNG,
    'recipe-runs/owned/observation.json': { screen: 'LockScreen' },
    'recipe-runs/owned/steps.json': [{ ok: true, screenshot: 'a.png' }],
    'recipe-runs/open/a.png': VALID_PNG,
    'recipe-runs/open/observation.json': { deviceState: 'unlocked' },
    'recipe-runs/passed/a.png': VALID_PNG,
    'recipe-runs/passed/observation.json': { screen: 'Lock screen dismissed' },
    'recipe-runs/told/a.png': VALID_PNG,
    'recipe-runs/told/result.json': { status: 'pass', summary: 'Stuck on the lock screen' },
    'recipe-runs/unlocked/a.png': VALID_PNG,
    'recipe-runs/unlocked/steps.json': [
      { ok: true, screen: { name: 'LockScreen' } },
      { ok: true, screen: { name: 'Home' }, note: 'no longer stuck on the lock screen' },
    ],
  });
  assert.deepEqual(valid, {
    'recipe-runs/open/a.png': 'valid',
    'recipe-runs/passed/a.png': 'valid',
    'recipe-runs/unlocked/a.png': 'valid',
  });
  assert.deepEqual(rejected, {
    'recipe-runs/locked/a.png': 'lock_screen_only',
    'recipe-runs/owned/a.png': 'lock_screen_only',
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

test('reads a serialized error as one crash', async (t) => {
  const baseline = (error: object) => ({
    'diff.txt': PATCH,
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': { status: 'fail', error },
  });
  const missing = { name: 'ReferenceError', message: 'toSafeFeeAmount is not defined' };
  assert.deepEqual((await capture(t, baseline(missing))).rejected, {
    'recipe-baseline-run/still.png': 'dirty_baseline',
  });
  const assertion = { name: 'AssertionError', message: 'expected toSafeFeeAmount to be shown' };
  assert.deepEqual((await capture(t, baseline(assertion))).rejected, {});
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

test('an assertion that uses a patched name as a word is not a crash', async (t) => {
  const stillAndResult = (error: string) => ({
    'diff.txt': 'diff --git a/a.ts b/a.ts\n@@ -0,0 +1 @@\n+export const balance = readRow();\n',
    'recipe-baseline-run/still.png': VALID_PNG,
    'recipe-baseline-run/result.json': { status: 'fail', error },
  });
  for (const error of [
    'Expected balance to be visible',
    'AssertionError: expected balance to be visible',
    'Error: no balance row\n    at openRow (/app/balance.ts:1:1)',
  ])
    assert.deepEqual((await capture(t, stillAndResult(error))).rejected, {}, error);
  const { rejected } = await capture(t, stillAndResult('ReferenceError: balance is not defined'));
  assert.deepEqual(rejected, { 'recipe-baseline-run/still.png': 'dirty_baseline' });
});

test('a patch declares only names its other lines do not already use', () => {
  assert.deepEqual([...newlyDeclaredSymbols(PATCH)], ['toSafeFeeAmount']);
});
