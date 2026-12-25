import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { constants } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { type ProjectSourceContext, withProjectSources } from '@farmslot/slot-config';

import { farmslotRoot } from '../projects/repo-root.js';
import { beginRunArchive, endRunArchive } from '../run-lifecycle/archive-fence.js';
import { runnerDefaultSafetyTier } from '../runners/registry.js';
import { captureRunCreationRequest } from '../sources/creation-request.js';

import {
  archiveRun,
  backfillLegacySafetyTier,
  buildRunRecord,
  claimReviewWorkspaceTransfer,
  cleanupRuns,
  createRun,
  deleteArchivedRun,
  deleteRun,
  forgetArchivedRuns,
  getAllRunsWithArchived,
  getArchivedRuns,
  getCachedRunWithArchived,
  getRun,
  isSyntheticLeak,
  listRuns,
  normalizeRunClassification,
  persistRunNow,
  runRecordPath,
  shouldUseIsolatedRunsDir,
  updateReviewPublication,
  updateRun,
} from './store.js';
import { isLeakedGatewayTestRun } from './test-run-leak.js';

const execFileAsync = promisify(execFile);

test('a provisional record keeps its identity without registering, persisting or replacing a run', async (t) => {
  const params = { flowType: 'dev' as const, project: 'demo', ticketOrPr: 'PLAN-1' };
  const candidate = buildRunRecord(params);
  assert.equal(getRun(candidate.id), undefined);
  await assert.rejects(readFile(runRecordPath(candidate.id)), { code: 'ENOENT' });
  const run = createRun(params);
  t.after(() => cleanupRun(run.id));
  const replacement = buildRunRecord(params, { runId: run.id });
  assert.equal(replacement.id, run.id);
  assert.equal(replacement.familyId, run.familyId);
  assert.equal(getRun(run.id), run);
  assert.notEqual(replacement, run);
});

async function cleanupRun(runId: string): Promise<void> {
  if (!getRun(runId)) {
    return;
  }
  updateRun(runId, {
    status: 'done',
    completedAt: new Date().toISOString(),
  });
  await deleteRun(runId);
}

for (const status of ['fixing', 'review-failed', 'reconciling'] as const) {
  test(`${status} runs remain active and cannot leave the store through archive or delete`, async (t) => {
    const run = createRun({ flowType: 'dev', project: 'demo', ticketOrPr: `GUARD-${status}` });
    t.after(() => cleanupRun(run.id));
    updateRun(run.id, { status });
    assert.ok(listRuns({ active: true }).runs.some((entry) => entry.id === run.id));
    await assert.rejects(() => archiveRun(run.id), /Cannot archive active run/);
    await assert.rejects(() => deleteRun(run.id), /Cannot delete active run/);
    assert.equal(getRun(run.id)?.status, status);
  });
}

test('shouldUseIsolatedRunsDir detects node --test and direct tsx test entrypoints', () => {
  assert.equal(
    shouldUseIsolatedRunsDir({ NODE_TEST_CONTEXT: '1' }, ['node', 'src/index.ts']),
    true,
  );
  assert.equal(
    shouldUseIsolatedRunsDir({}, [
      'node',
      './node_modules/.bin/tsx',
      'services/gateway/src/methods/eval.test.ts',
    ]),
    true,
  );
  assert.equal(
    shouldUseIsolatedRunsDir({}, [
      'node',
      './node_modules/.bin/tsx',
      'services/gateway/src/index.ts',
    ]),
    false,
  );
});

test('createRun assigns canonical family defaults for root runs', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}`,
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.familyId, run.id);
  assert.equal(run.parentRunId, null);
  assert.equal(run.familyRootTicketOrPr, run.ticketOrPr);
});

test('free-text creation derives a bounded title and preserves the task body', async (t) => {
  const body = '# PR #112 native dispatch proof\n\nVerify the published product.';
  const run = createRun({
    flowType: 'dev',
    project: 'demo',
    ticketOrPr: body,
    ticketData: {
      source: 'manual',
      title: body,
      description: body,
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
  });
  t.after(() => cleanupRun(run.id));
  assert.equal(run.ticketData?.title, 'PR #112 native dispatch proof');
  assert.equal(run.ticketData?.description, body);
  assert.equal(run.ticketOrPr, body);
});

test('createRun records lifecycle startedAt for run detail telemetry', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-started-at`,
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.startedAt, run.createdAt);
});

