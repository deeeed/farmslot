import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import type {
  Principal,
  PRTeamProfile,
  ReviewPublicationReceipt,
  RunDecision,
  RunReviewResult,
} from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'review-post-retry-'));
Object.assign(process.env, {
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
});
await mkdir(path.join(root, 'projects/review'), { recursive: true });
await writeFile(
  path.join(root, 'projects/review/project.json'),
  JSON.stringify({ name: 'review', ci: { repo: 'example/app' } }),
);
for (const file of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), file.endsWith('.json') ? '{}' : '# Fixture\n');
}

const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { ownerAdminAuthority } = await import('../security/authorization.js');
const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: path.join(root, 'home') });
const owner = auth.writer.createPrincipal({ type: 'person', displayName: 'Review gate fixture' }, [
  { role: 'admin', scope: { kind: 'global' } },
]);
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
const at = '2026-11-15T00:00:00.000Z';
const account = { host: 'github.com', login: 'reviewer' };
const team: PRTeamProfile = {
  id: randomUUID(),
  ownerId: owner.id,
  revision: 1,
  createdAt: at,
  updatedAt: at,
  config: {
    name: 'Review fixture',
    account,
    sources: [{ kind: 'repository', repo: 'example/app' }],
    predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
    repositories: [
      { repo: 'example/app', project: 'review', reviewProfile: 'standard', excludedLabels: [] },
    ],
    execution: {
      workspacePolicy: { kind: 'exact', machine: 'fixture' },
      transport: 'tmux',
      models: [{ runner: 'claude', model: 'claude-opus-5-5', effort: 'high', mode: 'cold' }],
    },
    githubTeams: [],
    notificationPrincipalIds: [],
  },
};
const { captureDirectReviewPublication, setDirectPublicationAuthority } =
  await import('../review-publication/direct.js');
const { matchesPrincipalOwner, runWithSessionOriginator } =
  await import('../security/work-originator.js');
const authorized = ownerAdminAuthority(auth);
const defaultAuthority = {
  teams: (id: string) => (id === owner.id ? [team] : []),
  authorize: (id: string, generation?: number) => {
    if (!authorized(id, generation))
      throw new Error('Publication owner no longer has automation authority');
  },
};
setDirectPublicationAuthority(defaultAuthority);
const { createRun, deleteRun, getRun, persistRunNow, updateRun, updateReviewPublication } =
  await import('../runs/store.js');
const { hasEngineDecisionWaiter, recordDecisionResolution, resolveEngineDecision } =
  await import('../run-engine/engine-decisions.js');
const { holdWorkspaceReview } = await import('./gate.js');
after(() => rm(root, { recursive: true, force: true }));

interface GateFixture {
  id: string;
  report: RunReviewResult;
  previous: RunDecision;
}

