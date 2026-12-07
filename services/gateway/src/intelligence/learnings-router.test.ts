import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import type { LearningsDraftPayload } from '@farmslot/protocol';
import { invalidateProjectVarsCache } from '@farmslot/slot-config';

import { farmslotRoot } from '../fleet/state.js';
import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';

import { feedbackLedgerPath, readFeedbackLedger } from './feedback-ledger.js';
import { setLearningEvaluatorForTest } from './learning-curation.js';
import {
  curationFixture,
  installCurationFixture,
  keptCuration,
} from './learning-curation.test-support.js';
import { setLearningContextLoaderForTest } from './learning-curation-context.js';
import {
  __setAntipatternDrafterForTest,
  __setLearningsClassifierForTest,
  appendProcessedReceipt,
  classifyLearningsEntries,
  emitLearningsDraftDecision,
  knowledgeDestinationFromConfig,
  learningEntryKey,
  recordLearningsDraftLanded,
  routeLearnings,
  splitLearningsEntries,
} from './learnings-router.js';

let resetCuration: () => void;
beforeEach(() => {
  resetCuration = installCurationFixture();
});
afterEach(() => resetCuration());

const TEST_PROJECT = `.learnings-router-test-${process.pid}`;
const TEST_PROJECT_DIR = path.join(farmslotRoot(), 'projects', TEST_PROJECT);

const TEST_LIBRARY_REPO = 'git@github.com:example/recipe-library.git';

function setupProject(options: { repoKey?: string } = {}): void {
  mkdirSync(TEST_PROJECT_DIR, { recursive: true });
  // The destination is the library the static reviewer already consumes.
  const config = options.repoKey
    ? {
        name: TEST_PROJECT,
        static_review: {
          support: {
            libraries: [{ name: options.repoKey, root: { env: 'LRN_TEST_LIBRARY_ROOT' } }],
          },
        },
        reference_repos: { [`${options.repoKey}_library`]: { repo_url: TEST_LIBRARY_REPO } },
      }
    : { name: TEST_PROJECT };
  writeFileSync(path.join(TEST_PROJECT_DIR, 'project.json'), `${JSON.stringify(config)}\n`);
  invalidateProjectVarsCache(TEST_PROJECT);
}

function teardownProject(): void {
  rmSync(TEST_PROJECT_DIR, { recursive: true, force: true });
  invalidateProjectVarsCache(TEST_PROJECT);
}

async function cleanupRun(runId: string): Promise<void> {
  updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
  await deleteRun(runId);
}

// Real mixed fixture shape from run 075eccd8 / TAT-3462: bold-lead bullets with
// continuation lines; the last one is the SYSTEM finding.
const MIXED_LEARNINGS = `# TAT-3462 — Learnings

- **\`Performance.getMetrics\` is not a retention measurement.** \`Nodes\` counts
  objects that are unreachable but not yet collected; forcing GC before each
  sample turned +454 nodes/cycle into +0.
- **The task template's recipe schema was stale.** It describes
  schema_version/pre_conditions/nodes, but mm-harness enforces recipe-v1.
`;

test('splitLearningsEntries handles bold-lead bullets, continuations, sections, and bare prose', () => {
  const entries = splitLearningsEntries(
    `# Heading\n\n## Original fix-bug learnings (run abc)\n- first bullet\n  continued line\n- second bullet\n\n## Reviewer comments summary\ntotal=3 real=1 fixed=1\n`,
  );
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.section, 'Original fix-bug learnings (run abc)');
  assert.equal(entries[0]?.text, '- first bullet\n  continued line');
  assert.equal(entries[1]?.text, '- second bullet');
  // Prose without bullets is preserved as an entry, never dropped.
  assert.equal(entries[2]?.section, 'Reviewer comments summary');
  assert.equal(entries[2]?.text, 'total=3 real=1 fixed=1');
});

test('heuristic system entries never reach the LLM classifier', async (t) => {
  const seen: string[] = [];
  __setLearningsClassifierForTest(async (entries) => {
    entries.forEach((entry) => seen.push(entry.text));
    return entries.map(() => 'domain' as const);
  });
  t.after(() => __setLearningsClassifierForTest(null));

  const buckets = await classifyLearningsEntries(splitLearningsEntries(MIXED_LEARNINGS));
  assert.equal(buckets.system.length, 1);
  assert.match(buckets.system[0]!.text, /recipe schema was stale/);
  assert.equal(buckets.domain.length, 1);
  assert.equal(seen.length, 1, 'only the non-heuristic entry consults the classifier');
});

test('classifier failure holds entries as unclassified instead of dropping or guessing', async (t) => {
  __setLearningsClassifierForTest(async () => {
    throw new Error('boom');
  });
  t.after(() => __setLearningsClassifierForTest(null));

  const buckets = await classifyLearningsEntries(
    splitLearningsEntries('- some ambiguous observation about timing\n'),
  );
  assert.equal(buckets.unclassified.length, 1);
  assert.equal(buckets.system.length + buckets.domain.length, 0);
});

test('AC1: a mixed fixture yields exactly one system arm and one domain draft — never both, never zero', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map(() => ({
      id: 'forced-gc-before-node-counts',
      symptom: 'node counts look like a leak',
      cause: 'uncollected garbage inflates Performance.getMetrics',
      action: 'force HeapProfiler.collectGarbage before each sample',
    })),
  );
  t.after(() => {
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
  });

  const routed = await routeLearnings(TEST_PROJECT, MIXED_LEARNINGS);
  assert.equal(routed.buckets.system.length, 1);
  assert.equal(routed.drafts.length, 1);
  assert.equal(routed.holds.length, 0);
  assert.ok(routed.systemContent);
  assert.match(routed.systemContent!, /recipe schema was stale/);
  assert.doesNotMatch(routed.systemContent!, /Performance\.getMetrics/);
  // Canonical routing: the draft targets the library the static reviewer consumes.
  assert.equal(routed.drafts[0]!.targetPath, 'review/antipatterns.md');
  assert.equal(routed.drafts[0]!.targetRepo, TEST_LIBRARY_REPO);
  assert.deepEqual(routed.destination, {
    repo: TEST_LIBRARY_REPO,
    path: 'review/antipatterns.md',
    library: 'testrepo',
    source: 'static_review',
  });
  assert.match(routed.drafts[0]!.sourceEntry, /Performance\.getMetrics/);
});

