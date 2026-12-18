import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, afterEach, beforeEach } from 'node:test';

import type { ImprovementDiffPayload, LearningsDraftPayload, Run } from '@farmslot/protocol';
import { invalidateProjectVarsCache } from '@farmslot/slot-config';

import { farmslotRoot } from '../../fleet/state.js';
import { readFeedbackLedger } from '../../intelligence/feedback-ledger.js';
import { installCurationFixture } from '../../intelligence/learning-curation.test-support.js';
import {
  __setAntipatternDrafterForTest,
  __setLearningsClassifierForTest,
} from '../../intelligence/learnings-router.js';
import { retainRunFixture } from '../../run-engine/test-fixtures.js';
import { createRun, deleteRun, getRun, runRecordPath, updateRun } from '../../runs/store.js';

import {
  __setImprovementAnalyzerForTest,
  composeImprovementAnalysisContent,
  resumeInterruptedImprovementAnalyses,
  runProposeImprovement,
  triggerImprovementAnalysis,
} from './propose-improvement.js';

let resetCuration: () => void;
beforeEach(() => {
  resetCuration = installCurationFixture();
});
afterEach(() => resetCuration());

function createTempRunWithTask(learnings: string | null): { run: Run; taskDir: string } {
  const tmp = mkdtempSync(path.join(tmpdir(), 'farmslot-propose-test-'));
  const taskDir = path.join(tmp, 'tasks', 'PROJ-propose');
  mkdirSync(taskDir, { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  writeFileSync(taskFile, '# task\n', 'utf-8');
  if (learnings !== null) {
    const artifactsDir = path.join(taskDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(path.join(artifactsDir, 'learnings.md'), learnings, 'utf-8');
  }
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  });
  updateRun(run.id, { taskFile });
  return { run, taskDir: tmp };
}

async function cleanupProposeRun(runId: string, tmp: string): Promise<void> {
  updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
  await deleteRun(runId);
  rmSync(tmp, { recursive: true, force: true });
}

// MANUAL-000075: analyses now route learnings through the system/domain
// classifier first. Pin every entry to `system` so these tests keep asserting
// the analyzer contract deterministically, without an LLM.
__setLearningsClassifierForTest(async (entries) => entries.map(() => 'system' as const));
after(() => __setLearningsClassifierForTest(null));

test('runProposeImprovement throws when run has no taskFile', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-no-task`,
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });

  await assert.rejects(() => runProposeImprovement({ runId: run.id }, () => {}), /has no taskFile/);
});

test('runProposeImprovement throws when learnings.md is empty', async (t) => {
  const { run, taskDir } = createTempRunWithTask('   \n\n  ');
  t.after(() => cleanupProposeRun(run.id, taskDir));

  await assert.rejects(
    () => runProposeImprovement({ runId: run.id }, () => {}),
    /no learnings\.md content/,
  );
});

test('runProposeImprovement throws when run is not found', async () => {
  await assert.rejects(
    () => runProposeImprovement({ runId: 'does-not-exist' }, () => {}),
    /Run not found/,
  );
});

test('runProposeImprovement fires analyzer with composed rationale + learnings', async (t) => {
  const learnings = 'Worker discovered xcrun path drifts on macOS 15.';
  const { run, taskDir } = createTempRunWithTask(learnings);

  const captured: Array<{ runId: string; content: string }> = [];
  let resolveAnalyzer!: () => void;
  const analyzerDone = new Promise<void>((res) => {
    resolveAnalyzer = res;
  });
  __setImprovementAnalyzerForTest(async (runId, content) => {
    captured.push({ runId, content });
    resolveAnalyzer();
  });

  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  const result = await runProposeImprovement(
    { runId: run.id, rationale: 'Recipe missed the xcrun drift case.' },
    () => {},
  );
  assert.deepEqual(result, { ok: true });

  await analyzerDone;
  assert.equal(captured.length, 1, 'analyzer was never invoked');
  assert.equal(captured[0].runId, run.id);
  assert.match(captured[0].content, /## Human rationale\nRecipe missed the xcrun drift case\./);
  assert.match(
    captured[0].content,
    /## Worker learnings\nWorker discovered xcrun path drifts on macOS 15\./,
  );
});

function seedAnalyzingPlaceholder(runId: string, attempts: number | undefined): string {
  const decisionId = `imp-${runId}-test`;
  const run = getRun(runId)!;
  updateRun(runId, {
    decisions: [
      ...(run.decisions ?? []),
      {
        id: decisionId,
        type: 'improvement',
        title: 'Analyzing learnings…',
        description: 'test placeholder',
        actions: [],
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'improvement',
          learningContent: '',
          proposedChanges: [],
          rationale: '',
          sourceRunId: runId,
          project: 'example-mobile-farm',
          analysisStatus: 'analyzing',
          analysisStartedAt: new Date().toISOString(),
          ...(attempts !== undefined ? { analysisAttempts: attempts } : {}),
        },
      } as Run['decisions'][number],
    ],
  });
  return decisionId;
}

function improvementPayload(runId: string, decisionId: string): ImprovementDiffPayload {
  const decision = getRun(runId)!.decisions.find((d) => d.id === decisionId)!;
  return decision.payload as ImprovementDiffPayload;
}

test('resume re-runs an interrupted analysis on the same placeholder and persists the attempt bump', async (t) => {
  const { run, taskDir } = createTempRunWithTask('Interrupted-run learning bullet.');
  const decisionId = seedAnalyzingPlaceholder(run.id, 1);

  const captured: Array<{ runId: string; content: string; placeholderId?: string }> = [];
  let resolveAnalyzer!: () => void;
  const analyzerDone = new Promise<void>((res) => {
    resolveAnalyzer = res;
  });
  __setImprovementAnalyzerForTest(async (runId, content, placeholderId) => {
    captured.push({ runId, content, placeholderId });
    resolveAnalyzer();
  });
  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();
  await analyzerDone;

  assert.equal(captured.length, 1, 'analyzer was never invoked');
  assert.equal(captured[0].runId, run.id);
  assert.equal(captured[0].placeholderId, decisionId, 'must reuse the existing placeholder card');
  assert.match(captured[0].content, /Interrupted-run learning bullet\./);
  assert.equal(improvementPayload(run.id, decisionId).analysisAttempts, 2);
});

test('a resume records unroutable domain learning without creating duplicate gates', async (t) => {
  const { run, taskDir } = createTempRunWithTask('Product screens flake on slow seeds.');
  const decisionId = seedAnalyzingPlaceholder(run.id, 1);

  const { __setAntipatternDrafterForTest } = await import('../../intelligence/learnings-router.js');
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  // No canonical destination: record the drop, without a human gate.
  __setImprovementAnalyzerForTest(async () => {
    assert.fail('analyzer must not run when nothing classifies system');
  });
  t.after(async () => {
    __setLearningsClassifierForTest(async (entries) => entries.map(() => 'system' as const));
    __setAntipatternDrafterForTest(null);
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();
  // The routed no-system arm terminalizes the placeholder asynchronously; poll
  // the persisted decision instead of racing a fixed sleep.
  for (let i = 0; i < 100; i += 1) {
    if (improvementPayload(run.id, decisionId).analysisStatus === 'no-changes') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(improvementPayload(run.id, decisionId).analysisStatus, 'no-changes');

  const draftCards = () =>
    (getRun(run.id)?.decisions ?? []).filter((d) => d.type === 'engine_learnings_draft');
  assert.equal(draftCards().length, 0, 'a destination failure is recorded without a gate');

  // A second interrupted resume (crash loop) must not stack another card.
  const payload = improvementPayload(run.id, decisionId);
  payload.analysisStatus = 'analyzing';
  payload.analysisAttempts = 1;
  updateRun(run.id, { decisions: getRun(run.id)!.decisions });
  await resumeInterruptedImprovementAnalyses();
  for (let i = 0; i < 100; i += 1) {
    if (improvementPayload(run.id, decisionId).analysisStatus === 'no-changes') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(draftCards().length, 0, 'crash-loop resume must not create a dropped-entry card');
});

test('resume terminalizes a placeholder at the retry cap without re-running it', async (t) => {
  const { run, taskDir } = createTempRunWithTask('Learning that will not be re-analyzed.');
  const decisionId = seedAnalyzingPlaceholder(run.id, 2);

  __setImprovementAnalyzerForTest(async () => {
    assert.fail('analyzer must not run for a placeholder at the retry cap');
  });
  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();

  const payload = improvementPayload(run.id, decisionId);
  assert.equal(payload.analysisStatus, 'error');
  assert.match(payload.analysisError ?? '', /retry limit/);
  assert.equal(payload.analysisAttempts, 2, 'terminalization must preserve the attempt count');
});

test('resume treats a missing analysisAttempts as the first attempt (legacy placeholders)', async (t) => {
  const { run, taskDir } = createTempRunWithTask('Legacy placeholder learning.');
  const decisionId = seedAnalyzingPlaceholder(run.id, undefined);

  let resolveAnalyzer!: () => void;
  const analyzerDone = new Promise<void>((res) => {
    resolveAnalyzer = res;
  });
  __setImprovementAnalyzerForTest(async () => {
    resolveAnalyzer();
  });
  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();
  await analyzerDone;
  assert.equal(improvementPayload(run.id, decisionId).analysisAttempts, 2);
});

test('resume persists the attempt bump to disk before the analyzer starts', async (t) => {
  const { run, taskDir } = createTempRunWithTask('Durability learning bullet.');
  const decisionId = seedAnalyzingPlaceholder(run.id, 1);

  let attemptsOnDiskAtAnalyzerStart: number | undefined;
  let resolveAnalyzer!: () => void;
  const analyzerDone = new Promise<void>((res) => {
    resolveAnalyzer = res;
  });
  __setImprovementAnalyzerForTest(async (runId) => {
    const persisted = JSON.parse(readFileSync(runRecordPath(runId), 'utf-8')) as Run;
    const decision = persisted.decisions.find((d) => d.id === decisionId);
    attemptsOnDiskAtAnalyzerStart = (decision?.payload as ImprovementDiffPayload | undefined)
      ?.analysisAttempts;
    resolveAnalyzer();
  });
  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();
  await analyzerDone;

  assert.equal(
    attemptsOnDiskAtAnalyzerStart,
    2,
    'attempt bump must be durable on disk before analysis begins',
  );
});

test('a second resume while an analysis is in flight neither re-runs nor tombstones it', async (t) => {
  const { run, taskDir } = createTempRunWithTask('Idempotency learning bullet.');
  const decisionId = seedAnalyzingPlaceholder(run.id, 1);

  let invocations = 0;
  let releaseAnalyzer!: () => void;
  const analyzerGate = new Promise<void>((res) => {
    releaseAnalyzer = res;
  });
  let analyzerStarted!: () => void;
  const analyzerStartedGate = new Promise<void>((res) => {
    analyzerStarted = res;
  });
  __setImprovementAnalyzerForTest(async () => {
    invocations += 1;
    analyzerStarted();
    await analyzerGate;
  });
  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    releaseAnalyzer();
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();
  await analyzerStartedGate;
  // Second sweep while the first analysis is still in flight: the placeholder
  // is still `analyzing` with attempts=2, which without the in-flight guard
  // would be mistaken for a crash loop and tombstoned at the cap.
  await resumeInterruptedImprovementAnalyses();

  assert.equal(invocations, 1, 'in-flight analysis must not be re-run');
  assert.equal(
    improvementPayload(run.id, decisionId).analysisStatus,
    'analyzing',
    'in-flight analysis must not be tombstoned at the cap',
  );
});

test('resume terminalizes as no-content when learnings vanished', async (t) => {
  const { run, taskDir } = createTempRunWithTask(null);
  const decisionId = seedAnalyzingPlaceholder(run.id, 1);

  __setImprovementAnalyzerForTest(async () => {
    assert.fail('analyzer must not run without learnings content');
  });
  t.after(async () => {
    __setImprovementAnalyzerForTest(null);
    await cleanupProposeRun(run.id, taskDir);
  });

  await resumeInterruptedImprovementAnalyses();
  // The no-content terminal happens in the fire-and-forget tail; poll briefly.
  for (let i = 0; i < 50; i++) {
    if (improvementPayload(run.id, decisionId).analysisStatus !== 'analyzing') break;
    await new Promise((res) => setTimeout(res, 20));
  }
  const payload = improvementPayload(run.id, decisionId);
  assert.equal(payload.analysisStatus, 'no-content');
});

test('composeImprovementAnalysisContent omits rationale section when absent', () => {
  const out = composeImprovementAnalysisContent(undefined, 'bare learnings');
  assert.equal(out, '## Worker learnings\nbare learnings');

  const outBlank = composeImprovementAnalysisContent('   ', 'bare learnings');
  assert.equal(outBlank, '## Worker learnings\nbare learnings');
});

test('a retrospective stored without a payload still offers the derived human feedback for consumption', async (t) => {
  const { writeArtifact } = await import('../../family-observability/test-fixtures.js');
  const { unconsumedRetrospectiveFeedback } = await import('./propose-improvement.js');
  const base = mkdtempSync(path.join(tmpdir(), 'propose-payloadless-'));
  const taskDir = path.join(base, 'task');
  await writeArtifact(taskDir, 'TASK.md', '# task');
  await writeArtifact(
    taskDir,
    'artifacts/comments-triage.json',
    JSON.stringify([
      {
        comment_id: 77,
        author_login: 'reviewer-a',
        author_type: 'User',
        source_kind: 'human',
        body: 'late default',
        triage: 'REAL',
      },
    ]),
  );
  const ledgerDir = mkdtempSync(path.join(tmpdir(), 'propose-ledger-'));
  process.env.FARMSLOT_FEEDBACK_LEDGER = path.join(ledgerDir, 'ledger.json');
  const run = createRun({
    flowType: 'pr-complete',
    project: 'example-mobile-farm',
    ticketOrPr: 'MetaMask/metamask-mobile#34865',
  });
  updateRun(run.id, {
    taskFile: path.join(taskDir, 'TASK.md'),
    decisions: [
      {
        id: 'retro-legacy',
        type: 'retrospective',
        title: 'legacy',
        description: 'legacy',
        actions: [{ id: 'accept', label: 'Accept', style: 'primary' }],
        createdAt: new Date().toISOString(),
      },
    ],
  });
  t.after(async () => {
    delete process.env.FARMSLOT_FEEDBACK_LEDGER;
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    rmSync(base, { recursive: true, force: true });
    rmSync(ledgerDir, { recursive: true, force: true });
  });
  const candidates = await unconsumedRetrospectiveFeedback(getRun(run.id)!);
  assert.equal(candidates.length, 1);
  assert.equal(
    candidates[0]!.sourceKey,
    'github.com/metamask/metamask-mobile#34865:review-comment:77',
  );
});

for (const staging of ['removed', 'changed'] as const) {
  test(`improvement reads retained learnings when task staging is ${staging}`, async (t) => {
    const learning = '- Confirmed retained learning from the completed run.';
    const { run, taskDir } = createTempRunWithTask(learning);
    const current = getRun(run.id);
    assert(current?.taskFile);
    await retainRunFixture(current);
    if (staging === 'removed') {
      rmSync(path.dirname(current.taskFile), { recursive: true });
    } else {
      writeFileSync(
        path.join(path.dirname(current.taskFile), 'artifacts/learnings.md'),
        '- Changed staging belongs to later work.',
      );
    }
    let observed = '';
    let complete: (() => void) | undefined;
    const analyzed = new Promise<void>((resolve) => {
      complete = resolve;
    });
    __setImprovementAnalyzerForTest(async (_runId, content) => {
      observed = content;
      complete?.();
    });
    t.after(async () => {
      __setImprovementAnalyzerForTest(null);
      await cleanupProposeRun(run.id, taskDir);
    });
    assert.deepEqual(await runProposeImprovement({ runId: run.id }, () => {}), { ok: true });
    await analyzed;
    assert.match(observed, /Confirmed retained learning/);
    assert.doesNotMatch(observed, /Changed staging/);
  });
}

/** Root → middle → leaf pr-complete chain, each with its own learnings.md. */
function createLearningsFamily(files: [string, string, string]) {
  const [root, middle, leaf] = files.map((learnings) => createTempRunWithTask(learnings));
  updateRun(middle!.run.id, { parentRunId: root!.run.id, familyId: root!.run.id });
  updateRun(leaf!.run.id, { parentRunId: middle!.run.id, familyId: root!.run.id });
  return {
    root: root!.run.id,
    middle: middle!.run.id,
    leaf: leaf!.run.id,
    cleanup: async () => {
      for (const member of [leaf!, middle!, root!])
        await cleanupProposeRun(member.run.id, member.taskDir);
    },
  };
}

async function analyzeFamilyLeaf(leafId: string) {
  const classified: Array<{ section: string | null; text: string }> = [];
  __setLearningsClassifierForTest(async (entries) => {
    classified.push(...entries);
    return entries.map(() => 'system' as const);
  });
  let content = '';
  __setImprovementAnalyzerForTest(async (_runId, analyzed) => {
    content = analyzed;
  });
  try {
    await triggerImprovementAnalysis(leafId, getRun(leafId)!);
  } finally {
    __setLearningsClassifierForTest(async (entries) => entries.map(() => 'system' as const));
    __setImprovementAnalyzerForTest(null);
  }
  const card = getRun(leafId)!.decisions.find((d) => d.type === 'engine_learnings_draft');
  return { classified, content, card };
}

test('a family of Learnings v1 files routes each run as v1 under its own run heading', async (t) => {
  const family = createLearningsFamily([
    [
      '# Learnings v1',
      '',
      '- workflow: Root template skipped the seed step.',
      '- recipe-broken: Root recipe tapped a stale button.',
      '  recipe: recipes/root.json#tap-buy',
      '  failed: artifacts/recipe-run.log:12',
    ].join('\n'),
    '# Learnings v1\n\n- workflow: Middle round lost the reviewer ledger.',
    '# Learnings v1\n\n- workflow: Leaf delta needed a rebase step.',
  ]);
  t.after(family.cleanup);

  const { classified, content, card } = await analyzeFamilyLeaf(family.leaf);

  assert.deepEqual(classified, [], 'no v1 entry may fall back to the legacy classifier');
  const heading = (label: string, id: string) => `## ${label} (run ${id.slice(0, 8)})`;
  assert.ok(
    content.includes(
      `${heading('Original fix-bug learnings', family.root)}\n- workflow: Root template skipped the seed step.`,
    ),
    content,
  );
  assert.ok(
    content.includes(
      `${heading('Earlier reviewer round', family.middle)}\n- workflow: Middle round lost the reviewer ledger.`,
    ),
    content,
  );
  assert.ok(
    content.includes(
      `${heading('Reviewer-driven delta', family.leaf)}\n- workflow: Leaf delta needed a rebase step.`,
    ),
    content,
  );
  assert.doesNotMatch(content, /stale button/, 'a recipe lesson is not a system improvement');
  const holds = (card?.payload as { holds?: Array<{ entry: string; reason: string }> })?.holds;
  assert.deepEqual(
    holds?.map((hold) => hold.reason),
    ['A recipe lesson goes to the recipe library owner, not the review rules'],
  );
  assert.match(holds![0]!.entry, /^- recipe-broken: Root recipe tapped a stale button\./);
});