async function fixture(
  t: TestContext,
  replay = false,
  publishReview?: false,
): Promise<GateFixture> {
  const direct = captureDirectReviewPublication(
    { project: 'review', flowType: 'review-pr', ticketOrPr: 'example/app#42', publishReview },
    undefined,
    owner.id,
  );
  assert.ok(direct);
  assert.equal(direct.requested, publishReview);
  assert.equal(direct.policy.enabled, false);
  const run = createRun(
    {
      project: 'review',
      flowType: 'review-pr',
      mode: 'interactive',
      ticketOrPr: 'example/app#42',
      runner: 'claude',
      transport: 'tmux',
      publishReview,
      reviewWorkspaceTarget: { machine: 'fixture' },
    },
    {
      createdByPrincipalId: owner.id,
      nativeOwnerPrincipalId: owner.id,
      directReviewPublication: direct,
    },
  );
  t.after(async () => {
    updateRun(run.id, { status: 'done' });
    await deleteRun(run.id);
  });
  const task = path.join(root, 'tasks', run.id);
  await mkdir(task, { recursive: true });
  await writeFile(path.join(task, 'TASK.md'), '# Saved static review\n');
  const report: RunReviewResult = {
    recommendation: 'APPROVE',
    reviewMd: 'Current saved report.',
    lineComments: [],
    reviewSnapshot: { source: 'github-pr', headSha: 'a'.repeat(40), capturedAt: at },
  };
  const previous: RunDecision = {
    id: randomUUID(),
    type: 'engine_review_posting',
    title: 'Previous Post',
    description: '',
    actions: [{ id: 'post', label: 'Post', style: 'primary' }],
    createdAt: at,
    resolvedAt: at,
    resolvedAction: 'post',
    payload: {
      kind: 'review',
      repo: 'example/app',
      prNumber: 42,
      ...report,
      reviewMd: replay ? report.reviewMd : 'Previously approved report.',
    },
  };
  const publication = captureDirectReviewPublication(
    { project: 'review', flowType: 'review-pr', ticketOrPr: 'example/app#42', publishReview: true },
    undefined,
    owner.id,
  );
  assert.ok(publication?.policy.enabled);
  updateRun(run.id, {
    status: 'human-gating',
    taskFile: path.join(task, 'TASK.md'),
    prNumber: 42,
    reviewResult: report,
    reviewWorkspaceSubject: {
      repository: 'example/app',
      repositoryUrl: 'https://github.com/example/app.git',
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      branch: 'reviewed',
      title: 'Fixture',
      body: '',
      capturedAt: at,
    },
    reviewWorkspace: {
      workspaceId: randomUUID(),
      machine: 'fixture',
      executionNodeId: 'fixture',
      checkoutPath: path.join(task, 'checkout'),
      taskPath: task,
      artifactPath: path.join(task, 'artifacts'),
      cleanedAt: at,
    },
    decisions: [previous],
    reviewPublication: {
      ...run.reviewPublication,
      // Replay may recover a resolution whose gate snapshot never committed.
      gate: { decisionId: replay ? 'older-gate' : previous.id, publication },
      error: 'Earlier publication failed',
      checkedAt: at,
    },
  });
  await persistRunNow(getRun(run.id)!, 'gate fixture');
  return { id: run.id, report, previous };
}