test('a domain entry with no configured destination is dropped without guessing a path', async (t) => {
  setupProject({});
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async () => {
    throw new Error('drafter must not run without a repo-key');
  });
  t.after(() => {
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
  });

  const routed = await routeLearnings(TEST_PROJECT, '- product screens flake on slow seeds\n');
  assert.equal(routed.drafts.length, 0);
  assert.equal(routed.drops?.length, 1);
  assert.match(routed.drops![0]!.reason, /No canonical/);
  assert.equal(routed.systemContent, null);
  assert.equal(routed.destination, null);
});

test('knowledge destination comes from config only: explicit vars win, static_review derives, nothing else guesses', () => {
  assert.deepEqual(
    knowledgeDestinationFromConfig({
      vars: {
        knowledge_destination: { repo: 'git@x:o/r.git', path: 'review/antipatterns.extension.md' },
      },
      static_review: { support: { libraries: [{ name: 'perps' }] } },
      reference_repos: { perps_library: { repo_url: 'git@x:o/lib.git' } },
    }),
    {
      repo: 'git@x:o/r.git',
      path: 'review/antipatterns.extension.md',
      source: 'vars.knowledge_destination',
    },
  );
  assert.deepEqual(
    knowledgeDestinationFromConfig({
      static_review: { support: { libraries: [{ name: 'perps' }] } },
      reference_repos: { perps_library: { repo_url: 'git@x:o/lib.git' } },
    }),
    {
      repo: 'git@x:o/lib.git',
      path: 'review/antipatterns.md',
      library: 'perps',
      source: 'static_review',
    },
  );
  // A library without a matching reference repo cannot be a destination.
  assert.equal(
    knowledgeDestinationFromConfig({
      static_review: { support: { libraries: [{ name: 'perps' }] } },
    }),
    null,
  );
  // A malformed explicit destination is rejected rather than falling back silently.
  assert.equal(
    knowledgeDestinationFromConfig({
      vars: { knowledge_destination: { repo: 'x' } },
      static_review: { support: { libraries: [{ name: 'perps' }] } },
      reference_repos: { perps_library: { repo_url: 'git@x:o/lib.git' } },
    }),
    null,
  );
});

test('an eligible draft that cannot be shaped faithfully remains an eligible hold', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map((_, index) =>
      index === 0 ? { id: 'INVALID SLUG!', symptom: 's', cause: 'c', action: 'a' } : null,
    ),
  );
  t.after(() => {
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
  });

  const routed = await routeLearnings(
    TEST_PROJECT,
    '- first domain lesson\n\n- second domain lesson\n',
  );
  assert.equal(routed.drafts.length, 0);
  assert.equal(routed.holds.length, 2);
});

test('AC5: emitting a draft appends exactly one processed.jsonl receipt per captured package', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  const inbox = mkdtempSync(path.join(tmpdir(), 'lrn-inbox-'));
  const ticket = 'LRN-42';
  mkdirSync(path.join(inbox, 'indexes', 'by-ticket'), { recursive: true });
  writeFileSync(
    path.join(inbox, 'indexes', 'by-ticket', `${ticket.toLowerCase()}.jsonl`),
    `${JSON.stringify({ packageId: 'pkg-0001', taskKey: 'lrn-42', ticket })}\n`,
  );
  process.env.FARMSLOT_LEARNINGS_INBOX = inbox;
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map(() => ({ id: 'slow-seed-flake', symptom: 's', cause: 'c', action: 'a' })),
  );
  const run = createRun({ flowType: 'dev', project: TEST_PROJECT, ticketOrPr: ticket });
  t.after(async () => {
    delete process.env.FARMSLOT_LEARNINGS_INBOX;
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
    await cleanupRun(run.id);
    rmSync(inbox, { recursive: true, force: true });
  });

  const routed = await routeLearnings(TEST_PROJECT, '- product screens flake on slow seeds\n');
  const firstDecision = await emitLearningsDraftDecision(run.id, routed);
  assert.ok(firstDecision);

  // Restart-recovery re-emission: while the first card is open, a second emit
  // must return the SAME card instead of stacking a duplicate.
  const duplicateEmit = await emitLearningsDraftDecision(run.id, routed);
  assert.equal(duplicateEmit, firstDecision);
  let decisions = (getRun(run.id)!.decisions ?? []).filter(
    (decision) => decision.type === 'engine_learnings_draft',
  );
  assert.equal(decisions.length, 1, 'open card must not be duplicated');

  // Dismissing re-arms emission; the receipt dedupe still holds package-wide.
  updateRun(run.id, {
    decisions: (getRun(run.id)!.decisions ?? []).map((decision) =>
      decision.id === firstDecision
        ? { ...decision, resolvedAt: new Date().toISOString(), resolvedAction: 'dismiss' }
        : decision,
    ),
  });
  const thirdDecision = await emitLearningsDraftDecision(run.id, routed);
  assert.ok(thirdDecision && thirdDecision !== firstDecision);

  const processed = await readFile(path.join(inbox, 'indexes', 'processed.jsonl'), 'utf-8');
  const lines = processed.split('\n').filter((line) => line.trim());
  assert.equal(lines.length, 1, 'receipt must be appended exactly once');
  const record = JSON.parse(lines[0]!);
  assert.equal(record.packageId, 'pkg-0001');
  assert.equal(record.outcome, 'proposal');
  assert.match(record.link, new RegExp(`run:${run.id}`));

  decisions = (getRun(run.id)!.decisions ?? []).filter(
    (decision) => decision.type === 'engine_learnings_draft',
  );
  assert.equal(decisions.length, 2);
  const firstPayload = decisions[0]!.payload as LearningsDraftPayload;
  const thirdPayload = decisions[1]!.payload as LearningsDraftPayload;
  assert.equal(firstPayload.receipt?.status, 'appended');
  assert.equal(thirdPayload.receipt?.status, 'already-processed');
  // Every route terminates at a human gate: record-as-landed or dismiss, no auto-merge arm.
  assert.deepEqual(
    decisions.map((decision) => decision.actions.map((action) => action.id)),
    [
      ['landed', 'dismiss'],
      ['landed', 'dismiss'],
    ],
  );
});

