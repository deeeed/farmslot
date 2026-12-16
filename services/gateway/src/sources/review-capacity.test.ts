import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import {
  type PRTeamProfile,
  reviewPublicationPolicyForRun,
  type SourceLock,
} from '@farmslot/protocol';

import type { QueueRecord } from '../backlog/dispatch-queue.js';

// Host probing is out of scope; the Sources planning refusal and its queue fallback are proven.
mock.module('../runners/native/review-health.js', {
  namedExports: { assertReviewNativeRunnerHealthy: async () => {} },
});

const root = await mkdtemp(path.join(os.tmpdir(), 'source-review-capacity-'));
const pack = path.join(root, 'pack');
for (const directory of ['shared/review-pr', 'templates/prompts'])
  await mkdir(path.join(pack, directory), { recursive: true });
for (const directory of ['pool', 'home', 'scripts', 'services/gateway'])
  await mkdir(path.join(root, directory), { recursive: true });
await writeFile(path.join(pack, 'templates/prompts/worker-dispatch.md'), 'Read {{task_file}}.\n');
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(
  path.join(pack, 'shared/review-pr/default.md'),
  '---\nplatforms: [cli]\n---\n\n- [ ] Review.\n',
);
await writeFile(
  path.join(pack, 'project.json'),
  JSON.stringify({
    name: 'demo',
    repo_url: 'https://github.com/example/app.git',
    ci: { repo: 'example/app' },
    static_review: { template_id: 'review-pr/default' },
    execution_templates: {
      sources: [{ id: 'workspace:shared', kind: 'workspace', root: { projectPath: 'shared' } }],
    },
  }),
);
await writeFile(
  path.join(root, 'pool/one.json'),
  JSON.stringify({
    machine: 'one',
    project: 'demo',
    host: 'localhost',
    platform: 'cli',
    slots: [],
    review_workspaces: { max_concurrent: 1 },
  }),
);
await writeFile(
  path.join(root, 'sources.json'),
  JSON.stringify({ packs: { demo: { sourceId: 'pack', entry: '.' } } }),
);
Object.assign(process.env, {
  FARMSLOT_ROOT: root,
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
  FARMSLOT_SOURCES_CONFIG: path.join(root, 'sources.json'),
  FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
});
await import('../runtime/mock-pty.test-support.js');
const { SourceMaterializer, sourceLockDigest } = await import('@farmslot/slot-config/sources');
const { SourceAuthority } = await import('./authority.js');
const { initializeSources, stopSourceReconciliation } = await import('./runtime.js');
const { sourceTestLock, sourceTestMaterialization } = await import('./source.test-support.js');
const { createRun, deleteRun, getAllRuns, updateRun } = await import('../runs/store.js');
const { runCreate } = await import('../methods/run.js');
const { dispatchQueueAdd } = await import('../methods/dispatch/queue.js');
const queue = await import('../backlog/dispatch-queue.js');
const { queuedCreatorSourcePlanning, setQueuedCreatorAuthorizer } =
  await import('../backlog/queued-creator.js');
const { teardownReviewWorkspace } = await import('../review-workspaces/pipeline.js');
const { initPRQueueAdmission } = await import('../backlog/pr-admission.js');
const { setDirectPublicationAuthority } = await import('../review-publication/direct.js');
const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { authorizeQueuedOriginator } = await import('../security/authorization.js');
const { runWithSessionOriginator, runWithSystemOriginator } =
  await import('../security/work-originator.js');
const { loadProjectConfig } = await import('../fleet/state.js');
// The real auth store resolves the queued creator at fire time, as the gateway does.
const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: path.join(root, 'home') });
const owner = auth.writer.createPrincipal({ type: 'service', displayName: 'Queued creator' }, [
  { role: 'admin', scope: { kind: 'global' } },
]);
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
after(async () => {
  setQueuedCreatorAuthorizer(undefined);
  await queue.resetDispatchQueueForTests();
  await rm(root, { recursive: true, force: true });
});

async function startSources(t: TestContext) {
  // Only the source backing IO is replaced; planning, admission and the queue are real.
  t.mock.method(SourceAuthority, 'open', async () => ({
    configuration: { packs: { demo: { sourceId: 'pack', entry: '.' } } },
    lock: async (context: { nodeId?: string; runId?: string }) => {
      // Planning also reads the farm pack; both bind the fixture source.
      const { digest: _digest, ...content } = sourceTestLock(context.nodeId, context.runId ?? null);
      content.packBindings = {
        ...content.packBindings,
        'farmslot-farm': content.packBindings.demo,
      };
      return { ...content, digest: sourceLockDigest(content) };
    },
    projectSelectionKey: () => 'fixture',
    withCurrentLock: async (_lock: SourceLock, create: () => Promise<unknown>) => create(),
    completeRunCreation: async () => {},
    recoverRunCreations: async () => {},
    startReconciliation: () => () => {},
    observe: () => () => {},
    activatedAt: () => '2020-01-01T00:00:00Z',
  }));
  t.mock.method(SourceMaterializer.prototype, 'materialize', async (lock: SourceLock) => ({
    ...sourceTestMaterialization(lock, 'gateway'),
    roots: { pack },
  }));
  await initializeSources();
  t.after(() => stopSourceReconciliation());
}