test('a legacy pre-v1 file in a v1 family still goes through the classifier', async (t) => {
  const family = createLearningsFamily([
    '- Root run saw the seed step time out.',
    '',
    '# Learnings v1\n\n- workflow: Leaf delta needed a rebase step.',
  ]);
  t.after(family.cleanup);

  const { classified, content } = await analyzeFamilyLeaf(family.leaf);

  const rootHeading = `Original fix-bug learnings (run ${family.root.slice(0, 8)})`;
  assert.deepEqual(classified, [
    { section: rootHeading, text: '- Root run saw the seed step time out.' },
  ]);
  assert.ok(
    content.includes(`## ${rootHeading}\n\n- Root run saw the seed step time out.`),
    content,
  );
  assert.ok(
    content.includes(
      `## Reviewer-driven delta (run ${family.leaf.slice(0, 8)})\n- workflow: Leaf delta needed a rebase step.`,
    ),
    content,
  );
});

test("each v1 file is curated with its source run and that run's domain library", async (t) => {
  const project = `.propose-improvement-test-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  mkdirSync(projectDir, { recursive: true });
  const library = (name: string) => ({
    repo: `git@example.com:org/${name}-rules.git`,
    path: 'review/antipatterns.md',
  });
  writeFileSync(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      vars: {
        knowledge_destination: {
          by_domain: { checkout: library('checkout'), payments: library('payments') },
        },
      },
    }),
  );
  invalidateProjectVarsCache(project);
  const ledgerDir = mkdtempSync(path.join(tmpdir(), 'propose-family-ledger-'));
  process.env.FARMSLOT_FEEDBACK_LEDGER = path.join(ledgerDir, 'ledger.json');
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map((_entry, index) => ({
      id: `family-lesson-${index + 1}`,
      symptom: 'An amount reached the validator unchecked',
      cause: 'The hook skipped the check',
      action: 'Check the amount first',
    })),
  );
  const lesson = (text: string) =>
    [
      '# Learnings v1',
      '',
      `- add: ${text}`,
      '  evidence: example-app src/amount.ts:12',
      '  examined: antipatterns.md#existing-rules',
      '  confirmation: run 0123456789abcdef artifacts/review-result.json:1',
    ].join('\n');
  const family = createLearningsFamily([
    lesson('Checkout amounts skip the validator.'),
    '',
    lesson('Payment amounts skip the validator.'),
  ]);
  // A follow-up does not inherit its root's domain.
  updateRun(family.root, { project, domain: 'checkout' });
  updateRun(family.middle, { project });
  updateRun(family.leaf, { project, domain: 'payments' });
  t.after(async () => {
    delete process.env.FARMSLOT_FEEDBACK_LEDGER;
    __setAntipatternDrafterForTest(null);
    await family.cleanup();
    rmSync(projectDir, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
    rmSync(ledgerDir, { recursive: true, force: true });
  });

  const { classified, card } = await analyzeFamilyLeaf(family.leaf);

  assert.deepEqual(classified, []);
  const receipts = (await readFeedbackLedger()).curations ?? [];
  assert.deepEqual(
    receipts.map((row) => [row.runId, row.destination, row.outcome]),
    [
      [family.root, 'git@example.com:org/checkout-rules.git:review/antipatterns.md', 'keep'],
      [family.leaf, 'git@example.com:org/payments-rules.git:review/antipatterns.md', 'keep'],
    ],
  );
  const payload = card?.payload as LearningsDraftPayload | undefined;
  assert.equal(payload?.destination?.repo, 'git@example.com:org/checkout-rules.git');
  assert.deepEqual(
    payload?.drafts.map((draft) => [draft.targetRepo, draft.sourceEntry.split('\n')[0]]),
    [['git@example.com:org/checkout-rules.git', '- add: Checkout amounts skip the validator.']],
  );
  assert.deepEqual(
    payload?.holds.map((hold) => [hold.entry.split('\n')[0], hold.reason]),
    [
      [
        '- add: Payment amounts skip the validator.',
        "Drafted for git@example.com:org/payments-rules.git review/antipatterns.md, not this card's library; land it there",
      ],
    ],
  );
});