test('approval gating: "landed" binds the family feedback to the draft in the ledger, idempotently', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  const ledgerDir = mkdtempSync(path.join(tmpdir(), 'lrn-ledger-'));
  process.env.FARMSLOT_FEEDBACK_LEDGER = path.join(ledgerDir, 'feedback-ledger.json');
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map(() => ({ id: 'unknown-balance-as-zero', symptom: 's', cause: 'c', action: 'a' })),
  );
  const run = createRun({ flowType: 'pr-complete', project: TEST_PROJECT, ticketOrPr: 'o/r#7' });
  t.after(async () => {
    delete process.env.FARMSLOT_FEEDBACK_LEDGER;
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
    await cleanupRun(run.id);
    rmSync(ledgerDir, { recursive: true, force: true });
  });

  const candidate = {
    id: 'cand-1',
    sourceKey: 'github.com/o/r#7:review-comment:11',
    provider: 'github' as const,
    repository: 'o/r',
    prNumber: 7,
    kind: 'review-comment' as const,
    revision: 'rev-a',
    bodyRevision: 'body-a',
    authorKind: 'human' as const,
    resolution: { state: 'open' as const },
    runIds: ['other-run'],
    familyChangeRunIds: [],
    attribution: { kind: 'unknown' as const, note: 'n' },
    sources: ['comments-triage' as const],
  };
  const routed = await routeLearnings(TEST_PROJECT, '- unknown balance rendered as zero\n');
  const decisionId = await emitLearningsDraftDecision(run.id, routed, {
    feedbackCandidates: [candidate],
  });
  assert.ok(decisionId);
  const decision = getRun(run.id)!.decisions.find((entry) => entry.id === decisionId)!;
  assert.equal(decision.actions[0]?.id, 'landed');

  const added = await recordLearningsDraftLanded(run, decision);
  // One candidate consumption plus the landed lesson itself.
  assert.equal(added.length, 2);
  assert.equal(added[0]!.rule, 'unknown-balance-as-zero');
  assert.equal(added[1]!.sourceKey.startsWith('learning:'), true);
  // A card with several drafts still records one consumption per candidate,
  // naming the card's drafts rather than binding every draft to every comment.
  const basePayload = decision.payload as LearningsDraftPayload;
  const multi = {
    ...decision,
    id: 'multi',
    payload: {
      ...basePayload,
      drafts: [...basePayload.drafts, { ...basePayload.drafts[0]!, id: 'second-draft' }],
    } as LearningsDraftPayload,
  };
  const multiAdded = await recordLearningsDraftLanded(run, multi);
  // The candidate consumption under the combined rule, plus the new second lesson.
  assert.equal(multiAdded.length, 2);
  assert.equal(multiAdded[0]!.rule, 'unknown-balance-as-zero, second-draft');
  assert.equal(added[0]!.destination, `${TEST_LIBRARY_REPO}:review/antipatterns.md`);
  assert.equal(added[0]!.sourceKey, candidate.sourceKey);
  assert.deepEqual(added[0]!.runIds, [run.id, 'other-run']);
  // A retried approval records nothing new.
  assert.equal((await recordLearningsDraftLanded(run, decision)).length, 0);
  const ledger = await readFeedbackLedger(feedbackLedgerPath());
  // Two candidate consumptions (one per card) plus the landed lesson entries themselves.
  assert.equal(
    ledger.entries.filter((entry) => !entry.sourceKey.startsWith('learning:')).length,
    2,
  );
  assert.equal(ledger.entries.filter((entry) => entry.sourceKey.startsWith('learning:')).length, 2);
  // Re-analysing the same learnings drops the landed lesson instead of drafting it again.
  const again = await routeLearnings(TEST_PROJECT, '- unknown balance rendered as zero\n');
  assert.equal(again.drafts.length, 0);
  assert.equal(again.drops?.length, 1);
  // The drop names the existing consumption of that lesson.
  assert.match(again.drops![0]!.reason, /Already recorded in .*unknown-balance-as-zero/);
  // The same lesson text for a project whose library is a different repo is not held.
  writeFileSync(
    path.join(TEST_PROJECT_DIR, 'project.json'),
    `${JSON.stringify({
      name: TEST_PROJECT,
      vars: {
        knowledge_destination: {
          repo: 'git@github.com:example/other-library.git',
          path: 'review/antipatterns.md',
        },
      },
    })}\n`,
  );
  invalidateProjectVarsCache(TEST_PROJECT);
  const elsewhere = await routeLearnings(TEST_PROJECT, '- unknown balance rendered as zero\n');
  assert.equal(elsewhere.drafts.length, 1);
  assert.equal(elsewhere.holds.length, 0);
});

test('a dropped entry with no destination creates no human card', async (t) => {
  setupProject({});
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  const run = createRun({ flowType: 'dev', project: TEST_PROJECT, ticketOrPr: 'LRN-9' });
  t.after(async () => {
    __setLearningsClassifierForTest(null);
    teardownProject();
    await cleanupRun(run.id);
  });
  const routed = await routeLearnings(TEST_PROJECT, '- some domain lesson\n');
  assert.equal(await emitLearningsDraftDecision(run.id, routed), null);
  assert.equal(routed.drops?.length, 1);
});

test('concurrent receipt appends stay exactly-once under the inbox lock', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  const inbox = mkdtempSync(path.join(tmpdir(), 'lrn-inbox-race-'));
  const ticket = 'LRN-77';
  mkdirSync(path.join(inbox, 'indexes', 'by-ticket'), { recursive: true });
  writeFileSync(
    path.join(inbox, 'indexes', 'by-ticket', `${ticket.toLowerCase()}.jsonl`),
    `${JSON.stringify({ packageId: 'pkg-race', taskKey: 'lrn-77', ticket })}\n`,
  );
  process.env.FARMSLOT_LEARNINGS_INBOX = inbox;
  const run = createRun({ flowType: 'dev', project: TEST_PROJECT, ticketOrPr: ticket });
  t.after(async () => {
    delete process.env.FARMSLOT_LEARNINGS_INBOX;
    teardownProject();
    await cleanupRun(run.id);
    rmSync(inbox, { recursive: true, force: true });
  });

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) => appendProcessedReceipt(run, `dec-${index}`)),
  );
  const appended = results.filter((receipt) => receipt.status === 'appended');
  const deduped = results.filter((receipt) => receipt.status === 'already-processed');
  assert.equal(appended.length, 1, 'exactly one concurrent caller may append');
  assert.equal(deduped.length, 4);
  const processed = await readFile(path.join(inbox, 'indexes', 'processed.jsonl'), 'utf-8');
  assert.equal(processed.split('\n').filter((line) => line.trim()).length, 1);
});