test('updateRun stamps statusChangedAt only when the status changes', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-status-changed-at`,
  });
  t.after(() => cleanupRun(run.id));

  const watching = updateRun(run.id, { status: 'ci-watching' });
  const changedAt = watching.statusChangedAt;
  assert.ok(changedAt);
  await delay(5);
  // A restart resuming its step re-applies the same status; other writes leave it too.
  updateRun(run.id, { status: 'ci-watching' });
  updateRun(run.id, { summary: 'retitled' });
  assert.equal(getRun(run.id)?.statusChangedAt, changedAt);
  await delay(5);
  const paused = updateRun(run.id, { status: 'paused' });
  assert.notEqual(paused.statusChangedAt, changedAt);
  assert.equal(paused.statusChangedAt, paused.updatedAt);
});

test('createRun persists the domain overlay and omits it when unset', async (t) => {
  const withDomain = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-domain`,
    domain: 'blue',
  });
  t.after(() => cleanupRun(withDomain.id));
  const withoutDomain = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-no-domain`,
  });
  t.after(() => cleanupRun(withoutDomain.id));

  assert.equal(withDomain.domain, 'blue');
  assert.equal('domain' in withoutDomain, false);
});

function lockedProjectSources(): ProjectSourceContext {
  const pack = { sourceId: 'pack', entry: '.' };
  const lock = {
    schemaVersion: 1 as const,
    context: { project: 'example-mobile-farm' },
    generation: 1,
    declarationRevision: 1,
    pinRevision: 0,
    resolvedAt: '2026-11-16T00:00:00.000Z',
    packBindings: { 'example-mobile-farm': pack },
    entries: [
      {
        sourceId: 'pack',
        kind: 'pack' as const,
        repo: 'https://example.test/owner/demo',
        declaredRef: 'main',
        effectiveRef: 'main',
        commit: 'a'.repeat(40),
        objectFormat: 'sha1' as const,
        treeDigest: 'b'.repeat(64),
        resolutionGeneration: 1,
        scope: 'farm' as const,
        dependencies: [],
      },
    ],
    digest: 'pending',
  };
  return {
    project: 'example-mobile-farm',
    pack,
    materialization: {
      lock,
      roots: { pack: '/immutable/pack' },
      receiptPath: '/receipts/pending.json',
      receipt: {
        schemaVersion: 1,
        id: 'receipt',
        nodeId: 'node',
        lockDigest: 'pending',
        verifiedAt: lock.resolvedAt,
        sources: [],
      },
    },
    packs: lock.packBindings,
  };
}

test('createRun freezes a task note and omits a blank one', async (t) => {
  const note =
    'This is an evaluation. Work only in this checkout. Do not search other checkouts, branches, PRs, git history beyond the base, or the web for an existing fix.';
  const sources = lockedProjectSources();
  const withNote = withProjectSources(sources, () =>
    createRun({
      flowType: 'fix-bug',
      project: 'example-mobile-farm',
      ticketOrPr: `PROJ-${Date.now()}-note`,
      taskNote: `  ${note}  `,
    }),
  );
  t.after(() => cleanupRun(withNote.id));
  const blank = withProjectSources(sources, () =>
    createRun({
      flowType: 'fix-bug',
      project: 'example-mobile-farm',
      ticketOrPr: `PROJ-${Date.now()}-blank-note`,
      taskNote: '   ',
    }),
  );
  t.after(() => cleanupRun(blank.id));
  assert.equal(withNote.taskNote, note);
  assert.ok(withNote.dispatchRequest);
  assert.equal(withNote.dispatchRequest.taskNote, note);
  assert.equal('taskNote' in blank, false);
  assert.ok(blank.dispatchRequest);
  assert.equal('taskNote' in blank.dispatchRequest, false);
  assert.throws(
    () =>
      createRun({
        flowType: 'fix-bug',
        project: 'example-mobile-farm',
        ticketOrPr: `PROJ-${Date.now()}-task-file-note`,
        taskFile: '/tmp/TASK.md',
        taskNote: note,
      }),
    /taskNote applies only when Farmslot generates TASK.md/,
  );
});

test('createRun trims a supplied create request note and drops a blank one', async (t) => {
  const note =
    'This is an evaluation. Work only in this checkout. Do not search other checkouts, branches, PRs, git history beyond the base, or the web for an existing fix.';
  const sources = lockedProjectSources();
  const padded = {
    flowType: 'fix-bug' as const,
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-override-note`,
    taskNote: `  ${note}  `,
    model: 'kept-model',
  };
  const paddedRequest = captureRunCreationRequest(padded);
  assert.equal(paddedRequest.taskNote, `  ${note}  `);
  const withNote = withProjectSources(sources, () =>
    createRun(
      { ...padded, taskNote: note, model: 'planner-model' },
      { dispatchRequest: paddedRequest },
    ),
  );
  t.after(() => cleanupRun(withNote.id));
  assert.equal(withNote.taskNote, note);
  assert.equal(withNote.metrics.model, 'planner-model');
  assert.ok(withNote.dispatchRequest);
  assert.equal(withNote.dispatchRequest.taskNote, note);
  assert.equal(withNote.dispatchRequest.model, 'kept-model');

  const blankCaller = {
    flowType: 'fix-bug' as const,
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-override-blank`,
    taskNote: '   ',
    model: 'kept-model',
  };
  const blankRequest = captureRunCreationRequest(blankCaller);
  assert.equal(blankRequest.taskNote, '   ');
  const blank = withProjectSources(sources, () =>
    createRun(blankCaller, { dispatchRequest: blankRequest }),
  );
  t.after(() => cleanupRun(blank.id));
  assert.equal('taskNote' in blank, false);
  assert.ok(blank.dispatchRequest);
  assert.equal('taskNote' in blank.dispatchRequest, false);
  assert.equal(blank.dispatchRequest.model, 'kept-model');
});

test('createRun rejects domain names outside the slug contract and drops blank ones', async (t) => {
  for (const hostile of ['../evil', 'a b', 'a|b', 'a"b', 'Blue', 'a/../b', 'blue\nEVIL']) {
    assert.throws(
      () =>
        createRun({
          flowType: 'fix-bug',
          project: 'example-mobile-farm',
          ticketOrPr: `PROJ-${Date.now()}-bad-domain`,
          domain: hostile,
        }),
      /Invalid domain/,
      `expected rejection for domain ${JSON.stringify(hostile)}`,
    );
  }

  const blank = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-blank-domain`,
    domain: '   ',
  });
  t.after(() => cleanupRun(blank.id));
  assert.equal('domain' in blank, false);
});

test('createRun rejects ambiguous pressure override and preview identity inputs', () => {
  assert.throws(
    () =>
      createRun({
        flowType: 'fix-bug',
        project: 'example-mobile-farm',
        ticketOrPr: `PROJ-${Date.now()}`,
        pressureOverride: {
          machine: 'macwork',
          pressureGeneration: 'generation-a',
          reason: 'urgent fix',
        },
        pressureAdmissionRef: {
          machine: 'macwork',
          pressureGeneration: 'generation-a',
        },
      }),
    /either pressureOverride or pressureAdmissionRef/u,
  );
});

test('createRun preserves explicit lineage for follow-up runs', async (t) => {
  const root = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-root`,
  });
  const followUp = createRun({
    flowType: 'pr-complete',
    project: root.project,
    ticketOrPr: 'example-org/example-mobile#123',
    familyId: root.familyId,
    parentRunId: root.id,
    familyRootTicketOrPr: root.ticketOrPr,
  });

  t.after(async () => {
    await cleanupRun(followUp.id);
    await cleanupRun(root.id);
  });

  assert.equal(followUp.familyId, root.familyId);
  assert.equal(followUp.parentRunId, root.id);
  assert.equal(followUp.familyRootTicketOrPr, root.ticketOrPr);
});

test('createRun persists input PR number for review runs', async (t) => {
  const run = createRun({
    flowType: 'review-pr',
    project: 'example-mobile-farm',
    ticketOrPr: 'example-org/example-mobile#29655',
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.prNumber, 29655);
});

test('createRun honors explicit PR number for PR-bound follow-up runs', async (t) => {
  const run = createRun({
    flowType: 'pr-complete',
    project: 'example-mobile-farm',
    ticketOrPr: 'PROJ-29655',
    prNumber: 29655,
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.prNumber, 29655);
});

test('createRun persists artifact-only completion policy on the run record', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `example-org/example-mobile#${Date.now()}`,
    mode: 'validation',
    lane: 'validation',
    completionPolicy: 'artifact-only',
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.completionPolicy, 'artifact-only');
});

test('createRun persists startRef provenance for artifact-only dev comparison runs and suppresses PR linkage', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `example-org/example-mobile#${Date.now()}`,
    familyId: `family-${Date.now()}`,
    lane: 'comparison',
    variant: 'candidate-start-ref',
    completionPolicy: 'artifact-only',
    startRef: 'main',
  });
  t.after(() => cleanupRun(run.id));

  assert.deepEqual(run.startRef, {
    requestedRef: 'main',
    source: { kind: 'manual' },
  });
  assert.equal(run.prNumber, undefined);
});

