import assert from 'node:assert/strict';
import test from 'node:test';

import { type EvidenceBlobRef, evidenceBundleId, type EvidenceClip } from '@farmslot/protocol';

import {
  buildEvidenceReviewBundle,
  type BuildEvidenceReviewBundleOptions,
  type EvidenceReviewGatePackage,
  evidenceReviewStillPaths,
  planEvidenceReviewCases,
  type RunEvidenceCriterion,
  type RunEvidenceFlowOccurrence,
  type RunEvidenceView,
} from '../src/evidence.js';

const MB = 1024 * 1024;
const image = (path: string) => ({ path, name: path, mediaType: 'image' as const });
const criterion = (
  id: string,
  verdict: string | null,
  extra: Partial<RunEvidenceCriterion> = {},
): RunEvidenceCriterion => ({
  id,
  text: `Criterion ${id}.`,
  kind: 'acceptance',
  verdict,
  verdictLabel: verdict ?? 'no verdict',
  cue: null,
  files: [],
  pair: null,
  traceIndexes: [],
  ...extra,
});

function view(criteria: RunEvidenceCriterion[]): RunEvidenceView {
  return {
    version: 1,
    run: { id: 'run-1', status: 'pass', endedAt: '2026-12-18T16:42:00.000Z' },
    summary: {
      proven: 0,
      weak: 0,
      failed: 0,
      'awaiting-review': 0,
      missing: 0,
      untestable: 0,
      unrecorded: 0,
      total: criteria.length,
    },
    criteria,
    steps: [0, 1].map((traceIndex) => ({
      traceIndex,
      nodeId: `node-${traceIndex}`,
      action: 'ui.wait_for',
      intent: `Step ${traceIndex}.`,
      ok: traceIndex === 0,
      proves: [],
      files: traceIndex ? [image('story.png')] : [],
      cue: null,
      atMs: traceIndex * 100,
    })),
    stepGroups: [],
    videos: [],
    errors: [],
    warnings: [],
  };
}

const gate: EvidenceReviewGatePackage = {
  task: { initialAsk: 'Keep both copies.' },
  repo: { name: 'pebble-labs/pebblenote', baseSha: '1'.repeat(40), headSha: '2'.repeat(40) },
  run: { recipe: 'Offline conflict', producer: 'test 1.0.0' },
  policy: { mode: 'clips', tier: 'org' },
};
const blob = (digit: string, bytes: number): EvidenceBlobRef => ({
  sha256: digit.repeat(64),
  mediaType: 'image/webp',
  bytes,
});
const clip = (digit: string, bytes: number): EvidenceClip => ({
  video: { sha256: digit.repeat(64), mediaType: 'video/mp4', bytes },
  startMs: 0,
  endMs: 1_000,
});
const options = (
  extra: Partial<BuildEvidenceReviewBundleOptions> = {},
): BuildEvidenceReviewBundleOptions => ({
  scrubber: {
    name: 'test',
    version: 1,
    scrub: (text) => ({
      text: text.replaceAll('sam', '[REDACTED:username]'),
      ...(text.includes('ghp_') ? { secret: 'token' } : {}),
    }),
  },
  stills: new Map([['story.png', blob('a', 10)]]),
  ...extra,
});

test('QA checks become the cases of their criterion, and a disagreeing parent stays visible', () => {
  const agreeing = planEvidenceReviewCases(
    view([
      criterion('AC-1', 'proven', { traceIndexes: [0] }),
      criterion('web', 'proven', { parentId: 'AC-1', traceIndexes: [0] }),
      criterion('AC-2', 'failed'),
    ]),
  );
  assert.deepEqual(
    [...agreeing].map(([id, cases]) => [id, cases.map((entry) => entry.id)]),
    [
      ['AC-1', ['web']],
      ['AC-2', ['AC-2']],
    ],
  );
  const bundle = buildEvidenceReviewBundle(
    view([criterion('AC-1', 'failed'), criterion('web', 'proven', { parentId: 'AC-1' })]),
    gate,
    options(),
  );
  assert.equal(bundle.criteria[0]!.verdict, 'failed');
  assert.deepEqual(bundle.criteria[0]!.counts, {
    proven: 1,
    failed: 1,
    missing: 0,
    scopeReview: 0,
  });
});

test('an unjudged or weak criterion is missing its proof, never proven', () => {
  const bundle = buildEvidenceReviewBundle(
    view([
      criterion('AC-1', 'awaiting-review'),
      criterion('AC-2', 'weak'),
      criterion('AC-3', null),
    ]),
    gate,
    options(),
  );
  for (const entry of bundle.criteria) {
    assert.equal(entry.verdict, 'missing');
    assert.ok(entry.cases[0]!.note, entry.id);
  }
});