test('a stale inbox lock from a crashed holder is taken over instead of blocking receipts', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  const inbox = mkdtempSync(path.join(tmpdir(), 'lrn-inbox-stale-'));
  const ticket = 'LRN-88';
  mkdirSync(path.join(inbox, 'indexes', 'by-ticket'), { recursive: true });
  writeFileSync(
    path.join(inbox, 'indexes', 'by-ticket', `${ticket.toLowerCase()}.jsonl`),
    `${JSON.stringify({ packageId: 'pkg-stale', taskKey: 'lrn-88', ticket })}\n`,
  );
  // Simulate a crashed holder: lock directory whose mtime is minutes old.
  const lockDir = path.join(inbox, 'indexes', '.processed.jsonl.lock');
  mkdirSync(lockDir, { recursive: true });
  const oldTime = new Date(Date.now() - 5 * 60_000);
  utimesSync(lockDir, oldTime, oldTime);
  process.env.FARMSLOT_LEARNINGS_INBOX = inbox;
  const run = createRun({ flowType: 'dev', project: TEST_PROJECT, ticketOrPr: ticket });
  t.after(async () => {
    delete process.env.FARMSLOT_LEARNINGS_INBOX;
    teardownProject();
    await cleanupRun(run.id);
    rmSync(inbox, { recursive: true, force: true });
  });

  const receipt = await appendProcessedReceipt(run, 'dec-stale');
  assert.equal(receipt.status, 'appended');
});

test('"- None" and "Nothing new." are not lessons', () => {
  for (const blob of ['- None\n', '# Learnings\n\n- None.\n', 'Nothing new.\n', '* nothing new\n'])
    assert.deepEqual(splitLearningsEntries(blob), [], blob);
  assert.deepEqual(
    splitLearningsEntries(
      '## Earlier reviewer round (run abc)\n- None\n\n## Delta\n- real lesson\n',
    ).map((entry) => entry.text),
    ['- real lesson'],
  );
  assert.equal(splitLearningsEntries('- None of the retries recovered the slot\n').length, 1);
});

test('CRLF blobs and asterisk bullets split cleanly', () => {
  const entries = splitLearningsEntries('- unix bullet\r\n  continued\r\n\r\n* star bullet\r\n');
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.text, '- unix bullet\n  continued');
  assert.equal(entries[1]?.text, '* star bullet');
  assert.doesNotMatch(entries[0]!.text, /\r/);
});

test('no inbox configured yields an explicit skipped receipt, and nothing is dropped end-to-end', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  delete process.env.FARMSLOT_LEARNINGS_INBOX;
  __setLearningsClassifierForTest(async (entries) =>
    entries.map((entry) =>
      entry.text.includes('ambiguous') ? ('unclassified' as const) : ('domain' as const),
    ),
  );
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map(() => ({ id: 'seed-trap', symptom: 's', cause: 'c', action: 'a' })),
  );
  const run = createRun({ flowType: 'dev', project: TEST_PROJECT, ticketOrPr: 'LRN-43' });
  t.after(async () => {
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
    await cleanupRun(run.id);
  });

  const routed = await routeLearnings(
    TEST_PROJECT,
    '- a domain seeding trap\n\n- something ambiguous about timing\n',
  );
  // Conservation: every entry lands in exactly one bucket.
  assert.equal(routed.drafts.length + (routed.drops?.length ?? 0), 2);
  assert.equal(routed.drafts.length, 1);
  assert.equal(routed.drops?.length, 1);

  const decisionId = await emitLearningsDraftDecision(run.id, routed);
  assert.ok(decisionId);
  const payload = (getRun(run.id)!.decisions ?? []).find((d) => d.id === decisionId)!
    .payload as LearningsDraftPayload;
  assert.equal(payload.receipt?.status, 'skipped');
  assert.match(
    payload.receipt && 'reason' in payload.receipt ? payload.receipt.reason : '',
    /no learnings inbox configured/,
  );
});

test('F429: an uncorroborated worker entry cannot become a draft or human gate', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map(() => ({
      id: 'saved-order-leverage',
      symptom: 'Restored order leverage differs from a position',
      cause: 'Draft restoration wins over position leverage',
      action: 'Prefer the current position leverage',
    })),
  );
  t.after(() => {
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
  });
  setLearningContextLoaderForTest();
  // Real worker-authored entry from run 0063e61f. It supplies no accepted finding,
  // verified source location or recurrence; the worker claim alone is insufficient.
  const routed = await routeLearnings(
    TEST_PROJECT,
    '- A saved order draft is a fallback. An open position supplies the market leverage, including when positions arrive after the form restores.',
  );
  assert.equal(routed.drafts.length, 0, 'a valid draft shape is not evidence of eligibility');
  const run = createRun({
    flowType: 'fix-bug',
    project: TEST_PROJECT,
    ticketOrPr: 'UNCONFIRMED-LEARNING',
  });
  t.after(() => cleanupRun(run.id));
  assert.equal(await emitLearningsDraftDecision(run.id, routed), null);
});