test('createRun rejects direct prior-run startRef provenance', async (t) => {
  const root = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-baseline`,
  });
  t.after(() => cleanupRun(root.id));

  assert.throws(
    () =>
      createRun({
        flowType: 'dev',
        project: root.project,
        ticketOrPr: root.ticketOrPr,
        familyId: root.familyId,
        parentRunId: root.id,
        lane: 'comparison',
        variant: 'candidate-start-ref',
        completionPolicy: 'artifact-only',
        startRef: 'main',
        startRefSource: { kind: 'prior-run', runId: root.id },
      } as any),
    /eval\.experiment\.create \+ eval\.trial\.start/,
  );
});

test('createRun rejects an explicit empty allowedSlots list', () => {
  assert.throws(
    () =>
      createRun({
        flowType: 'fix-bug',
        project: 'example-mobile-farm',
        ticketOrPr: `PROJ-${Date.now()}-empty-allowed`,
        allowedSlots: [],
      }),
    /active slot filters resolved to no matching slots/,
  );
});

test('normalizeRunClassification defaults production lane and no variant', () => {
  assert.deepEqual(normalizeRunClassification({ mode: 'interactive' }), {
    lane: 'production',
    variant: null,
  });
});

test('normalizeRunClassification derives validation lane from validation mode', () => {
  assert.deepEqual(normalizeRunClassification({ mode: 'validation' }), {
    lane: 'validation',
    variant: null,
  });
});

test('normalizeRunClassification requires variant for comparison lane', () => {
  assert.throws(
    () => normalizeRunClassification({ lane: 'comparison', mode: 'interactive' }),
    /Comparison lane requires a variant label/,
  );
});

test('normalizeRunClassification rejects variant outside comparison lane', () => {
  assert.throws(
    () => normalizeRunClassification({ lane: 'production', variant: 'codex', mode: 'interactive' }),
    /Variant is only allowed for comparison lane runs/,
  );
});

test('listRuns supports familyId/lane/variant filtering', async (t) => {
  const ids: string[] = [];
  const root = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-family`,
  });
  ids.push(root.id);
  const cmpA = createRun({
    flowType: 'review-pr',
    project: root.project,
    ticketOrPr: root.ticketOrPr,
    familyId: root.familyId,
    parentRunId: root.id,
    familyRootTicketOrPr: root.ticketOrPr,
    lane: 'comparison',
    variant: 'claude',
  });
  ids.push(cmpA.id);
  updateRun(cmpA.id, { prNumber: 123 });
  const cmpB = createRun({
    flowType: 'review-pr',
    project: root.project,
    ticketOrPr: root.ticketOrPr,
    familyId: root.familyId,
    parentRunId: root.id,
    familyRootTicketOrPr: root.ticketOrPr,
    lane: 'comparison',
    variant: 'codex',
  });
  ids.push(cmpB.id);
  updateRun(cmpB.id, { prNumber: 123 });

  t.after(async () => {
    for (const id of ids.reverse()) await cleanupRun(id);
  });

  assert.equal(listRuns({ familyId: root.familyId, limit: 10 }).runs.length, 3);
  assert.equal(
    listRuns({ lane: 'comparison', limit: 10 }).runs.filter((r) => r.familyId === root.familyId)
      .length,
    2,
  );
  assert.equal(listRuns({ familyId: root.familyId, variant: 'claude', limit: 10 }).runs.length, 1);
  assert.equal(
    listRuns({ prNumber: 123, limit: 10 }).runs.filter((r) => r.familyId === root.familyId).length,
    2,
  );
});

test('createRun resolves safetyTier from runner default when caller omits it', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-tier-default`,
    runner: 'codex',
  });
  t.after(() => cleanupRun(run.id));

  // Runner explicit → tier pinned to registry default (sandboxed after ADR-023
  // refactor). Badge/UI sees concrete tier, not undefined.
  assert.equal(run.safetyTier, runnerDefaultSafetyTier('codex'));
});

test('createRun records the privacy tier, hands it to children and refuses an unknown one', async (t) => {
  const params = { flowType: 'dev' as const, project: 'demo', ticketOrPr: 'PLAN-2' };
  const parent = createRun({ ...params, privacyTier: 'employer' });
  t.after(() => cleanupRun(parent.id));
  assert.equal(parent.privacyTier, 'employer');
  assert.equal(
    buildRunRecord({ ...params, parentRunId: parent.id, familyId: parent.familyId }).privacyTier,
    'employer',
  );
  assert.equal(buildRunRecord(params).privacyTier, undefined);
  const invalid: unknown = JSON.parse('"public"');
  assert.throws(
    // @ts-expect-error TS2322: unknown is not assignable to PrivacyTier; RPC callers send any JSON
    () => buildRunRecord({ ...params, privacyTier: invalid }),
    /privacyTier must be one of: personal, employer, local/,
  );
});

test('createRun records the account failover policy, hands it to children and refuses an unknown one', async (t) => {
  const params = { flowType: 'dev' as const, project: 'demo', ticketOrPr: 'PLAN-3' };
  const parent = createRun({ ...params, autoFailover: 'same-runner-only' });
  t.after(() => cleanupRun(parent.id));
  assert.equal(parent.autoFailover, 'same-runner-only');
  const child = { ...params, parentRunId: parent.id, familyId: parent.familyId };
  assert.equal(buildRunRecord(child).autoFailover, 'same-runner-only');
  assert.equal(buildRunRecord({ ...child, autoFailover: 'off' }).autoFailover, 'off');
  assert.equal(buildRunRecord(params).autoFailover, undefined);
  const invalid: unknown = JSON.parse('"always"');
  assert.throws(
    // @ts-expect-error TS2322: unknown is not an AutoFailoverPolicy; RPC callers send any JSON
    () => buildRunRecord({ ...params, autoFailover: invalid }),
    /autoFailover must be one of: ask, same-runner-only, off/,
  );
});

test('createRun preserves explicit safetyTier passed by caller', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-tier-explicit`,
    runner: 'claude',
    safetyTier: 'sandboxed',
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.safetyTier, 'sandboxed');
});

test('createRun leaves safetyTier undefined when neither tier nor runner is provided (deferred to FIND_SLOT)', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-tier-deferred`,
  });
  t.after(() => cleanupRun(run.id));

  // Runner is unknown at create time, so tier must not be pinned to Claude's
  // default — FIND_SLOT resolves the actual runner and promotes the tier then.
  assert.equal(run.safetyTier, undefined);
});

test('createRun does not seed agent context with orchestrator-absolute taskFile', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-browser-farm',
    ticketOrPr: `PROJ-${Date.now()}-absolute-context`,
    runner: 'codex',
    slotId: 'runner-browser-1',
    taskFile: '/tmp/orchestrator/projects/example-browser-farm/tasks/fix/TASK.md',
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.agentContexts?.[0]?.taskFile, null);
  assert.equal(run.agentContexts?.[0]?.signalFile, null);
});

test('updateRun keeps primary agent context status aligned with blocked runs', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-browser-farm',
    ticketOrPr: `PROJ-${Date.now()}-blocked-context`,
    runner: 'codex',
    slotId: 'runner-browser-1',
  });
  t.after(() => cleanupRun(run.id));

  assert.equal(run.agentContexts?.[0]?.status, 'working');

  const blocked = updateRun(run.id, {
    status: 'blocked',
    completedAt: '2026-06-22T10:00:00.000Z',
    error: 'blocked for validation',
  });

  assert.equal(blocked.agentContexts?.[0]?.status, 'blocked');
  assert.equal(blocked.agentContexts?.[0]?.completedAt, '2026-06-22T10:00:00.000Z');

  const resumed = updateRun(run.id, { status: 'monitoring', completedAt: undefined });
  assert.equal(resumed.agentContexts?.[0]?.status, 'working');
  assert.equal(resumed.agentContexts?.[0]?.completedAt, undefined);

  const reblocked = updateRun(run.id, {
    status: 'blocked',
    completedAt: '2026-06-22T10:01:00.000Z',
  });
  reblocked.agentContexts![0].status = 'working';
  const repaired = updateRun(run.id, { status: 'blocked' });
  assert.equal(repaired.agentContexts?.[0]?.status, 'blocked');
});

test('listRuns uses higher default limit for family queries', async (t) => {
  const ids: string[] = [];
  const root = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-big-family`,
  });
  ids.push(root.id);
  for (let i = 0; i < 250; i++) {
    const run = createRun({
      flowType: 'review-pr',
      project: root.project,
      ticketOrPr: root.ticketOrPr,
      familyId: root.familyId,
      parentRunId: root.id,
      familyRootTicketOrPr: root.ticketOrPr,
      lane: 'comparison',
      variant: `candidate-${i}`,
    });
    ids.push(run.id);
  }

  t.after(async () => {
    for (const id of ids.reverse()) await cleanupRun(id);
  });

  assert.equal(listRuns({ familyId: root.familyId }).runs.length, 251);
});