async function explicitChoice(f: GateFixture, action: 'post' | 'dismiss') {
  const execution = holdWorkspaceReview(f.id);
  let decision: RunDecision | undefined;
  for (let attempt = 0; attempt < 200; attempt++) {
    decision = getRun(f.id)!.decisions.find((entry) => !entry.resolvedAt);
    if (decision && hasEngineDecisionWaiter(decision.id)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(decision && hasEngineDecisionWaiter(decision.id), 'explicit gate owns its waiter');
  recordDecisionResolution(f.id, decision.id, action);
  assert.equal(resolveEngineDecision(decision.id, action), true);
  assert.equal((await execution).action, action);
  return getRun(f.id)!;
}

test('a fresh explicit Post clears the failed publication and retains the saved report', async (t) => {
  const f = await fixture(t);
  const after = await explicitChoice(f, 'post');
  assert.equal(after.reviewPublication?.error, undefined);
  assert.notEqual(after.reviewPublication?.gate?.decisionId, f.previous.id);
  assert.deepEqual(after.reviewResult, f.report);
  assert.equal(after.reviewPublication?.direct?.requested, undefined);
  assert.equal(after.reviewPublication?.gate?.publication.requested, true);
});

test('an explicit --no-publish-review finishes without asking for a publication decision', async (t) => {
  const f = await fixture(t, false, false);
  const decisions = getRun(f.id)!.decisions.length;
  assert.deepEqual(await holdWorkspaceReview(f.id), {
    skipped: true,
    reason: 'publication-not-requested',
  });
  assert.equal(getRun(f.id)!.decisions.length, decisions, 'no publish gate decision is opened');
});

test('a fresh explicit Post preserves the uncertain provider receipt byte for byte', async (t) => {
  const f = await fixture(t);
  const receipt: ReviewPublicationReceipt = {
    version: 1,
    state: 'posting',
    runId: f.id,
    ownerId: owner.id,
    account,
    pr: { host: 'github.com', repo: 'example/app', number: 42 },
    headSha: 'a'.repeat(40),
    contentSha256: 'c'.repeat(64),
    marker: `<!-- farmslot-review:${'d'.repeat(64)} -->`,
    event: 'APPROVE',
    attemptedAt: at,
  };
  await updateReviewPublication(f.id, { receipt });
  const before = JSON.stringify(getRun(f.id)!.reviewPublication!.receipt);
  const after = await explicitChoice(f, 'post');
  assert.equal(after.reviewPublication?.error, undefined);
  assert.equal(JSON.stringify(after.reviewPublication?.receipt), before);
});

test('replaying Post preserves its failure even when the saved gate id differs', async (t) => {
  const f = await fixture(t, true);
  assert.equal((await holdWorkspaceReview(f.id)).action, 'post');
  const after = getRun(f.id)!;
  assert.equal(after.reviewPublication?.gate?.decisionId, f.previous.id);
  assert.equal(after.reviewPublication?.error, 'Earlier publication failed');
  assert.equal(after.decisions.length, 1, 'replay asks for no new explicit choice');
});

test('a fresh Dismiss leaves the previous failure intact and disables publication', async (t) => {
  const f = await fixture(t);
  const after = await explicitChoice(f, 'dismiss');
  assert.equal(after.reviewPublication?.error, 'Earlier publication failed');
  assert.equal(after.reviewPublication?.gate?.publication.policy.enabled, false);
});

function makeTeam(ownerId: string, login: string, ownerGeneration?: number): PRTeamProfile {
  return {
    ...structuredClone(team),
    id: randomUUID(),
    ownerId,
    ...(ownerGeneration ? { ownerGeneration } : {}),
    config: {
      ...structuredClone(team.config),
      name: `Team for ${login}`,
      account: { host: 'github.com', login },
    },
  };
}

async function waitForOpenReviewDecision(runId: string): Promise<RunDecision> {
  let decision: RunDecision | undefined;
  for (let attempt = 0; attempt < 200; attempt++) {
    decision = getRun(runId)!.decisions.find((entry) => !entry.resolvedAt);
    if (decision && hasEngineDecisionWaiter(decision.id)) return decision;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`expected open review gate decision for run ${runId}`);
}

async function createStaticReviewRunAtGate(
  t: TestContext,
  options: {
    nativeOwnerId: string;
    requester?: Principal;
    delegated?: boolean;
  },
) {
  const create = () =>
    createRun(
      {
        project: 'review',
        flowType: 'review-pr',
        mode: 'interactive',
        ticketOrPr: 'example/app#42',
        runner: 'claude',
        transport: 'tmux',
        publishReview: false,
        reviewWorkspaceTarget: { machine: 'fixture' },
      },
      options.delegated
        ? { delegatedReviewOwner: options.nativeOwnerId }
        : {
            createdByPrincipalId: options.nativeOwnerId,
            nativeOwnerPrincipalId: options.nativeOwnerId,
          },
    );
  const run = options.requester ? runWithSessionOriginator(options.requester, create) : create();
  t.after(async () => {
    updateRun(run.id, { status: 'done' });
    await deleteRun(run.id);
  });
  const task = path.join(root, 'tasks', run.id);
  await mkdir(task, { recursive: true });
  await writeFile(path.join(task, 'TASK.md'), '# Saved static review\n');
  const report: RunReviewResult = {
    recommendation: 'APPROVE',
    reviewMd: 'Current saved report.',
    lineComments: [],
    reviewSnapshot: { source: 'github-pr', headSha: 'a'.repeat(40), capturedAt: at },
  };
  updateRun(run.id, {
    status: 'human-gating',
    taskFile: path.join(task, 'TASK.md'),
    prNumber: 42,
    reviewResult: report,
    reviewWorkspaceSubject: {
      repository: 'example/app',
      repositoryUrl: 'https://github.com/example/app.git',
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      branch: 'reviewed',
      title: 'Fixture',
      body: '',
      capturedAt: at,
    },
    reviewWorkspace: {
      workspaceId: randomUUID(),
      machine: 'fixture',
      executionNodeId: 'fixture',
      checkoutPath: path.join(task, 'checkout'),
      taskPath: task,
      artifactPath: path.join(task, 'artifacts'),
      cleanedAt: at,
    },
  });
  await persistRunNow(getRun(run.id)!, 'principal gate fixture');
  return run.id;
}

function withScopedAuthority(t: TestContext, nativeOwnerId: string, allTeams: PRTeamProfile[]) {
  const previousNativeOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = nativeOwnerId;
  setDirectPublicationAuthority({
    teams: (id) => allTeams.filter((entry) => matchesPrincipalOwner(entry, id)),
    authorize: defaultAuthority.authorize,
  });
  t.after(() => {
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previousNativeOwner;
    setDirectPublicationAuthority(defaultAuthority);
  });
}

test('delegated service-principal run approved by a human principal publishes using the approver PR team', async (t) => {
  const automation = auth.writer.createPrincipal(
    { type: 'service', displayName: 'Automation' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `farm-automation-${randomUUID().slice(0, 8)}`,
  );
  auth.writer.issueCredential(automation.id, 'automation');
  const alice = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Alice' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `alice-${randomUUID().slice(0, 8)}`,
  );
  const aliceTeam = makeTeam(alice.id, 'alice-reviewer');
  withScopedAuthority(t, automation.id, [aliceTeam]);

  const runId = await createStaticReviewRunAtGate(t, {
    nativeOwnerId: automation.id,
    requester: alice,
    delegated: true,
  });
  const before = getRun(runId)!;
  assert.equal(before.nativeOwnerPrincipalId, automation.id);
  assert.equal(before.createdByPrincipalId, automation.id);
  assert.equal(before.requestedByPrincipalId, alice.id);

  const execution = holdWorkspaceReview(runId);
  const decision = await waitForOpenReviewDecision(runId);
  runWithSessionOriginator(alice, () => recordDecisionResolution(runId, decision.id, 'post'));
  assert.equal(resolveEngineDecision(decision.id, 'post'), true);
  assert.equal((await execution).action, 'post');

  const after = getRun(runId)!;
  const resolved = after.decisions.find((entry) => entry.id === decision.id)!;
  assert.equal(resolved.resolvedByPrincipalId, alice.id);
  assert.equal(after.reviewPublication?.gate?.publication.ownerId, alice.id);
  assert.equal(after.reviewPublication?.gate?.publication.ownerGeneration, undefined);
  assert.equal(after.reviewPublication?.gate?.publication.policy.enabled, true);
  assert.equal(after.reviewPublication?.gate?.publication.policy.teamId, aliceTeam.id);
  assert.equal(after.reviewPublication?.gate?.publication.policy.account?.login, 'alice-reviewer');
});

test('delegated review approved by a replacement-generation human binds exact generation and ignores retired teams (FSR-12)', async (t) => {
  const automation = auth.writer.createPrincipal(
    { type: 'service', displayName: 'Automation' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `farm-automation-${randomUUID().slice(0, 8)}`,
  );
  auth.writer.issueCredential(automation.id, 'automation');
  const aliceId = `alice-reused-${randomUUID().slice(0, 8)}`;
  auth.writer.createPrincipal(
    { type: 'person', displayName: 'Alice v0' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    aliceId,
  );
  auth.writer.retirePrincipals([aliceId]);
  const aliceV1 = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Alice v1' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    aliceId,
    { reuseRetiredId: true },
  );
  assert.equal(aliceV1.generation, 1);

  const retiredTeam = makeTeam(aliceId, 'alice-v0-retired');
  const currentTeam = makeTeam(aliceId, 'alice-v1-current', 1);
  withScopedAuthority(t, automation.id, [retiredTeam, currentTeam]);

  const runId = await createStaticReviewRunAtGate(t, {
    nativeOwnerId: automation.id,
    requester: aliceV1,
    delegated: true,
  });
  const execution = holdWorkspaceReview(runId);
  const decision = await waitForOpenReviewDecision(runId);
  runWithSessionOriginator(aliceV1, () => recordDecisionResolution(runId, decision.id, 'post'));
  assert.equal(resolveEngineDecision(decision.id, 'post'), true);
  assert.equal((await execution).action, 'post');

  const after = getRun(runId)!;
  const resolved = after.decisions.find((entry) => entry.id === decision.id)!;
  assert.equal(resolved.resolvedByPrincipalId, aliceId);
  assert.equal(resolved.resolvedByPrincipalGeneration, 1);
  assert.equal(after.reviewPublication?.gate?.publication.ownerId, aliceId);
  assert.equal(after.reviewPublication?.gate?.publication.ownerGeneration, 1);
  assert.equal(after.reviewPublication?.gate?.publication.policy.teamId, currentTeam.id);
  assert.equal(
    after.reviewPublication?.gate?.publication.policy.account?.login,
    'alice-v1-current',
  );
});

test('human-owned run approved by its owner publishes using the owner PR team', async (t) => {
  const alice = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Alice owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `alice-owner-${randomUUID().slice(0, 8)}`,
  );
  const aliceTeam = makeTeam(alice.id, 'alice-owner-gh');
  withScopedAuthority(t, alice.id, [aliceTeam]);

  const runId = await createStaticReviewRunAtGate(t, { nativeOwnerId: alice.id });
  const execution = holdWorkspaceReview(runId);
  const decision = await waitForOpenReviewDecision(runId);
  runWithSessionOriginator(alice, () => recordDecisionResolution(runId, decision.id, 'post'));
  assert.equal(resolveEngineDecision(decision.id, 'post'), true);
  assert.equal((await execution).action, 'post');

  const after = getRun(runId)!;
  assert.equal(after.reviewPublication?.gate?.publication.ownerId, alice.id);
  assert.equal(after.reviewPublication?.gate?.publication.policy.teamId, aliceTeam.id);
  assert.equal(after.reviewPublication?.gate?.publication.policy.account?.login, 'alice-owner-gh');
});

test('multi-user isolation (FSR-12): bob cannot publish a delegated run using alice PR team', async (t) => {
  const automation = auth.writer.createPrincipal(
    { type: 'service', displayName: 'Automation' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `farm-automation-${randomUUID().slice(0, 8)}`,
  );
  auth.writer.issueCredential(automation.id, 'automation');
  const alice = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Alice' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `alice-${randomUUID().slice(0, 8)}`,
  );
  const bob = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Bob' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `bob-${randomUUID().slice(0, 8)}`,
  );
  const aliceTeam = makeTeam(alice.id, 'alice-only');
  withScopedAuthority(t, automation.id, [aliceTeam]);

  const runId = await createStaticReviewRunAtGate(t, {
    nativeOwnerId: automation.id,
    requester: alice,
    delegated: true,
  });
  const execution = holdWorkspaceReview(runId);
  const first = await waitForOpenReviewDecision(runId);
  runWithSessionOriginator(bob, () => recordDecisionResolution(runId, first.id, 'post'));
  assert.equal(resolveEngineDecision(first.id, 'post'), true);

  const retry = await waitForOpenReviewDecision(runId);
  assert.notEqual(retry.id, first.id, 'failed publish re-presents the gate');
  assert.match(getRun(runId)!.error ?? '', /needs an owned PR team/);
  assert.equal(getRun(runId)!.reviewPublication?.gate, undefined);

  runWithSessionOriginator(bob, () => recordDecisionResolution(runId, retry.id, 'dismiss'));
  assert.equal(resolveEngineDecision(retry.id, 'dismiss'), true);
  assert.equal((await execution).action, 'dismiss');
  assert.equal(getRun(runId)!.reviewPublication?.gate?.publication.policy.enabled, false);
  assert.equal(getRun(runId)!.reviewPublication?.gate?.publication.ownerId, bob.id);
});

test('multi-user isolation (FSR-12): bob cannot publish an alice-owned human run using alice PR team', async (t) => {
  const alice = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Alice' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `alice-human-${randomUUID().slice(0, 8)}`,
  );
  const bob = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Bob' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `bob-human-${randomUUID().slice(0, 8)}`,
  );
  const aliceTeam = makeTeam(alice.id, 'alice-human-gh');
  withScopedAuthority(t, alice.id, [aliceTeam]);

  const runId = await createStaticReviewRunAtGate(t, { nativeOwnerId: alice.id });
  const execution = holdWorkspaceReview(runId);
  const first = await waitForOpenReviewDecision(runId);
  runWithSessionOriginator(bob, () => recordDecisionResolution(runId, first.id, 'post'));
  assert.equal(resolveEngineDecision(first.id, 'post'), true);

  const retry = await waitForOpenReviewDecision(runId);
  assert.notEqual(retry.id, first.id);
  assert.match(getRun(runId)!.error ?? '', /needs an owned PR team/);
  assert.equal(getRun(runId)!.reviewPublication?.gate, undefined);

  runWithSessionOriginator(bob, () => recordDecisionResolution(runId, retry.id, 'dismiss'));
  assert.equal(resolveEngineDecision(retry.id, 'dismiss'), true);
  assert.equal((await execution).action, 'dismiss');
});