for (const failure of ['transport', 'malformed'] as const)
  test(`provider ${failure} failure retries unchanged evidence, then reuses success`, async (t) => {
    setupProject({ repoKey: 'testrepo' });
    __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
    __setAntipatternDrafterForTest(async (entries) =>
      entries.map(() => ({
        id: 'retry-confirmed-learning',
        symptom: 'Wrong amount',
        cause: 'Missing check',
        action: 'Check amount',
      })),
    );
    const root = mkdtempSync(path.join(tmpdir(), 'curation-retry-'));
    const previous = process.env.FARMSLOT_FEEDBACK_LEDGER;
    process.env.FARMSLOT_FEEDBACK_LEDGER = path.join(root, 'ledger.json');
    t.after(() => {
      if (previous === undefined) delete process.env.FARMSLOT_FEEDBACK_LEDGER;
      else process.env.FARMSLOT_FEEDBACK_LEDGER = previous;
      __setLearningsClassifierForTest(null);
      __setAntipatternDrafterForTest(null);
      teardownProject();
      rmSync(root, { recursive: true, force: true });
    });
    let calls = 0;
    setLearningEvaluatorForTest(async (entries, context) => {
      if (++calls === 1) {
        if (failure === 'transport') throw new Error('503 cooling down');
        return entries.map(({ id }) => ({ id, outcome: 'keep' }));
      }
      return entries.map(({ id }) => ({ id, ...keptCuration(context) }));
    });
    const first = await routeLearnings(TEST_PROJECT, '- Confirmed recurring order failure', {
      runId: 'retry-run',
    });
    assert.equal(first.drafts.length, 0);
    const second = await routeLearnings(TEST_PROJECT, '- Confirmed recurring order failure', {
      runId: 'retry-run',
    });
    assert.equal(second.drafts.length, 1, 'recovering the provider must retry the same packet');
    assert.equal(calls, 2);
    const third = await routeLearnings(TEST_PROJECT, '- Confirmed recurring order failure', {
      runId: 'retry-run',
    });
    assert.equal(third.drafts.length, 1);
    assert.equal(calls, 2, 'a completed evaluation is reused');
    const receipts = (await readFeedbackLedger()).curations ?? [];
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0]?.retryable, true);
    assert.equal(receipts[1]?.outcome, 'keep');
  });

// ADR-026 Amendment 4: a v1 file routes by its kinds, and a lesson is decided by the run's
// records before the model sees it.
test('a checked (v1) lesson is gated by its own run, its rule results and its target', async (t) => {
  setupProject({ repoKey: 'testrepo' });
  // The project maps evidence repos to clients; an unmapped repo's new rule goes to the shared file.
  writeFileSync(
    path.join(TEST_PROJECT_DIR, 'project.json'),
    `${JSON.stringify({
      name: TEST_PROJECT,
      vars: { knowledge_clients: { 'metamask-mobile': 'mobile' } },
      static_review: {
        support: { libraries: [{ name: 'testrepo', root: { env: 'LRN_TEST_LIBRARY_ROOT' } }] },
      },
      reference_repos: { testrepo_library: { repo_url: TEST_LIBRARY_REPO } },
    })}\n`,
  );
  invalidateProjectVarsCache(TEST_PROJECT);
  const root = mkdtempSync(path.join(tmpdir(), 'learnings-v1-'));
  const previous = process.env.FARMSLOT_FEEDBACK_LEDGER;
  process.env.FARMSLOT_FEEDBACK_LEDGER = path.join(root, 'ledger.json');
  __setLearningsClassifierForTest(async () => {
    throw new Error('a v1 file never reaches the classifier');
  });
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map((_entry, index) => ({
      id: `checked-lesson-${index + 1}`,
      symptom: 'A placeholder reached a validator',
      cause: 'The hook returned a display string',
      action: 'Keep missing values undefined',
    })),
  );
  const evaluated: string[] = [];
  setLearningEvaluatorForTest(async (entries, context) => {
    evaluated.push(...entries.map(({ text }) => text.split('\n')[0]!));
    return entries.map(({ id }) => ({ id, ...keptCuration(context) }));
  });
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_FEEDBACK_LEDGER;
    else process.env.FARMSLOT_FEEDBACK_LEDGER = previous;
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    teardownProject();
    rmSync(root, { recursive: true, force: true });
  });
  const runId = 'source-run-0001';
  const context = {
    ...curationFixture(runId),
    library: [
      {
        runId: '',
        path: 'review/antipatterns.md',
        text: '# Shared\n\n## Missing numeric data stays undefined\nRule.\n\n## Protocol Abstraction\nRule.',
      },
      {
        runId: '',
        path: 'review/antipatterns.mobile.md',
        text: '# Mobile\n\n## Mobile Test Layers\nRule.',
      },
      { runId: '', path: 'review/requirements.md', text: '# Requirements\n\n## Order Size\nRule.' },
    ],
    results: [
      { runId: 'review-run-1', family: 'protocol-abstraction', outcome: 'FINDING' as const },
      {
        runId: 'review-run-1',
        family: 'missing-numeric-data-stays-undefined',
        outcome: 'PASS' as const,
      },
    ],
  };
  const outside = 'confirmation: run 9e1d0c2b-other artifacts/review-ledger.md:4';
  const learnings = [
    '# Learnings v1',
    '',
    '- edit: Only this review says so.',
    '  evidence: metamask-mobile app/a.ts:3',
    '  family: antipatterns.md#missing-numeric-data-stays-undefined',
    `  confirmation: run ${runId} artifacts/review.md:9`,
    '- edit: The rule already caught it.',
    '  evidence: metamask-mobile app/b.ts:3',
    '  family: antipatterns.md#protocol-abstraction',
    `  ${outside}`,
    '- edit: The rule passed while a later run found the problem.',
    '  evidence: metamask-mobile app/c.ts:3',
    '  family: antipatterns.md#missing-numeric-data-stays-undefined',
    `  ${outside}`,
    '- retire: The rule fires on every formatter.',
    '  evidence: core app/g.ts:3',
    '  family: antipatterns.md#protocol-abstraction',
    `  ${outside}`,
    '- add: A rule for a repo no client owns.',
    '  evidence: metamask-mobile app/h.ts:2, core app/h.ts:5',
    '  examined: antipatterns.md#protocol-abstraction',
    `  ${outside}`,
    '- add: No rule checks this mobile test layer.',
    '  evidence: metamask-mobile app/d.test.ts:7',
    '  examined: antipatterns.mobile.md#mobile-test-layers',
    `  ${outside}`,
    '- edit: A requirement is not a rule.',
    '  evidence: metamask-mobile app/e.ts:3',
    '  family: requirements.md#order-size',
    `  ${outside}`,
    '- recipe-broken: The close selector moved.',
    '  recipe: perps/close.json#tap-close',
    '  failed: artifacts/recipe-runs/1/trace.json:4',
    '- workflow: The template names a stale flag.',
    '- edit: A malformed entry.',
    '  evidence: app/f.ts:1',
    '',
  ].join('\n');
  const routed = await routeLearnings(TEST_PROJECT, learnings, { runId, context });

  assert.deepEqual(evaluated, [
    '- edit: The rule passed while a later run found the problem.',
    '- retire: The rule fires on every formatter.',
    '- add: A rule for a repo no client owns.',
    '- add: No rule checks this mobile test layer.',
  ]);
  assert.equal(routed.systemContent, '- workflow: The template names a stale flag.');
  const drafts = (value: typeof routed) =>
    value.drafts.map((draft) => ({
      path: draft.targetPath,
      section: draft.targetSection,
      kind: draft.proposal?.kind,
      family: draft.proposal?.family,
      source: draft.proposal?.source,
      bar: draft.proposal?.bar,
      delta: draft.proposal?.netRuleDelta,
    }));
  const expected = [
    {
      path: 'review/antipatterns.md',
      section: 'missing-numeric-data-stays-undefined',
      kind: 'edit',
      family: 'missing-numeric-data-stays-undefined',
      // The rule recorded PASS on the problem: it missed it.
      source: 'miss',
      bar: { recurrence: 'recurring', examined: ['missing-numeric-data-stays-undefined'] },
      delta: 0,
    },
    {
      // A retire turns on a rejected finding no row records: the FINDING row does not decide it.
      path: 'review/antipatterns.md',
      section: 'protocol-abstraction',
      kind: 'retire',
      family: 'protocol-abstraction',
      source: 'finding',
      bar: undefined,
      delta: -1,
    },
    {
      path: 'review/antipatterns.md',
      section: undefined,
      kind: 'add',
      family: undefined,
      source: 'finding',
      bar: { recurrence: 'recurring', examined: ['protocol-abstraction'] },
      delta: 1,
    },
    {
      path: 'review/antipatterns.mobile.md',
      section: undefined,
      kind: 'add',
      family: undefined,
      source: 'finding',
      bar: { recurrence: 'recurring', examined: ['mobile-test-layers'] },
      delta: 1,
    },
  ];
  assert.deepEqual(drafts(routed), expected);
  // A second trigger reuses the recorded curations, bar included.
  const again = await routeLearnings(TEST_PROJECT, learnings, { runId, context });
  assert.equal(evaluated.length, 4, 'completed curations are reused');
  assert.deepEqual(drafts(again), expected);
  assert.deepEqual(
    routed.holds.map((hold) => [hold.entry.split('\n')[0], hold.reason.split(';')[0]]),
    [
      [
        '- recipe-broken: The close selector moved.',
        'A recipe lesson goes to the recipe library owner, not the review rules',
      ],
      [
        '- edit: A malformed entry.',
        'Learnings v1: line 36: evidence must be "<repo> <path>:<line>", comma-separated',
      ],
      ['- edit: A requirement is not a rule.', 'requirements.md#order-size is a requirement'],
    ],
  );
  const receipts = (await readFeedbackLedger()).curations ?? [];
  const receipt = (line: string) =>
    receipts.find((row) => row.sourceKey === learningKeyFor(learnings, line));
  assert.deepEqual(
    [
      receipt('- edit: Only this review says so.')?.outcome,
      receipt('- edit: Only this review says so.')?.unconfirmed,
    ],
    ['drop', true],
  );
  assert.match(
    receipt('- edit: The rule already caught it.')?.reason ?? '',
    /antipatterns\.md#protocol-abstraction recorded a FINDING in run review-run-1: the rule worked/,
  );
  assert.equal(receipt('- add: No rule checks this mobile test layer.')?.proposal?.kind, 'add');
});