test('listRuns returns every active run without a limit', async (t) => {
  const ids: string[] = [];
  const ticket = `PROJ-${Date.now()}-many-active`;
  // One more than the open-ended default page: created runs are active.
  for (let i = 0; i <= 500; i++) {
    ids.push(createRun({ flowType: 'dev', project: 'example-mobile-farm', ticketOrPr: ticket }).id);
  }

  t.after(async () => {
    for (const id of ids.reverse()) await cleanupRun(id);
  });

  const listed = new Set(listRuns({ active: true }).runs.map((run) => run.id));
  assert.equal(ids.filter((id) => listed.has(id)).length, 501);
});

test('a failed run without resources stays active until archiveRun stamps archivedAt', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-archive`,
  });
  updateRun(run.id, {
    status: 'failed',
    completedAt: new Date().toISOString(),
    error: 'superseded baseline',
  });
  assert.equal(run.slotId, null);
  assert.equal(listRuns({ active: true, familyId: run.familyId }).runs[0]?.id, run.id);

  const archivedPath = path.join(
    os.tmpdir(),
    `farmslot-test-runs-${process.pid}`,
    'archive',
    `${run.id}.json`,
  );
  t.after(() =>
    unlink(archivedPath).catch(() => {
      // Best-effort test cleanup; absence means archiveRun already failed loudly above.
    }),
  );

  assert.equal(await archiveRun(run.id), true);
  assert.equal(getRun(run.id), undefined);
  assert.deepEqual(listRuns({ active: true, familyId: run.familyId }).runs, []);
  assert.equal(
    listRuns({ familyId: run.familyId }).runs.some((candidate) => candidate.id === run.id),
    false,
  );

  const archived = JSON.parse(await readFile(archivedPath, 'utf-8')) as { archivedAt?: string };
  assert.match(archived.archivedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
});

test('archiveRun accepts a settled blocked run and refuses one with a pending decision', async (t) => {
  const settled = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-blocked-settled`,
  });
  updateRun(settled.id, {
    status: 'blocked',
    completedAt: new Date().toISOString(),
    error: 'Cannot reproduce',
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'skipped' },
    ],
    decisions: [
      {
        id: 'handoff-1',
        type: 'monitor_interactive_handoff',
        title: 'interactive handoff',
        description: 'interactive handoff',
        actions: [{ id: 'signal-written', label: 'Check SIGNAL.json & resume', style: 'primary' }],
        createdAt: new Date().toISOString(),
        resolvedAt: new Date().toISOString(),
        resolvedAction: 'signal-written',
      },
    ],
  });
  const archivedPath = path.join(
    os.tmpdir(),
    `farmslot-test-runs-${process.pid}`,
    'archive',
    `${settled.id}.json`,
  );
  t.after(() =>
    unlink(archivedPath).catch(() => {
      // Best-effort test cleanup; absence means archiveRun already failed loudly above.
    }),
  );

  assert.equal(await archiveRun(settled.id), true);
  assert.equal(getRun(settled.id), undefined);
  const archived = JSON.parse(await readFile(archivedPath, 'utf-8')) as {
    status?: string;
    archivedAt?: string;
  };
  assert.equal(archived.status, 'blocked', 'archiving keeps the blocked outcome');
  assert.match(archived.archivedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

  const waiting = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-blocked-waiting`,
  });
  updateRun(waiting.id, {
    status: 'blocked',
    steps: [{ name: 'human-gate', status: 'running' }],
    decisions: [
      {
        id: 'gate-1',
        type: 'engine_human_gate',
        title: 'Review publish package',
        description: 'Review publish package',
        actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
        createdAt: new Date().toISOString(),
      },
    ],
  });
  await assert.rejects(archiveRun(waiting.id), /Cannot archive active run/);
  assert.ok(getRun(waiting.id), 'a gate-blocked run stays in the store');

  const uncertain = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-blocked-uncertain`,
  });
  updateRun(uncertain.id, {
    status: 'blocked',
    error: 'prompt delivery uncertain',
    steps: [
      { name: 'dispatch', status: 'failed', outputs: { promptDeliveryUncertain: true } },
      { name: 'monitor', status: 'skipped' },
    ],
    decisions: [],
  });
  await assert.rejects(archiveRun(uncertain.id), /Cannot archive active run/);
  assert.ok(getRun(uncertain.id), 'a run holding its slot after an uncertain delivery stays');
});

test('isSyntheticLeak detects completed fixture runs without touching real run shapes', async (t) => {
  const synthetic = createRun({
    flowType: 'review-pr',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-synthetic`,
  });
  updateRun(synthetic.id, {
    status: 'done',
    completedAt: new Date(Date.parse(synthetic.createdAt) + 100).toISOString(),
  });

  const withEvidence = createRun({
    flowType: 'review-pr',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-real`,
    runner: 'codex',
    slotId: 'runner-mobile-1',
    taskFile: '/tmp/TASK.md',
  });
  updateRun(withEvidence.id, {
    status: 'done',
    completedAt: new Date(Date.parse(withEvidence.createdAt) + 100).toISOString(),
  });
  const emptySteps = {
    ...synthetic,
    id: 'empty-steps',
    steps: [],
  };

  t.after(async () => {
    await cleanupRun(withEvidence.id);
    await cleanupRun(synthetic.id);
  });

  assert.equal(isSyntheticLeak(synthetic), true);
  assert.equal(isSyntheticLeak(withEvidence), false);
  assert.equal(isSyntheticLeak(emptySteps), false);
});

test('cleanupRuns quarantines gateway test fixture leaks', async () => {
  const leaked = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: `PUBLISH-DRIFT-${Date.now().toString(16).toUpperCase()}`,
    mode: 'autonomous',
    initialContext: 'Exercise current package drift approval',
  });
  updateRun(leaked.id, {
    status: 'failed',
    taskFile: '/tmp/farmslot-package-drift-abc123/task.md',
  });
  assert.equal(isLeakedGatewayTestRun(getRun(leaked.id)!), true);

  const preview = await cleanupRuns(true);
  assert.equal(preview.syntheticRunsDeleted.includes(leaked.id), true);

  const result = await cleanupRuns(false);
  assert.equal(result.syntheticRunsDeleted.includes(leaked.id), true);
  assert.equal(getRun(leaked.id), undefined);
});

