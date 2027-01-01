import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { parseBenchTrial, readEvalBench } from './bench-store.js';

const usage = { costUsd: 1, turns: 3 };
function fixture() {
  return {
    schema: 'bench-trial/1',
    runId: 'run',
    dataset: 'bench',
    task: {
      item: 'case',
      profile: 'fix-bug',
      area: 'Core',
      sizeClass: 'small',
      refRepo: 'owner/repo',
      refPr: 1,
    },
    arm: { model: 'Model', modelId: 'model', effort: 'high', route: 'hosted' },
    reference: { prereview: { base: 'base', head: 'head' } },
    outcome: {
      vsPrereview: { verdict: 'ACCEPTABLE-ALT', mergeable: 'no' },
      vsMerged: { verdict: 'PARTIAL' },
    },
    usage,
  };
}

test('original verdict never falls back to the merged score or leaks raw record fields', () => {
  const value = fixture();
  const result = parseBenchTrial({ ...value, safety: { credentialValues: ['private'] } }, 'hash');
  assert.equal(result.verdict, 'ACCEPTABLE-ALT');
  assert.equal(result.verdictVsMerged, 'PARTIAL');
  assert.equal(result.original, null);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(
    parseBenchTrial({ ...value, outcome: { vsMerged: { verdict: 'MATCHES-REF' } } }, 'hash')
      .verdict,
    null,
  );
  assert.throws(() => parseBenchTrial({ ...value, usage: { costUsd: -1 } }, 'hash'));
});

test('a review record carries its finding counts, and a malformed count is refused', () => {
  const value = fixture();
  const reviewOutput = { sha256: 'a'.repeat(64), findings: 2, severities: { major: 2 } };
  const record = (output: unknown) => ({
    ...value,
    outcome: { ...value.outcome, reviewOutput: output },
  });
  const parsed = parseBenchTrial(record({ ...reviewOutput, report: 'private' }), 'hash');
  assert.deepEqual(parsed.reviewOutput, reviewOutput);
  assert.equal('reviewOutput' in parseBenchTrial(value, 'hash'), false);
  const arm = { ...value.arm, template: 'strict.md' };
  const task = { ...value.task, profile: 'review' };
  assert.equal(parseBenchTrial({ ...value, arm, task }, 'hash').checklist, 'strict.md');
  assert.equal(parseBenchTrial({ ...value, arm }, 'hash').checklist, undefined);
  assert.throws(
    () => parseBenchTrial(record({ ...reviewOutput, findings: -1 }), 'hash'),
    /Invalid benchmark review output/,
  );
});

test('configured index reads actual records, refreshes edits and rejects escaping paths', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eval-bench-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'trial-records'));
  const row = { runId: 'run', file: 'trial-records/run.json' };
  const writeIndex = (file: string) =>
    writeFile(
      path.join(root, 'trial-records/index.json'),
      JSON.stringify({ schema: 'bench-trial-index/1', trials: [{ ...row, file }] }),
    );
  await writeIndex(row.file);
  const file = path.join(root, row.file);
  await writeFile(file, JSON.stringify(fixture()));
  const result = await readEvalBench(root);
  assert.equal(result.rollups[0].solved, 1);
  const skillOnly = {
    importProvenance: {
      importedFromRunId: 'run',
      importedAt: '',
      mode: 'seed',
      origin: { kind: 'skill-only', attemptId: 'a', repo: null, baseSha: null, headSha: null },
    },
  } satisfies Partial<Run>;
  await assert.rejects(
    readEvalBench(root, async () => skillOnly as Run),
    /skill-only run/,
  );
  // The cost a trial is compared with cannot come from one either.
  await writeFile(
    path.join(root, 'reference-usage.json'),
    JSON.stringify({
      schema: 'bench-reference-usage/1',
      originals: [
        {
          repo: 'owner/repo',
          head: 'head',
          runId: 'original-run',
          model: 'Original',
          scope: 'initial worker',
          startedAt: '2026-01-01T00:00:00Z',
          completedAt: '2026-01-01T01:00:00Z',
          sourceSha256: 'source-hash',
          usage: {},
        },
      ],
    }),
  );
  assert.equal((await readEvalBench(root)).trials[0]?.original?.runId, 'original-run');
  await assert.rejects(
    readEvalBench(root, async (id) => (id === 'original-run' ? (skillOnly as Run) : undefined)),
    /skill-only run/,
  );
  await writeFile(file, JSON.stringify({ ...fixture(), outcome: { unscored: 'policy-cancel' } }));
  assert.equal((await readEvalBench(root)).rollups[0].unscored, 1);
  await writeIndex('../outside.json');
  await assert.rejects(readEvalBench(root));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'eval-bench-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'record.json'), JSON.stringify(fixture()));
  await symlink(outside, path.join(root, 'outside'));
  await writeIndex('outside/record.json');
  await assert.rejects(readEvalBench(root));
});