/** The ledger key of the v1 entry that starts with `line`. */
function learningKeyFor(learnings: string, line: string): string {
  const lines = learnings.split('\n');
  const start = lines.indexOf(line);
  const body = [line];
  for (const next of lines.slice(start + 1)) {
    if (!next.startsWith('  ')) break;
    body.push(next);
  }
  return learningEntryKey(body.join('\n'));
}

test('domain-aware vars.knowledge_destination routes by_domain, falls back to default, and never leaks unmapped domains', () => {
  const withDefault = {
    vars: {
      knowledge_destination: {
        default: { repo: 'git@example.com:org/shared-rules.git', path: 'review/default.md' },
        by_domain: {
          ' Payments ': {
            repo: 'git@example.com:org/payments-rules.git',
            path: 'review/payments.md',
          },
          Checkout: {
            repo: 'git@example.com:org/checkout-rules.git',
            path: 'review/checkout.md',
          },
        },
      },
    },
  };

  assert.deepEqual(knowledgeDestinationFromConfig(withDefault, { domain: 'PAYMENTS' }), {
    repo: 'git@example.com:org/payments-rules.git',
    path: 'review/payments.md',
    domain: 'payments',
    source: 'vars.knowledge_destination',
  });
  assert.deepEqual(knowledgeDestinationFromConfig(withDefault, { domain: '  checkout ' }), {
    repo: 'git@example.com:org/checkout-rules.git',
    path: 'review/checkout.md',
    domain: 'checkout',
    source: 'vars.knowledge_destination',
  });
  assert.deepEqual(knowledgeDestinationFromConfig(withDefault, { domain: 'analytics' }), {
    repo: 'git@example.com:org/shared-rules.git',
    path: 'review/default.md',
    source: 'vars.knowledge_destination',
  });
  assert.deepEqual(knowledgeDestinationFromConfig(withDefault), {
    repo: 'git@example.com:org/shared-rules.git',
    path: 'review/default.md',
    source: 'vars.knowledge_destination',
  });

  // Unmapped domain without default returns null — even when static_review exists (no cross-domain leak).
  const withoutDefault = {
    vars: {
      knowledge_destination: {
        by_domain: {
          payments: {
            repo: 'git@example.com:org/payments-rules.git',
            path: 'review/payments.md',
          },
        },
      },
    },
    static_review: { support: { libraries: [{ name: 'payments' }] } },
    reference_repos: { payments_library: { repo_url: 'git@example.com:org/payments-lib.git' } },
  };
  assert.deepEqual(knowledgeDestinationFromConfig(withoutDefault, { domain: 'payments' }), {
    repo: 'git@example.com:org/payments-rules.git',
    path: 'review/payments.md',
    domain: 'payments',
    source: 'vars.knowledge_destination',
  });
  assert.equal(knowledgeDestinationFromConfig(withoutDefault, { domain: 'checkout' }), null);
  assert.equal(knowledgeDestinationFromConfig(withoutDefault), null);
  // Prototype property names (e.g. "constructor", "__proto__") must never hit inherited Object keys.
  assert.equal(knowledgeDestinationFromConfig(withoutDefault, { domain: 'constructor' }), null);
  assert.equal(knowledgeDestinationFromConfig(withoutDefault, { domain: '__proto__' }), null);
  assert.equal(knowledgeDestinationFromConfig(withoutDefault, { domain: 'toString' }), null);
});