test('agent-context runner session identity survives a gateway restart', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-run-session-'));
  const runId = 'c1a2b3c4-1111-4222-8333-444455556666';
  const persisted = {
    id: runId,
    familyId: runId,
    parentRunId: null,
    familyRootTicketOrPr: 'SESSION-RESTART-1',
    lane: 'production',
    variant: null,
    flowType: 'fix-bug',
    mode: 'autonomous',
    status: 'monitoring',
    project: 'farmslot-farm',
    ticketOrPr: 'SESSION-RESTART-1',
    slotId: 'macpro-mm-1',
    taskFile: 'tasks/session-restart/TASK.md',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'gpt-5.6', runner: 'codex' },
    agentContexts: [
      {
        id: 'fix-bug',
        role: 'fix-bug',
        label: 'Worker',
        status: 'working',
        slotId: 'macpro-mm-1',
        runId,
        runner: 'codex',
        model: 'gpt-5.6',
        runnerSessionId: 'codex-session-restart',
        runnerSessionPath: '/repo/.agent/codex/sessions/codex-session-restart.jsonl',
        runnerSessionCapturedAt: '2026-09-04T09:30:00.000Z',
      },
    ],
    createdAt: '2026-09-04T09:00:00.000Z',
    updatedAt: '2026-09-04T09:30:00.000Z',
  };
  await writeFile(path.join(tmp, `${runId}.json`), JSON.stringify(persisted));
  const gatewayRoot = path.resolve(import.meta.dirname, '../..');
  const script = `
    process.env.FARMSLOT_RUNS_DIR = ${JSON.stringify(tmp)};
    const { loadAllRuns, getRun } = await import('./src/runs/store.js');
    await loadAllRuns();
    const context = getRun(${JSON.stringify(runId)})?.agentContexts?.find((c) => c.role === 'fix-bug');
    if (context?.runnerSessionId !== 'codex-session-restart') process.exit(2);
    if (context?.runnerSessionPath !== '/repo/.agent/codex/sessions/codex-session-restart.jsonl') process.exit(3);
    if (context?.runnerSessionCapturedAt !== '2026-09-04T09:30:00.000Z') process.exit(4);
  `;
  await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: gatewayRoot,
  });
});

test('loadAllRuns quarantines persisted gateway test fixture leaks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-run-leak-'));
  const runId = '5dd53883-bb8f-4f24-a20e-a20ab2856974';
  const leaked = {
    id: runId,
    familyId: runId,
    parentRunId: null,
    familyRootTicketOrPr: 'PUBLISH-DRIFT-19F18DBCB68',
    lane: 'production',
    variant: null,
    flowType: 'fix-bug',
    mode: 'autonomous',
    status: 'failed',
    project: 'farmslot-farm',
    ticketOrPr: 'PUBLISH-DRIFT-19F18DBCB68',
    slotId: 'macwork-ff-2',
    taskFile: '/var/folders/xx/farmslot-package-drift-AbCdEf/task.md',
    steps: [{ name: 'write-task', status: 'done', statusReason: 'missing task file' }],
    decisions: [],
    metrics: {},
    createdAt: '2026-06-30T14:08:05.000Z',
    updatedAt: '2026-06-30T14:25:00.000Z',
    completedAt: '2026-06-30T14:25:00.000Z',
  };
  await writeFile(path.join(tmp, `${runId}.json`), JSON.stringify(leaked));
  const gatewayRoot = path.resolve(import.meta.dirname, '../..');
  const script = `
    process.env.FARMSLOT_RUNS_DIR = ${JSON.stringify(tmp)};
    const { loadAllRuns, getRun } = await import('./src/runs/store.js');
    await loadAllRuns();
    if (getRun(${JSON.stringify(runId)})) process.exit(2);
    const { readdir } = await import('node:fs/promises');
    const quarantine = await readdir(${JSON.stringify(path.join(tmp, 'quarantine'))}, { withFileTypes: false }).catch(() => []);
    if (!quarantine.some((name) => name.includes(${JSON.stringify(runId)}))) process.exit(3);
  `;
  await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: gatewayRoot,
  });
});

test('loadAllRuns leaves non-run JSON untouched across restarts', async (t) => {
  const runId = 'd4e5f6a7-1111-4222-8333-444455556666';
  const validRun = {
    id: runId,
    flowType: 'fix-bug',
    mode: 'autonomous',
    status: 'failed',
    project: 'farmslot-farm',
    ticketOrPr: 'NON-RUN-JSON-1',
    slotId: 'macpro-ff-3',
    steps: [{ name: 'write-task', status: 'done' }],
    decisions: [],
    metrics: {},
    createdAt: '2026-09-26T08:00:00.000Z',
    updatedAt: '2026-09-26T08:10:00.000Z',
  };
  const capabilityStore = { version: 1, leases: [], proofPlans: {}, events: [] };
  const scenarios: Record<string, Record<string, unknown>> = {
    // The capability store alone used to load as a run and migrate into undefined.json.
    'capability-only': { 'runtime-capabilities-7777.json': capabilityStore },
    // The record that migration left behind, plus a real payload under the wrong filename.
    'leftover-undefined': {
      'runtime-capabilities-7777.json': capabilityStore,
      'undefined.json': {
        ...capabilityStore,
        flowType: 'fix-bug',
        parentRunId: null,
        lane: 'production',
        variant: null,
      },
      'stale-copy.json': { ...validRun, id: 'e5f6a7b8-1111-4222-8333-444455556666' },
      // Filename-matched JSON without the run shape (status, steps, createdAt).
      'f6a7b8c9-1111-4222-8333-444455556666.json': { id: 'f6a7b8c9-1111-4222-8333-444455556666' },
    },
  };
  const gatewayRoot = path.resolve(import.meta.dirname, '../..');
  for (const [scenario, nonRunFiles] of Object.entries(scenarios)) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), `farmslot-non-run-${scenario}-`));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    await writeFile(path.join(tmp, `${runId}.json`), JSON.stringify(validRun));
    const before = new Map<string, string>();
    for (const [name, body] of Object.entries(nonRunFiles)) {
      const raw = JSON.stringify(body, null, 2);
      await writeFile(path.join(tmp, name), raw);
      before.set(name, raw);
    }
    const script = `
      process.env.FARMSLOT_RUNS_DIR = ${JSON.stringify(tmp)};
      const { loadAllRuns, getAllRuns, persistRunNow, getRun } = await import('./src/runs/store.js');
      await loadAllRuns();
      const ids = getAllRuns().map((run) => run.id);
      if (ids.length !== 1 || ids[0] !== ${JSON.stringify(runId)}) {
        console.error(JSON.stringify(ids));
        process.exit(2);
      }
      await persistRunNow(getRun(${JSON.stringify(runId)}), 'test flush');
    `;
    // Two processes: the second load is the restart that previously read undefined.json.
    for (let boot = 0; boot < 2; boot++) {
      await execFileAsync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: gatewayRoot,
        },
      );
    }
    const files = (await readdir(tmp)).filter((name) => name.endsWith('.json')).sort();
    assert.deepEqual(files, [`${runId}.json`, ...before.keys()].sort(), scenario);
    for (const [name, raw] of before) {
      assert.equal(await readFile(path.join(tmp, name), 'utf-8'), raw, `${scenario}: ${name}`);
    }
  }
});

