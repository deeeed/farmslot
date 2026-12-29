import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EvalBenchTrial } from '../src/contracts/eval-bench.js';
import {
  evalBenchArmText,
  evalBenchCostSaving,
  evalBenchReviewsText,
  evalBenchRollups,
  evalBenchVerdictText,
} from '../src/evals/bench-rollup.js';

function trial(overrides: Partial<EvalBenchTrial> = {}): EvalBenchTrial {
  return {
    runId: 'trial',
    sourceSha256: 'hash',
    dataset: 'bench',
    item: 'C01',
    problemType: 'fix-bug',
    area: 'Core',
    sizeClass: 'medium',
    model: 'Model',
    modelId: 'model',
    route: 'hosted',
    effort: 'high',
    reference: { repo: 'owner/repo', base: 'base', head: 'original', pr: 1 },
    verdict: 'ACCEPTABLE-ALT',
    verdictVsMerged: 'PARTIAL',
    mergeable: 'no: needs review',
    unscored: null,
    usage: {
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      reasoningTokens: 1,
      costUsd: 2,
      costNote: null,
      turns: 5,
      wallMinutes: 1,
    },
    original: null,
    ...overrides,
  };
}

test('rollup uses pre-review scores, keeps mergeability separate and charges unscored attempts', () => {
  const rows = evalBenchRollups([
    trial(),
    trial({ runId: 'second', mergeable: 'yes (nit)', item: 'C02' }),
    trial({ runId: 'cancel', unscored: 'policy-cancel', verdict: 'MATCHES-REF' }),
    trial({ runId: 'local', usage: { ...trial().usage, costUsd: null } }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].solved, 3);
  assert.equal(rows[0].scored, 3);
  assert.equal(rows[0].mergeable, 1);
  assert.equal(rows[0].unscored, 1);
  assert.equal(rows[0].cases, 2);
  assert.equal(rows[0].costUsd, 6);
  assert.equal(rows[0].pricedTrials, 3);
  assert.equal(rows[0].turns, 20);
});

test('review trials count their findings beside the verdict, and no other row shows any', () => {
  const review = (runId: string, findings: number) =>
    trial({
      runId,
      problemType: 'review',
      reviewOutput: { sha256: 'a'.repeat(64), findings, severities: { major: findings } },
    });
  const rows = evalBenchRollups([review('one', 2), review('two', 1), trial()]);
  assert.deepEqual(rows.map(evalBenchReviewsText), [null, '3 findings in 2 reviews']);
  const checklists = ['strict.md', 'quick.md'].map((checklist, index) => ({
    ...review(checklist, index + 1),
    checklist,
  }));
  for (const groupBy of ['model', 'harness-model'] as const)
    assert.deepEqual(
      evalBenchRollups(checklists, { groupBy }).map((row) => [
        evalBenchArmText(row),
        evalBenchReviewsText(row),
      ]),
      [
        ['hosted · high · quick.md', '2 findings in 1 review'],
        ['hosted · high · strict.md', '1 finding in 1 review'],
      ],
    );
  assert.equal(evalBenchVerdictText(review('one', 2)), 'ACCEPTABLE-ALT · 2 findings · 2 major');
  assert.equal(evalBenchVerdictText(trial({ unscored: 'cancelled' })), 'Unscored: cancelled');
});

test('different routes and efforts stay separate and missing costs produce no saving', () => {
  assert.equal(
    evalBenchRollups([trial(), trial({ effort: 'low' }), trial({ route: 'local' })]).length,
    3,
  );
  assert.equal(evalBenchCostSaving(trial()), null);
  const original = {
    repo: 'owner/repo',
    head: 'original',
    runId: 'original-run',
    model: 'Original',
    scope: 'first-output',
    startedAt: '2026-01-01',
    completedAt: '2026-01-02',
    sourceSha256: 'hash',
    usage: { ...trial().usage, costUsd: 10 },
  };
  assert.equal(evalBenchCostSaving(trial({ original })), 0.8);
  assert.equal(
    evalBenchCostSaving(trial({ original, usage: { ...trial().usage, costUsd: null } })),
    null,
  );
});

test('rollup separates same model across harnesses in harness-model mode and merges in model mode', () => {
  const piStock = {
    id: 'pi-stock',
    runner: 'pi',
    label: 'Pi (Stock)',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: true,
      mcp: false,
      nativeChat: true,
    },
  };
  const piFarmslot = {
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
  };
  const trials = [
    trial({
      runId: 'run-stock',
      model: 'DeepSeek-V4.1-Flash',
      modelId: 'localsparks/deepseek-v4.1-flash',
      route: 'local',
      effort: 'medium',
      harnessProfile: piStock,
      verdict: 'PARTIAL',
    }),
    trial({
      runId: 'run-ext',
      model: 'DeepSeek-V4.1-Flash',
      modelId: 'localsparks/deepseek-v4.1-flash',
      route: 'local',
      effort: 'medium',
      harnessProfile: piFarmslot,
      verdict: 'MATCHES-REF',
    }),
  ];

  const byHarnessModel = evalBenchRollups(trials, { groupBy: 'harness-model' });
  assert.equal(byHarnessModel.length, 2);
  assert.deepEqual(
    byHarnessModel.map((row) => [row.harnessId, row.solved, row.scored]),
    [
      ['pi-farmslot-v1', 1, 1],
      ['pi-stock', 0, 1],
    ],
  );

  const byModel = evalBenchRollups(trials, { groupBy: 'model' });
  assert.equal(byModel.length, 1);
  assert.equal(byModel[0].harnessId, 'multiple');
  assert.equal(byModel[0].solved, 1);
  assert.equal(byModel[0].scored, 2);

  // Distinct extension versions under the same harness id stay separate in harness-model mode
  // and report mixed versions rather than the first receipt's version in model mode.
  const versionedTrials = [
    trial({
      runId: 'run-ext-v1',
      model: 'DeepSeek-V4.1-Flash',
      modelId: 'localsparks/deepseek-v4.1-flash',
      route: 'local',
      effort: 'medium',
      harnessProfile: piFarmslot,
    }),
    trial({
      runId: 'run-ext-v2',
      model: 'DeepSeek-V4.1-Flash',
      modelId: 'localsparks/deepseek-v4.1-flash',
      route: 'local',
      effort: 'medium',
      harnessProfile: { ...piFarmslot, extensionVersion: '1.1.0' },
    }),
  ];
  const byVersion = evalBenchRollups(versionedTrials, { groupBy: 'harness-model' });
  assert.equal(byVersion.length, 2);
  assert.deepEqual(
    byVersion.map((row) => row.harnessProfile?.extensionVersion),
    ['1.0.0', '1.1.0'],
  );
  const mergedVersions = evalBenchRollups(versionedTrials, { groupBy: 'model' });
  assert.equal(mergedVersions.length, 1);
  assert.equal(mergedVersions[0].harnessProfile, undefined);
  assert.match(mergedVersions[0].harnessLabel ?? '', /mixed versions/);
});

test('a rollup names its runner only while every trial shares it', () => {
  const runners = (...names: (string | undefined)[]) =>
    evalBenchRollups(
      names.map((runner, index) => trial({ runId: `r${index}`, runner })),
      { groupBy: 'model' },
    ).map((row) => row.runner);
  assert.deepEqual(runners('codex', 'codex'), ['codex']);
  assert.deepEqual(runners('codex', 'pi', 'codex'), [undefined]);
  assert.deepEqual(runners(undefined, 'pi'), [undefined]);
});