test('recipe.libraries[].knowledge_path routes scoped domains cleanly and enforces full precedence', () => {
  const scopedOnly = {
    recipe: {
      libraries: [
        {
          name: 'payments',
          domains: ['payments'],
          repo: 'git@example.com:org/payments-lib.git',
          knowledge_path: 'review/antipatterns.md',
        },
      ],
    },
  };
  assert.deepEqual(knowledgeDestinationFromConfig(scopedOnly, { domain: 'payments' }), {
    repo: 'git@example.com:org/payments-lib.git',
    path: 'review/antipatterns.md',
    library: 'payments',
    domain: 'payments',
    source: 'recipe_library',
  });
  assert.equal(knowledgeDestinationFromConfig(scopedOnly, { domain: 'checkout' }), null);
  assert.equal(knowledgeDestinationFromConfig(scopedOnly), null);

  // Scoped library wins over an earlier unscoped wildcard library; multiple scoped matches take the first declared.
  const precedenceConfig = {
    vars: {
      knowledge_destination: {
        default: { repo: 'git@example.com:org/default.git', path: 'review/default.md' },
        by_domain: {
          wallet: { repo: 'git@example.com:org/wallet-override.git', path: 'review/wallet.md' },
        },
      },
    },
    recipe: {
      libraries: [
        {
          name: 'shared-wildcard',
          repo: 'git@example.com:org/shared-lib.git',
          knowledge_path: 'review/shared.md',
        },
        {
          name: 'wallet-lib',
          domains: ['wallet'],
          repo: 'git@example.com:org/wallet-lib.git',
          knowledge_path: 'review/wallet-lib.md',
        },
        {
          name: 'payments-primary',
          domains: ['payments'],
          repo: 'git@example.com:org/payments-primary.git',
          knowledge_path: 'review/primary.md',
        },
        {
          name: 'payments-secondary',
          domains: ['payments'],
          repo: 'git@example.com:org/payments-secondary.git',
          knowledge_path: 'review/secondary.md',
        },
      ],
    },
    static_review: { support: { libraries: [{ name: 'legacy' }] } },
    reference_repos: { legacy_library: { repo_url: 'git@example.com:org/legacy.git' } },
  };

  // 1. by_domain[domain] wins over scoped recipe.libraries[].knowledge_path
  assert.deepEqual(knowledgeDestinationFromConfig(precedenceConfig, { domain: 'wallet' }), {
    repo: 'git@example.com:org/wallet-override.git',
    path: 'review/wallet.md',
    domain: 'wallet',
    source: 'vars.knowledge_destination',
  });
  // 2. Scoped recipe.libraries[].knowledge_path wins over default, unscoped library, and static_review (first declared wins)
  assert.deepEqual(knowledgeDestinationFromConfig(precedenceConfig, { domain: 'payments' }), {
    repo: 'git@example.com:org/payments-primary.git',
    path: 'review/primary.md',
    library: 'payments-primary',
    domain: 'payments',
    source: 'recipe_library',
  });
  // 3. vars.knowledge_destination.default wins over unscoped recipe.libraries[] and static_review
  assert.deepEqual(knowledgeDestinationFromConfig(precedenceConfig, { domain: 'analytics' }), {
    repo: 'git@example.com:org/default.git',
    path: 'review/default.md',
    source: 'vars.knowledge_destination',
  });

  // Scoped recipe library also wins over flat vars.knowledge_destination; other domains use flat.
  const withFlat = {
    vars: {
      knowledge_destination: { repo: 'git@example.com:org/flat.git', path: 'review/flat.md' },
    },
    recipe: {
      libraries: [
        {
          name: 'payments',
          domains: ['payments'],
          repo: 'git@example.com:org/payments-lib.git',
          knowledge_path: 'review/payments.md',
        },
      ],
    },
  };
  assert.deepEqual(knowledgeDestinationFromConfig(withFlat, { domain: 'payments' }), {
    repo: 'git@example.com:org/payments-lib.git',
    path: 'review/payments.md',
    library: 'payments',
    domain: 'payments',
    source: 'recipe_library',
  });
  assert.deepEqual(knowledgeDestinationFromConfig(withFlat, { domain: 'checkout' }), {
    repo: 'git@example.com:org/flat.git',
    path: 'review/flat.md',
    source: 'vars.knowledge_destination',
  });

  // 4. Unscoped recipe.libraries[] wins over static_review when vars.knowledge_destination is absent
  const unscopedVsStatic = {
    recipe: {
      libraries: [
        {
          name: 'shared',
          repo: 'git@example.com:org/shared.git',
          knowledge_path: 'review/shared.md',
        },
      ],
    },
    static_review: { support: { libraries: [{ name: 'legacy' }] } },
    reference_repos: { legacy_library: { repo_url: 'git@example.com:org/legacy.git' } },
  };
  assert.deepEqual(knowledgeDestinationFromConfig(unscopedVsStatic, { domain: 'analytics' }), {
    repo: 'git@example.com:org/shared.git',
    path: 'review/shared.md',
    library: 'shared',
    source: 'recipe_library',
  });

  // Falls back to projectJson.recipe.domain when options.domain is omitted
  assert.deepEqual(
    knowledgeDestinationFromConfig({
      recipe: {
        domain: 'payments',
        libraries: [
          {
            name: 'payments',
            domains: ['payments'],
            repo: 'git@example.com:org/payments-lib.git',
            knowledge_path: 'review/payments.md',
          },
        ],
      },
    }),
    {
      repo: 'git@example.com:org/payments-lib.git',
      path: 'review/payments.md',
      library: 'payments',
      domain: 'payments',
      source: 'recipe_library',
    },
  );

  // static_review fallback refuses to leak across domains when its library or static_review.domain is scoped elsewhere
  const scopedStaticReview = {
    recipe: {
      libraries: [{ name: 'payments', domains: ['payments'] }],
    },
    static_review: { support: { libraries: [{ name: 'payments' }] } },
    reference_repos: { payments_library: { repo_url: 'git@example.com:org/payments-lib.git' } },
  };
  assert.deepEqual(knowledgeDestinationFromConfig(scopedStaticReview, { domain: 'payments' }), {
    repo: 'git@example.com:org/payments-lib.git',
    path: 'review/antipatterns.md',
    library: 'payments',
    source: 'static_review',
  });
  assert.equal(knowledgeDestinationFromConfig(scopedStaticReview, { domain: 'checkout' }), null);
  assert.equal(knowledgeDestinationFromConfig(scopedStaticReview), null);

  assert.equal(
    knowledgeDestinationFromConfig(
      {
        static_review: { domain: 'payments', support: { libraries: [{ name: 'shared' }] } },
        reference_repos: { shared_library: { repo_url: 'git@example.com:org/shared-lib.git' } },
      },
      { domain: 'checkout' },
    ),
    null,
  );
});