test('service native-owner fallback uses a bot team only while the approving principal stays authorized', async (t) => {
  const automation = auth.writer.createPrincipal(
    { type: 'service', displayName: 'Automation' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `farm-automation-${randomUUID().slice(0, 8)}`,
  );
  auth.writer.issueCredential(automation.id, 'automation');
  const bob = auth.writer.createPrincipal(
    { type: 'person', displayName: 'Bob' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    `bob-fallback-${randomUUID().slice(0, 8)}`,
  );
  const botTeam = makeTeam(automation.id, 'review-bot');
  withScopedAuthority(t, automation.id, [botTeam]);

  const allowedRunId = await createStaticReviewRunAtGate(t, {
    nativeOwnerId: automation.id,
    requester: bob,
    delegated: true,
  });
  const allowedExecution = holdWorkspaceReview(allowedRunId);
  const allowedDecision = await waitForOpenReviewDecision(allowedRunId);
  runWithSessionOriginator(bob, () =>
    recordDecisionResolution(allowedRunId, allowedDecision.id, 'post'),
  );
  assert.equal(resolveEngineDecision(allowedDecision.id, 'post'), true);
  assert.equal((await allowedExecution).action, 'post');
  const published = getRun(allowedRunId)!;
  assert.equal(published.reviewPublication?.gate?.publication.ownerId, automation.id);
  assert.equal(published.reviewPublication?.gate?.publication.policy.teamId, botTeam.id);

  // Revoke bob's admin authority: fallback to the service owner must fail closed.
  auth.writer.revokeRole(bob.id, 'admin', { kind: 'global' });
  const revokedRunId = await createStaticReviewRunAtGate(t, {
    nativeOwnerId: automation.id,
    delegated: false,
  });
  const revokedExecution = holdWorkspaceReview(revokedRunId);
  const revokedFirst = await waitForOpenReviewDecision(revokedRunId);
  runWithSessionOriginator(bob, () =>
    recordDecisionResolution(revokedRunId, revokedFirst.id, 'post'),
  );
  assert.equal(resolveEngineDecision(revokedFirst.id, 'post'), true);
  const revokedRetry = await waitForOpenReviewDecision(revokedRunId);
  assert.match(getRun(revokedRunId)!.error ?? '', /no longer has automation authority/);
  assert.equal(getRun(revokedRunId)!.reviewPublication?.gate, undefined);

  runWithSessionOriginator(bob, () =>
    recordDecisionResolution(revokedRunId, revokedRetry.id, 'dismiss'),
  );
  assert.equal(resolveEngineDecision(revokedRetry.id, 'dismiss'), true);
  assert.equal((await revokedExecution).action, 'dismiss');
});