test('cleanupRuns quarantines synthetic fixture leaks', async () => {
  const synthetic = createRun({
    flowType: 'review-pr',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-cleanup-synthetic`,
  });
  updateRun(synthetic.id, {
    status: 'done',
    completedAt: new Date(Date.parse(synthetic.createdAt) + 100).toISOString(),
  });

  const preview = await cleanupRuns(true);
  assert.equal(preview.syntheticRunsDeleted.includes(synthetic.id), true);

  const result = await cleanupRuns(false);
  assert.equal(result.syntheticRunsDeleted.includes(synthetic.id), true);
  assert.equal(
    listRuns({ limit: 500 }).runs.some((run) => run.id === synthetic.id),
    false,
  );
});

// ─── backfillLegacySafetyTier ───

test('backfillLegacySafetyTier: pre-epoch run with no tier → dangerous (preserves legacy posture)', () => {
  assert.equal(
    backfillLegacySafetyTier({ safetyTier: undefined, createdAt: '2026-04-15T00:00:00.000Z' }),
    'dangerous',
  );
});

test('backfillLegacySafetyTier: post-epoch run with no tier → null (transient in-flight state)', () => {
  assert.equal(
    backfillLegacySafetyTier({ safetyTier: undefined, createdAt: '2026-04-21T00:00:00.000Z' }),
    null,
  );
});

test('backfillLegacySafetyTier: any run with explicit tier → null (no override)', () => {
  assert.equal(
    backfillLegacySafetyTier({ safetyTier: 'sandboxed', createdAt: '2026-04-01T00:00:00.000Z' }),
    null,
  );
  assert.equal(
    backfillLegacySafetyTier({ safetyTier: 'full-auto', createdAt: '2026-04-30T00:00:00.000Z' }),
    null,
  );
});

test('backfillLegacySafetyTier: unparseable createdAt → null (skip defensively)', () => {
  assert.equal(backfillLegacySafetyTier({ safetyTier: undefined, createdAt: 'not-a-date' }), null);
});

test('createRun preserves selected worker template version', async (t) => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-template`,
    taskTemplate: { fileName: 'fix-bug-v2.md', variant: 'v2' },
  });
  t.after(() => cleanupRun(run.id));

  assert.deepEqual(run.taskTemplate, { fileName: 'fix-bug-v2.md', variant: 'v2' });
});

test('listRuns supports normalized tag filtering and tag search', async (t) => {
  const demo = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-demo-tag`,
  });
  const other = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-other-tag`,
  });
  t.after(async () => {
    await cleanupRun(demo.id);
    await cleanupRun(other.id);
  });

  updateRun(demo.id, { tags: ['demo', 'launch-review'] });
  updateRun(other.id, { tags: ['regression'] });

  assert.deepEqual(
    listRuns({ tags: ['Demo'] }).runs.map((run) => run.id),
    [demo.id],
  );
  assert.deepEqual(
    listRuns({ search: 'launch', limit: 10 })
      .runs.filter((run) => [demo.id, other.id].includes(run.id))
      .map((run) => run.id),
    [demo.id],
  );
});

test('loadAllRuns migrates legacy farmslot project to farmslot-farm', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-run-migrate-'));
  const runId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const legacy = {
    id: runId,
    familyId: runId,
    parentRunId: null,
    familyRootTicketOrPr: 'TEST-1',
    lane: 'production',
    variant: null,
    flowType: 'dev',
    mode: 'interactive',
    status: 'done',
    project: 'farmslot',
    ticketOrPr: 'TEST-1',
    steps: [],
    decisions: [],
    metrics: {},
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    completedAt: '2026-06-01T00:00:00.000Z',
  };
  await writeFile(path.join(tmp, `${runId}.json`), JSON.stringify(legacy));
  const gatewayRoot = path.resolve(import.meta.dirname, '../..');
  const script = `
    process.env.FARMSLOT_RUNS_DIR = ${JSON.stringify(tmp)};
    const { loadAllRuns, getRun } = await import('./src/runs/store.js');
    await loadAllRuns();
    const run = getRun(${JSON.stringify(runId)});
    if (!run || run.project !== 'farmslot-farm') process.exit(2);
  `;
  await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: gatewayRoot,
  });
  const disk = JSON.parse(await readFile(path.join(tmp, `${runId}.json`), 'utf8'));
  assert.equal(disk.project, 'farmslot-farm');
});

test('loadAllRuns migrates a persisted merge-main.md worker template to update-branch.md', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-run-template-migrate-'));
  const runId = 'ffffffff-1111-2222-3333-444444444444';
  const legacy = {
    id: runId,
    familyId: runId,
    parentRunId: null,
    familyRootTicketOrPr: 'owner/repo#1',
    lane: 'production',
    variant: null,
    flowType: 'merge-main',
    mode: 'headless',
    status: 'done',
    project: 'farmslot-farm',
    ticketOrPr: 'owner/repo#1',
    taskTemplate: { fileName: 'merge-main.md', variant: null },
    steps: [],
    decisions: [],
    metrics: {},
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    completedAt: '2026-06-01T00:00:00.000Z',
  };
  await writeFile(path.join(tmp, `${runId}.json`), JSON.stringify(legacy));
  const gatewayRoot = path.resolve(import.meta.dirname, '../..');
  const script = `
    process.env.FARMSLOT_RUNS_DIR = ${JSON.stringify(tmp)};
    const { loadAllRuns, getRun } = await import('./src/runs/store.js');
    await loadAllRuns();
    const run = getRun(${JSON.stringify(runId)});
    if (!run || run.flowType !== 'update-branch') process.exit(2);
    if (run.taskTemplate?.fileName !== 'update-branch.md') process.exit(3);
  `;
  await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: gatewayRoot,
  });
  const disk = JSON.parse(await readFile(path.join(tmp, `${runId}.json`), 'utf8'));
  assert.equal(disk.flowType, 'update-branch');
  assert.equal(disk.taskTemplate.fileName, 'update-branch.md');
});

const testArchiveDir = () => path.join(os.tmpdir(), `farmslot-test-runs-${process.pid}`, 'archive');