test('malformed by_domain entries and path traversal are rejected safely without falling back', () => {
  const staticFallback = {
    static_review: { support: { libraries: [{ name: 'payments' }] } },
    reference_repos: { payments_library: { repo_url: 'git@example.com:org/payments.git' } },
  };

  for (const knowledge_destination of [
    { repo: 'git@example.com:org/rules.git', path: '../escape.md' },
    { repo: 'git@example.com:org/rules.git', path: '/abs/path.md' },
    {
      by_domain: {
        payments: { repo: 'git@example.com:org/rules.git', path: '../escape.md' },
      },
    },
    {
      by_domain: {
        payments: { repo: 'git@example.com:org/rules.git', path: '/abs/path.md' },
      },
    },
    {
      by_domain: {
        payments: { repo: 'git@example.com:org/rules.git', path: 'review/a.md' },
        PAYMENTS: { repo: 'git@example.com:org/rules.git', path: 'review/b.md' },
      },
    },
    { by_domain: {} },
  ]) {
    assert.equal(
      knowledgeDestinationFromConfig(
        { vars: { knowledge_destination }, ...staticFallback },
        { domain: 'payments' },
      ),
      null,
      `expected null for malformed knowledge_destination=${JSON.stringify(knowledge_destination)}`,
    );
  }

  for (const knowledge_path of ['../escape.md', '/abs/path.md', 'review\\bad.md', '']) {
    assert.equal(
      knowledgeDestinationFromConfig(
        {
          recipe: {
            libraries: [
              {
                name: 'payments',
                domains: ['payments'],
                repo: 'git@example.com:org/payments.git',
                knowledge_path,
              },
            ],
          },
          ...staticFallback,
        },
        { domain: 'payments' },
      ),
      null,
      `expected null for malformed library knowledge_path=${JSON.stringify(knowledge_path)}`,
    );
  }
});

test('routeLearnings threads run.domain into domain-aware destination resolution', async (t) => {
  mkdirSync(TEST_PROJECT_DIR, { recursive: true });
  writeFileSync(
    path.join(TEST_PROJECT_DIR, 'project.json'),
    `${JSON.stringify({
      name: TEST_PROJECT,
      recipe: { domain: 'payments' },
      vars: {
        knowledge_destination: {
          by_domain: {
            payments: {
              repo: 'git@example.com:org/payments-rules.git',
              path: 'review/payments.md',
            },
            checkout: {
              repo: 'git@example.com:org/checkout-rules.git',
              path: 'review/checkout.md',
            },
          },
        },
      },
    })}\n`,
  );
  invalidateProjectVarsCache(TEST_PROJECT);

  const run = await createRun({
    project: TEST_PROJECT,
    flowType: 'fix-bug',
    ticketOrPr: 'PAY-101',
    domain: 'checkout',
  });
  __setLearningsClassifierForTest(async (entries) => entries.map(() => 'domain' as const));
  __setAntipatternDrafterForTest(async (entries) =>
    entries.map(() => ({
      id: 'checkout-idempotency-key',
      symptom: 'duplicate charge on retry',
      cause: 'missing idempotency key in checkout retry handler',
      action: 'reuse the checkout attempt idempotency key across retries',
    })),
  );
  t.after(async () => {
    __setLearningsClassifierForTest(null);
    __setAntipatternDrafterForTest(null);
    await cleanupRun(run.id);
    teardownProject();
  });

  const routedCheckout = await routeLearnings(
    TEST_PROJECT,
    '- checkout retries must reuse the attempt idempotency key\n',
    { runId: run.id },
  );
  assert.deepEqual(routedCheckout.destination, {
    repo: 'git@example.com:org/checkout-rules.git',
    path: 'review/checkout.md',
    domain: 'checkout',
    source: 'vars.knowledge_destination',
  });
  assert.equal(routedCheckout.drafts[0]?.targetRepo, 'git@example.com:org/checkout-rules.git');
  assert.equal(routedCheckout.drafts[0]?.targetPath, 'review/checkout.md');

  // When no runId/domain is passed, falls back to projectJson.recipe.domain ('payments').
  const routedDefaultDomain = await routeLearnings(
    TEST_PROJECT,
    '- payments webhook signature must use raw request bytes\n',
  );
  assert.deepEqual(routedDefaultDomain.destination, {
    repo: 'git@example.com:org/payments-rules.git',
    path: 'review/payments.md',
    domain: 'payments',
    source: 'vars.knowledge_destination',
  });
});