test('a full machine under Sources refuses with its typed capacity error, queues, and starts as the stored creator', async (t) => {
  await startSources(t);
  const review = {
    flowType: 'review-pr' as const,
    project: 'demo',
    mode: 'autonomous' as const,
    reviewWorkspaceTarget: { machine: 'one' },
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'high',
    transport: 'native' as const,
    publishReview: false,
  };
  const busy = createRun(
    { ...review, ticketOrPr: 'example/app#1' },
    { nativeOwnerPrincipalId: owner.id, deferBackgroundPersist: true },
  );
  t.after(async () => {
    updateRun(busy.id, { status: 'cancelled' });
    await deleteRun(busy.id);
  });
  await assert.rejects(
    runWithSessionOriginator(owner, () =>
      runCreate({ ...review, ticketOrPr: 'example/app#2' }, () => {}),
    ),
    { code: 'REVIEW_WORKSPACE_CAPACITY', message: 'Review capacity is full on one' },
  );
  const queued = await runWithSessionOriginator(owner, () =>
    dispatchQueueAdd({ ...review, ticketOrPr: 'example/app#2' }),
  );
  t.after(() => queue.removeQueueItemInternalNow(queued.item.id, 'test-cleanup'));
  assert.equal(queued.item.publishReview, false);

  // The gateway's queue handoff, reduced to its order: preflight as the stored creator,
  // then re-authorize and create the Run, then drop the queue row.
  setQueuedCreatorAuthorizer(auth);
  queue.initDispatchQueue(
    () => {},
    async (item: QueueRecord) => {
      const planning = await queuedCreatorSourcePlanning(item, item.originator);
      await planning.withSourceRequestPlanning(
        planning.queuedSourceCreationRequest(item),
        'queue',
        () => loadProjectConfig(item.project),
      );
      const creator = authorizeQueuedOriginator(auth, item.originator, item.id, undefined);
      await runWithSessionOriginator(creator, () =>
        runCreate(queue.queuedRunCreateParams(item, undefined), () => {}, { awaitPersist: true }),
      );
      await queue.removeQueueItemInternalNow(item.id, 'dispatch-created');
    },
  );
  await runWithSystemOriginator(() => queue.tryDispatchNext());
  assert.equal(queue.listItems().length, 1, 'capacity is still full');

  // Real release: the cancelled, never-allocated reviewer wakes the queue on teardown.
  updateRun(busy.id, { status: 'cancelled' });
  await teardownReviewWorkspace(busy.id);
  const created = () => getAllRuns().find((run) => run.ticketOrPr === 'example/app#2');
  // Polls until the handoff lands; the bound only limits a failing run.
  const deadline = Date.now() + 10_000;
  while ((!created() || queue.listItems().length) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const run = created();
  assert(run, `queued review did not start: ${queue.listItems()[0]?.waitingReason}`);
  t.after(async () => {
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  });
  assert.equal(queue.listItems().length, 0, 'the queue row is removed after the Run exists');
  assert.equal(run.nativeOwnerPrincipalId, owner.id);
  assert.equal(run.reviewWorkspaceTarget?.machine, 'one');
  assert.equal(run.reviewPublication?.direct?.requested, false);
});

test('an automated PR-rule review on a two-team Sources farm starts with the team bound in its PR work', async (t) => {
  await startSources(t);
  // Both owned teams match example/app and ask to publish, so a direct review would need an
  // explicit team; the PR rule already froze team-b into its PR work.
  const team = (id: string, login: string): PRTeamProfile => ({
    id,
    ownerId: owner.id,
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    config: {
      name: id,
      account: { host: 'github.com', login },
      sources: [{ kind: 'repository', repo: 'example/app' }],
      predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
      repositories: [
        { repo: 'example/app', project: 'demo', reviewProfile: 'standard', excludedLabels: [] },
      ],
      review: { mode: 'cold', publishReview: true },
      execution: {
        workspacePolicy: { kind: 'exact', machine: 'one' },
        transport: 'native',
        models: [{ runner: 'codex', model: 'gpt-6-astra', effort: 'high', mode: 'cold' }],
      },
      githubTeams: [],
      notificationPrincipalIds: [],
    },
  });
  const teams = [team('team-a', 'a-bot'), team('team-b', 'b-bot')];
  setDirectPublicationAuthority({ teams: () => teams, authorize: () => {} });
  const choice = { machine: 'one', runner: 'codex', model: 'gpt-6-astra', effort: 'high' };
  // The PR-rule service owns this admission boundary; its frozen choice is all it supplies here.
  initPRQueueAdmission('review', {
    prepare: async () => ({
      ready: true,
      choices: [{ ...choice, mode: 'cold', transport: 'native' }],
      pinnedSlotSelection: false,
    }),
    refreshBeforeCreate: async () => {},
    assertCurrent: () => {},
    created: async () => {},
  });
  const prWork = {
    kind: 'review' as const,
    id: 'review:rule-intent',
    sourceId: 'rule-intent',
    pr: { host: 'github.com', repo: 'example/app', number: 3 },
    headSha: 'a'.repeat(40),
    review: { profile: 'standard', ownerId: owner.id, options: { mode: 'cold' as const } },
    publication: {
      enabled: true,
      source: 'team' as const,
      teamId: 'team-b',
      account: { host: 'github.com', login: 'b-bot' },
    },
  };
  const busy = createRun(
    {
      flowType: 'review-pr',
      project: 'demo',
      ticketOrPr: 'example/app#4',
      reviewWorkspaceTarget: { machine: 'one' },
      ...choice,
      transport: 'native',
    },
    { nativeOwnerPrincipalId: owner.id, deferBackgroundPersist: true },
  );
  t.after(() => deleteRun(busy.id));
  updateRun(busy.id, { status: 'reviewing' });
  let handedOff!: () => void;
  const handoff = new Promise<void>((resolve) => (handedOff = resolve));
  setQueuedCreatorAuthorizer(auth);
  queue.initDispatchQueue(
    () => {},
    async (item: QueueRecord) => {
      const planning = await queuedCreatorSourcePlanning(item, item.originator);
      await planning.withSourceRequestPlanning(
        planning.queuedSourceCreationRequest(item),
        'queue',
        () => loadProjectConfig(item.project),
      );
      const creator = authorizeQueuedOriginator(auth, item.originator, item.id, undefined);
      await runWithSessionOriginator(creator, () =>
        runCreate(queue.queuedRunCreateParams(item, undefined), () => {}, {
          prWork: item.prWork,
          awaitPersist: true,
          // The gateway attaches the frozen PR work to the Run the same way.
          afterCreateSync: (created) => {
            created.prWork = structuredClone(item.prWork);
          },
        }),
      );
      await queue.removeQueueItemInternalNow(item.id, 'dispatch-created');
      handedOff();
    },
  );
  // Enqueued the way pr-rules/dispatch.ts does, as the rule owner, with no public team field.
  const queued = queue.addItem(
    {
      prWork,
      flowType: 'review-pr',
      project: 'demo',
      ticketOrPr: 'example/app#3',
      reviewWorkspaceTarget: { machine: 'one' },
      ...choice,
      transport: 'native',
      completionPolicy: 'artifact-only',
      reviewMode: 'cold',
      mode: 'autonomous',
      autoDispatch: false,
    },
    { kind: 'principal', principalId: owner.id },
  );
  t.after(() => queue.removeQueueItemInternalNow(queued.id, 'test-cleanup'));
  await runWithSystemOriginator(() => queue.tryDispatchNext());
  assert.equal(queue.listItems().length, 1, 'the active review holds the only slot');
  // Capacity opens through the real release path, which wakes the queue.
  updateRun(busy.id, { status: 'cancelled' });
  await teardownReviewWorkspace(busy.id);
  let bound: NodeJS.Timeout | undefined;
  await Promise.race([handoff, new Promise((resolve) => (bound = setTimeout(resolve, 10_000)))]);
  clearTimeout(bound);
  const run = getAllRuns().find((entry) => entry.ticketOrPr === 'example/app#3');
  assert(run, `PR-rule review did not start: ${queue.listItems()[0]?.waitingReason}`);
  t.after(async () => {
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  });
  assert.equal(queue.listItems().length, 0, 'the queue row is removed after the Run exists');
  assert.equal(run.prWork?.publication?.teamId, 'team-b');
  assert.equal(run.reviewPublication?.direct, undefined, 'no direct team selection ran');
  assert.equal(reviewPublicationPolicyForRun(run)?.teamId, 'team-b');
});