/** A finished run, archived; removed from the archive when the test ends. */
async function archivedFixture(t: test.TestContext, label: string): Promise<string> {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${randomUUID()}-${label}`,
  });
  t.after(async () => {
    await cleanupRun(run.id);
    await deleteArchivedRun(run.id);
  });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  assert.equal(await archiveRun(run.id), true);
  return run.id;
}

/**
 * A run record put in the archive directory behind the store's back. Only a scan of the whole
 * directory can find it, so its absence from a read proves that read did not scan.
 */
async function archiveDecoy(t: test.TestContext): Promise<string> {
  const id = randomUUID();
  const file = path.join(testArchiveDir(), `${id}.json`);
  const record = buildRunRecord({ flowType: 'dev', project: 'demo', ticketOrPr: `DECOY-${id}` });
  await writeFile(file, JSON.stringify({ ...record, id, status: 'done' }), 'utf-8');
  t.after(async () => {
    await rm(file, { force: true });
    forgetArchivedRuns();
  });
  return id;
}

const archivedIds = async () => new Set((await getArchivedRuns()).map((run) => run.id));

test('archiving, changing and deleting an archived run update its one record without a rescan', async (t) => {
  const first = await archivedFixture(t, 'archive-cache-first');
  assert.ok((await archivedIds()).has(first));
  const decoy = await archiveDecoy(t);

  const second = await archivedFixture(t, 'archive-cache-second');
  let ids = await archivedIds();
  assert.ok(ids.has(second), 'the newly archived run is readable at once');
  assert.equal(getCachedRunWithArchived(second)?.id, second);
  assert.ok(!ids.has(decoy), 'archiving did not scan the archive again');

  await updateReviewPublication(first, { error: 'publication refused' });
  const changed = (await getArchivedRuns()).find((run) => run.id === first);
  assert.equal(changed?.reviewPublication?.error, 'publication refused');
  assert.equal(getCachedRunWithArchived(first), changed);
  assert.ok(!(await archivedIds()).has(decoy), 'a retained change did not scan the archive again');

  assert.equal(await deleteArchivedRun(second), true);
  assert.equal(getCachedRunWithArchived(second), undefined);
  ids = await archivedIds();
  assert.ok(!ids.has(second));
  assert.ok(ids.has(first));
  assert.ok(!ids.has(decoy), 'a delete did not scan the archive again');

  // The decoy is on disk all along: a real scan finds it.
  forgetArchivedRuns();
  assert.equal(getCachedRunWithArchived(first), undefined);
  assert.ok((await archivedIds()).has(decoy));
  assert.equal(getCachedRunWithArchived(first)?.id, first);
});

/**
 * Forgets the cached archive and holds the next scan open on a named pipe in the archive
 * directory. `release()` returns once that scan has read the pipe: opening a pipe for writing
 * waits for its reader, so nothing is written before the scan is there to read it.
 *
 * `cleanup` removes what the test archived. It runs from this helper's one teardown, after the
 * pipe is gone and any scan has finished: a cleanup that read the archive while a scan was still
 * held would wait on it forever.
 */
async function heldArchiveScan(
  t: test.TestContext,
  cleanup: () => Promise<void>,
): Promise<{ release: () => Promise<void> }> {
  const pipe = path.join(testArchiveDir(), `${randomUUID()}.json`);
  await mkdir(testArchiveDir(), { recursive: true });
  await execFileAsync('mkfifo', [pipe]);
  let released = false;
  t.after(async () => {
    if (released) await rm(pipe, { force: true });
    else {
      // The test stopped early. A scan may be waiting on the pipe, or may not have reached it.
      // Read-write never waits for the other end. The path goes while this end is still open,
      // so a scan that arrives late finds no file; closing ends a waiting scan's read.
      const handle = await open(pipe, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        await handle.write('not a run record');
        await rm(pipe, { force: true });
      } finally {
        await handle.close();
      }
    }
    await getArchivedRuns();
    forgetArchivedRuns();
    await cleanup();
  });
  forgetArchivedRuns();
  return {
    release: async () => {
      const handle = await open(pipe, constants.O_WRONLY);
      released = true;
      await handle.write('not a run record');
      await handle.close();
    },
  };
}

/** A finished live run, ready to archive; `remove` deletes it from the store and the archive. */
function finishedRun(label: string): { id: string; remove: () => Promise<void> } {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${randomUUID()}-${label}`,
  });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  return {
    id: run.id,
    remove: async () => {
      await cleanupRun(run.id);
      await deleteArchivedRun(run.id);
    },
  };
}

test(
  'cold readers share one archive scan, and a run archived during it is in the result',
  { timeout: 20_000 },
  async (t) => {
    const during = finishedRun('archive-cache-during-scan');
    const scan = await heldArchiveScan(t, during.remove);
    const [one, two] = [getArchivedRuns(), getArchivedRuns()];
    assert.equal(await archiveRun(during.id), true);
    await scan.release();
    const [first, second] = await Promise.all([one, two]);
    assert.equal(first, second, 'both readers got the same scan');
    assert.ok(
      first.some((run) => run.id === during.id),
      'the scan result includes the run archived while it ran',
    );
    assert.equal(await getArchivedRuns(), first, 'the scan became the cache');
  },
);

test('a read of live and archived runs that awaits across an archive still has the run', async (t) => {
  const target = finishedRun('archive-union-retry');
  t.after(target.remove);
  await getArchivedRuns();
  // The read starts from inside the archive's file write: it has taken the cached archive when
  // the run then leaves the live map and joins a new cache array, all before the read resumes.
  let read: ReturnType<typeof getAllRunsWithArchived> | undefined;
  const write = fs.writeFileSync;
  const intercepted = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (String(args[0]).endsWith(`${path.sep}archive${path.sep}${target.id}.json`))
      read = getAllRunsWithArchived();
    return write(...args);
  });
  assert.equal(await archiveRun(target.id), true);
  intercepted.mock.restore();
  assert.ok(read, 'the archive wrote its record');
  assert.ok(
    (await read).some((run) => run.id === target.id),
    'the run is in the archived half or the live half, never in neither',
  );
});

test('getAllRunsWithArchived dedupes a run present in both the live map and the archive', async (t) => {
  // Codex round-7 P2: a background persist racing archiveRun can recreate runs/<id>.json
  // after the archive copy is written, so after a restart the same id loads from both
  // directories. Concatenating double-counted the family and cleared `archivedOnly`.
  const live = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-dedupe-live`,
  });
  t.after(() => cleanupRun(live.id));

  const throwaway = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-dedupe-throwaway`,
  });
  updateRun(throwaway.id, { status: 'done', completedAt: new Date().toISOString() });
  assert.equal(await archiveRun(throwaway.id), true);

  const archiveDir = path.join(os.tmpdir(), `farmslot-test-runs-${process.pid}`, 'archive');
  const staleArchivePath = path.join(archiveDir, `${live.id}.json`);
  const throwawayPath = path.join(archiveDir, `${throwaway.id}.json`);
  t.after(() =>
    Promise.all(
      [staleArchivePath, throwawayPath].map((file) =>
        unlink(file).catch(() => {
          // Best-effort cleanup; absence just means the file was already removed.
        }),
      ),
    ),
  );

  // The stale duplicate carries a different status so "live record wins" is provable.
  await writeFile(
    staleArchivePath,
    JSON.stringify({ ...live, status: 'cancelled', archivedAt: new Date().toISOString() }, null, 2),
    'utf-8',
  );
  // The store did not write that file: as after a restart, the next read scans the directory.
  forgetArchivedRuns();

  const all = await getAllRunsWithArchived();
  const matches = all.filter((candidate) => candidate.id === live.id);
  assert.equal(matches.length, 1, 'a run in both directories must appear once');
  assert.equal(matches[0].status, live.status, 'the live record wins over the archived copy');
  assert.ok(
    all.some((candidate) => candidate.id === throwaway.id),
    'genuinely archived runs are still returned',
  );
});

test(
  'a read racing an archive during a cold scan sees the run in its scan or its live snapshot',
  { timeout: 20_000 },
  async (t) => {
    const target = finishedRun('archive-scan-target');
    await persistRunNow(getRun(target.id)!, 'archive-scan-race-test');

    // The read's scan is held open while the run leaves the live map for the archive.
    const scan = await heldArchiveScan(t, target.remove);
    const pendingRead = getAllRunsWithArchived();
    assert.equal(await archiveRun(target.id), true);
    await scan.release();
    const all = await pendingRead;

    assert.ok(
      all.some((candidate) => candidate.id === target.id),
      'a request racing archive must see the run in either its archive scan or live snapshot',
    );
  },
);