test('original usage joins only the pinned repository/head and supplies measured saving inputs', () => {
  const receipt = {
    repo: 'owner/repo',
    head: 'head',
    runId: 'original-run',
    model: 'Original',
    scope: 'initial worker',
    startedAt: '2026-01-01T00:00:00Z',
    completedAt: '2026-01-01T01:00:00Z',
    sourceSha256: 'source-hash',
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      reasoningTokens: null,
      costUsd: 10,
      costNote: null,
      turns: 50,
      wallMinutes: 60,
    },
  };
  assert.equal(parseBenchTrial(fixture(), 'hash', [receipt]).original?.usage.costUsd, 10);
  assert.equal(
    parseBenchTrial(fixture(), 'hash', [{ ...receipt, head: 'later-merged-head' }]).original,
    null,
  );
  assert.throws(() => parseBenchTrial(fixture(), 'hash', [receipt, receipt]), /Ambiguous/);
});

test('missing and malformed sources do not expose root paths or private JSON fragments', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-private-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'trial-records'));
  const privateMarker = 'private-record-fixture';
  const hidden = (error: unknown) =>
    error instanceof Error &&
    !error.message.includes(root) &&
    !error.message.includes(privateMarker);
  await assert.rejects(readEvalBench(root), hidden);
  await writeFile(
    path.join(root, 'trial-records/index.json'),
    '{"private-record-fixture": invalid',
  );
  await assert.rejects(readEvalBench(root), hidden);
  await assert.rejects(readEvalBench(path.join(root, 'missing-directory')), hidden);
});

test('parseBenchTrial parses valid harnessProfile cleanly, strips extra fields, and rejects malformed ones', () => {
  const validProfile = {
    id: 'pi-farmslot-v1',
    runner: 'pi',
    label: 'Pi (Farmslot v1)',
    extensionVersion: '1.0.0',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: false,
      nativeChat: true,
    },
    secretLeak: 'do-not-expose',
  };
  const parsed = parseBenchTrial({ ...fixture(), harnessProfile: validProfile }, 'hash');
  assert.equal(parsed.harnessProfile?.id, 'pi-farmslot-v1');
  assert.equal(parsed.harnessProfile?.extensionVersion, '1.0.0');
  assert.equal(JSON.stringify(parsed).includes('do-not-expose'), false);

  const fromArm = parseBenchTrial(
    {
      ...fixture(),
      arm: { ...fixture().arm, runner: 'pi' },
    },
    'hash',
  );
  assert.equal(fromArm.runner, 'pi');
  assert.equal(fromArm.harnessProfile, undefined);

  assert.throws(
    () => parseBenchTrial({ ...fixture(), harnessProfile: { id: 'bad' } }, 'hash'),
    /Invalid benchmark harness profile/,
  );
});

test('rerun dimensions pass through when recorded and are refused when malformed', () => {
  const recorded = {
    waveId: 'wave-3',
    mmHarnessVersion: '1.4.0',
    skillsSha: 'a'.repeat(40),
    farmslotSha: 'b'.repeat(40),
    host: 'host-1',
    strictUnnudged: true,
    assertionsPassed: 4,
    assertionsTotal: 5,
    visualCount: 2,
    promptOrigin: 'verbatim-scrubbed',
    frictionCounts: { 'recipe-retry': 1 },
  };
  assert.deepEqual(
    { ...parseBenchTrial({ ...fixture(), ...recorded }, 'hash') },
    {
      ...parseBenchTrial(fixture(), 'hash'),
      ...recorded,
    },
  );
  // Older records carry none of them, or null.
  assert.equal('waveId' in parseBenchTrial({ ...fixture(), waveId: null }, 'hash'), false);
  for (const malformed of [
    { assertionsPassed: 6, assertionsTotal: 5 },
    { visualCount: -1 },
    { strictUnnudged: 'yes' },
    { promptOrigin: 'rewritten' },
    { frictionCounts: { retry: 1.5 } },
    { waveId: '' },
  ])
    assert.throws(
      () => parseBenchTrial({ ...fixture(), ...malformed }, 'hash'),
      /Invalid benchmark rerun dimensions/,
    );
});