test('the same run gives the same id, and the result cannot change', () => {
  const source = view([criterion('AC-1', 'failed', { traceIndexes: [0, 1] })]);
  const first = buildEvidenceReviewBundle(source, gate, options());
  assert.equal(
    evidenceBundleId(first),
    evidenceBundleId(buildEvidenceReviewBundle(structuredClone(source), gate, options())),
  );
  assert.deepEqual(
    first.criteria[0]!.cases[0]!.expectations.map(({ ok, traceIndex }) => [ok, traceIndex]),
    [
      [true, 0],
      [false, 1],
    ],
  );
  assert.deepEqual(first.story[1]!.stills, [blob('a', 10)]);
  assert.throws(() => Object.assign(first.repo, { name: 'a/b' }), TypeError);
});

test('names are redacted in text, while credentials, paths and gateways refuse the bundle', () => {
  const build = (text: string) =>
    buildEvidenceReviewBundle(view([criterion('AC-1', 'proven', { text })]), gate, options());
  assert.equal(
    build('sam opens http://localhost:3000/notes').criteria[0]!.text,
    '[REDACTED:username] opens [REDACTED:local-url]/notes',
  );
  for (const text of ['Use ghp_secret', 'See /Users/sam/notes', 'Call ws://localhost:7777/ws'])
    assert.throws(
      () => build(text),
      (error: Error & { code?: string }) =>
        error.code === 'EVIDENCE_BUNDLE_PRIVATE' && !error.message.includes(text),
    );
});

test('a proven case lists the step that proved it, not the try before it', () => {
  const occurrence = (traceIndex: number): RunEvidenceFlowOccurrence => ({
    recipeRunId: 'recorded-1',
    traceIndex,
    invocationId: null,
    status: traceIndex ? 'fail' : 'pass',
    decision: { case: null, next: null },
    claimIds: ['AC-1'],
    files: [],
    cue: null,
  });
  const source = view([
    criterion('AC-1', 'proven', {
      traceIndexes: [0],
      occurrences: [occurrence(1), occurrence(0)],
    }),
  ]);
  source.flow = {
    version: 1,
    recipeRunId: 'recorded-1',
    rootId: 'root',
    activeId: null,
    progress: { current: 2, completed: 2, total: 2, remaining: 0, qualification: 'exact' },
    nodes: [],
  };
  const bundle = buildEvidenceReviewBundle(source, gate, options());
  assert.deepEqual(
    bundle.criteria[0]!.cases[0]!.expectations.map((entry) => entry.traceIndex),
    [0],
  );
  // Renaming the run folder changes nothing a reviewer reads.
  assert.equal(bundle.run.id, 'recorded-1');
  source.run = { ...source.run!, id: 'run-1-copy' };
  assert.equal(
    evidenceBundleId(buildEvidenceReviewBundle(source, gate, options())),
    evidenceBundleId(bundle),
  );
});

test('ids are cleaned like any text, and a refusal never repeats one', () => {
  const build = (id: string) =>
    buildEvidenceReviewBundle(view([criterion(id, 'proven')]), gate, options());
  assert.equal(build('sam-1').criteria[0]!.id, '[REDACTED:username]-1');
  assert.throws(
    () => build('ghp_secret'),
    (error: Error & { code?: string }) =>
      error.code === 'EVIDENCE_BUNDLE_PRIVATE' && !error.message.includes('ghp_secret'),
  );
});

test('an unfinished run or an invalid package is never bundled', () => {
  const running = view([]);
  running.run = { id: 'run-1', status: 'running' };
  assert.throws(() => buildEvidenceReviewBundle(running, gate, options()), {
    code: 'EVIDENCE_RUN_UNFINISHED',
  });
  const invalid = { ...view([]), errors: ['Digest mismatch.'] };
  assert.throws(
    () => buildEvidenceReviewBundle(invalid, gate, options()),
    (error: Error & { code?: string }) =>
      error.code === 'EVIDENCE_PACKAGE_INVALID' && !error.message.includes('Digest mismatch'),
  );
});

test('over budget, clips go before stills, proven cases first, and each drop is noted', () => {
  const source = view(
    ['1', '2', '3'].map((id) =>
      criterion(`AC-${id}`, id === '1' ? 'failed' : 'proven', { files: [image(`${id}.png`)] }),
    ),
  );
  assert.deepEqual(evidenceReviewStillPaths(source), ['1.png', '2.png', '3.png', 'story.png']);
  const bundle = buildEvidenceReviewBundle(
    source,
    gate,
    options({
      stills: new Map([
        ['1.png', blob('1', 12 * MB)],
        ['2.png', blob('2', 12 * MB)],
        ['3.png', blob('3', 12 * MB)],
      ]),
      clips: new Map(
        ['1', '2', '3'].map((id) => [`AC-${id}\nAC-${id}`, clip(String(Number(id) + 3), 3 * MB)]),
      ),
    }),
  );
  const cases = bundle.criteria.map((entry) => entry.cases[0]!);
  // 36 MB of stills leaves room for one 3 MB clip: the failed case keeps it.
  assert.deepEqual(
    cases.map((entry) => [Boolean(entry.clip), entry.stills.length, entry.verdict]),
    [
      [true, 1, 'failed'],
      [false, 1, 'proven'],
      [false, 1, 'proven'],
    ],
  );
  assert.match(cases[2]!.note ?? '', /Clip left out: the bundle is over its 40\.0 MB limit/u);
});