test('a failed archive write keeps the run in memory instead of evicting it', async (t) => {
  // Claude round-10: the run was deleted from the live map before the archive copy
  // was durable, so a failed write dropped it from memory until the next restart
  // re-read it from the still-present source file.
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-archive-durability`,
  });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });

  const archiveDir = path.join(os.tmpdir(), `farmslot-test-runs-${process.pid}`, 'archive');
  await mkdir(archiveDir, { recursive: true });
  await chmod(archiveDir, 0o500);
  t.after(async () => {
    await chmod(archiveDir, 0o700);
    await cleanupRun(run.id);
  });

  await assert.rejects(() => archiveRun(run.id), 'the archive write failure must surface');
  assert.ok(getRun(run.id), 'the run stays live when its archive copy was never written');
});

test('a failed live-file unlink keeps the run in memory for a truthful retry', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-archive-unlink`,
  });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  await persistRunNow(run, 'archive-unlink-test');

  const runsDir = path.join(os.tmpdir(), `farmslot-test-runs-${process.pid}`);
  const archivePath = path.join(runsDir, 'archive', `${run.id}.json`);
  await mkdir(path.dirname(archivePath), { recursive: true });
  t.after(async () => {
    await chmod(runsDir, 0o700);
    await cleanupRun(run.id);
    await unlink(archivePath).catch(() => {
      // Best-effort cleanup; absence means a later retry already removed it.
    });
  });

  await chmod(runsDir, 0o500);
  try {
    await assert.rejects(() => archiveRun(run.id), /permission denied/i);
    assert.ok(getRun(run.id), 'a reported archive failure must leave the run live');
  } finally {
    await chmod(runsDir, 0o700);
  }
});

test('pending backlog reconciliation blocks archive and delete eviction', async (t) => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-pending-reconcile`,
  });
  updateRun(run.id, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
    backlogReconcilePending: true,
  });
  t.after(async () => {
    updateRun(run.id, { backlogReconcilePending: undefined });
    await cleanupRun(run.id);
  });

  await assert.rejects(() => archiveRun(run.id), /backlog reconciliation is pending/);
  await assert.rejects(() => deleteRun(run.id), /backlog reconciliation is pending/);
  assert.ok(getRun(run.id), 'reconciliation evidence must remain live until it settles');
});

test('direct publication authority is detached, immutable and never accepted from public parameters', async (t) => {
  const direct = {
    ownerId: 'owner',
    pr: { host: 'github.com', repo: 'example/app', number: 42 },
    requested: true,
    policy: {
      enabled: true as const,
      source: 'request' as const,
      teamId: 'team',
      account: { host: 'github.com', login: 'reviewer' },
    },
  };
  const params = {
    flowType: 'review-pr' as const,
    project: 'fixture',
    ticketOrPr: 'example/app#42',
  };
  assert.throws(
    () => createRun({ ...params, reviewPublication: { direct } } as never),
    /cannot be supplied/,
  );
  const run = createRun(params, { createdByPrincipalId: 'owner', directReviewPublication: direct });
  t.after(() => cleanupRun(run.id));
  direct.policy.account.login = 'other';
  assert.equal(run.reviewPublication?.direct?.policy.account?.login, 'reviewer');
  assert.throws(
    () =>
      updateRun(run.id, {
        reviewPublication: {
          ...run.reviewPublication!,
          direct: { ...run.reviewPublication!.direct!, ownerId: 'other' },
        },
      }),
    /immutable/,
  );
});

for (const reason of [
  'open gate',
  'retained report',
  'shared active task',
  'archived task reference',
] as const) {
  test(`cleanup preserves old task bytes for ${reason}`, async (t) => {
    const age = 8 * 24 * 60 * 60 * 1000;
    const old = Date.now() - age;
    t.mock.timers.enable({ apis: ['Date'], now: old });
    const project = 'cleanup-retention-' + randomUUID();
    const projectRoot = path.join(farmslotRoot(), 'projects', project);
    const task = path.join(projectRoot, 'tasks', 'task');
    await mkdir(task, { recursive: true });
    await writeFile(path.join(task, 'report.html'), 'retained evidence');
    await utimes(task, new Date(old), new Date(old));
    const run = createRun({ flowType: 'fix-bug', project, ticketOrPr: 'RETENTION-1' });
    updateRun(run.id, { status: 'failed', taskFile: path.join(task, 'TASK.md') });
    const owned = [run.id];
    t.after(async () => {
      for (const id of owned) await cleanupRun(id);
      await rm(projectRoot, { recursive: true, force: true });
    });
    if (reason === 'open gate')
      updateRun(run.id, {
        decisions: [
          {
            id: randomUUID(),
            type: 'engine_output_review',
            title: 'Review',
            description: 'Retain evidence',
            actions: [],
            createdAt: new Date(old).toISOString(),
          },
        ],
      });
    if (reason === 'retained report')
      updateRun(run.id, {
        reviewResult: { recommendation: 'approve', reviewMd: 'Retained review', lineComments: [] },
      });
    if (reason === 'shared active task') {
      const active = createRun({ flowType: 'fix-bug', project, ticketOrPr: 'RETENTION-2' });
      owned.push(active.id);
      updateRun(active.id, { status: 'monitoring', activeTaskFile: path.join(task, 'TASK.md') });
    }
    if (reason === 'archived task reference') {
      const retained = createRun({ flowType: 'fix-bug', project, ticketOrPr: 'RETENTION-3' });
      owned.push(retained.id);
      updateRun(retained.id, { status: 'done', taskFile: path.join(task, 'TASK.md') });
      assert(await archiveRun(retained.id));
    }
    t.mock.timers.tick(age);
    const result = await cleanupRuns(false);
    assert(!result.taskDirsRemoved.includes(task));
    assert.equal(await readFile(path.join(task, 'report.html'), 'utf8'), 'retained evidence');
    if (reason === 'open gate') assert(getRun(run.id), 'an unresolved gate cannot be archived');
  });
}

test('workspace transfer claims are durable on archived runs and cannot select two successors', async (t) => {
  const id = await archivedFixture(t, 'workspace-transfer');
  const prior = (await getArchivedRuns()).find((run) => run.id === id)!;
  // The archived fixture has no execution binding; seed its retained snapshot on disk once.
  const workspace = {
    workspaceId: 'workspace',
    machine: 'node',
    executionNodeId: 'node',
    checkoutPath: '/owned/source',
    taskPath: '/owned/task',
    artifactPath: '/owned/task/artifacts',
    retainedAt: '2026-11-12T00:00:00Z',
    executionStoppedAt: '2026-11-12T00:01:00Z',
  };
  const file = path.join(path.dirname(runRecordPath(id)), 'archive', `${id}.json`);
  await writeFile(file, JSON.stringify({ ...prior, reviewWorkspace: workspace }));
  forgetArchivedRuns();
  const target = { runId: 'next', generation: 1 };
  beginRunArchive(id);
  try {
    await assert.rejects(
      claimReviewWorkspaceTransfer(id, workspace, target, () => undefined),
      /being archived/,
    );
  } finally {
    endRunArchive(id);
  }
  await claimReviewWorkspaceTransfer(id, workspace, target, () => undefined);
  const claimed = (await getArchivedRuns()).find((run) => run.id === id)!;
  assert.deepEqual(claimed.reviewWorkspace?.transferredTo, target);
  assert.equal(getRun(id), undefined);
  assert.equal(claimed.status, prior.status);
  await claimReviewWorkspaceTransfer(id, workspace, target, () => undefined);
  await assert.rejects(
    claimReviewWorkspaceTransfer(id, workspace, { runId: 'other', generation: 1 }, () => undefined),
    /already transferred/,
  );
  await assert.rejects(
    claimReviewWorkspaceTransfer(id, workspace, target, () => {
      throw new Error('owner generation changed');
    }),
    /owner generation changed/,
  );
  forgetArchivedRuns();
  assert.deepEqual(
    (await getArchivedRuns()).find((run) => run.id === id)?.reviewWorkspace?.transferredTo,
    target,
  );
});
