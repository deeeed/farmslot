import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import type { Principal, PRTeamProfile, RunReviewResult } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

// Host probing is out of scope here; capacity and the queue wake are what this suite proves.
mock.module('../runners/native/review-health.js', {
  namedExports: { assertReviewNativeRunnerHealthy: async () => {} },
});

const root = mkdtempSync(path.join(tmpdir(), 'review-queue-wake-'));
for (const directory of ['scripts', 'services/gateway', 'pool', 'projects/farm/shared/review-pr'])
  mkdirSync(path.join(root, directory), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Isolated fixture\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
writeFileSync(
  path.join(root, 'projects/farm/shared/review-pr/default.md'),
  '---\nplatforms: [cli]\n---\n\n- [ ] Review.\n',
);
writeFileSync(
  path.join(root, 'projects/farm/project.json'),
  JSON.stringify({
    name: 'farm',
    repo_url: 'https://github.com/example/app.git',
    ci: { repo: 'example/app' },
    static_review: { template_id: 'review-pr/default' },
    execution_templates: {
      sources: [{ id: 'workspace:shared', kind: 'workspace', root: { projectPath: 'shared' } }],
    },
  }),
);
writeFileSync(
  path.join(root, 'pool/one.json'),
  JSON.stringify({
    machine: 'one',
    project: 'farm',
    host: 'localhost',
    platform: 'cli',
    slots: [],
    review_workspaces: { max_concurrent: 1 },
  }),
);
Object.assign(process.env, {
  FARMSLOT_ROOT: root,
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'owner',
  FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
});
after(() => rmSync(root, { recursive: true, force: true }));
const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
const { dispatchQueueAdd } = await import('../methods/dispatch/queue.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { hasEngineDecisionWaiter, resolveEngineDecision } =
  await import('../run-engine/engine-decisions.js');
const queue = await import('../backlog/dispatch-queue.js');
const { holdWorkspaceReview } = await import('./gate.js');
const { runCreate } = await import('../methods/run.js');
const { setDirectPublicationAuthority } = await import('../review-publication/direct.js');
// Two owned teams both match example/app, so only an explicit reviewTeamId selects one.
const team = (id: string, login: string): PRTeamProfile => ({
  id,
  ownerId: 'owner',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  config: {
    name: id,
    account: { host: 'github.com', login },
    sources: [{ kind: 'repository', repo: 'example/app' }],
    predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
    repositories: [
      { repo: 'example/app', project: 'farm', reviewProfile: 'standard', excludedLabels: [] },
    ],
    execution: {
      workspacePolicy: { kind: 'exact', machine: 'one' },
      transport: 'native',
      models: [{ runner: 'codex', model: 'gpt-6-astra', effort: 'high', mode: 'cold' }],
    },
    githubTeams: [],
    notificationPrincipalIds: [],
  },
});
setDirectPublicationAuthority({
  teams: (ownerId) =>
    ownerId === 'owner' ? [team('team-a', 'a-bot'), team('team-b', 'b-bot')] : [],
  authorize: () => {},
});
const owner: Principal = {
  id: 'owner',
  subject: { type: 'service', displayName: 'Owner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const review = {
  flowType: 'review-pr' as const,
  project: 'farm',
  mode: 'autonomous' as const,
  reviewWorkspaceTarget: { machine: 'one' },
  runner: 'codex',
  model: 'gpt-6-astra',
  effort: 'high',
  transport: 'native' as const,
};

test('a reviewer idle at its posting decision starts the queued review with its selected team', async (t) => {
  const busy = createRun(
    { ...review, ticketOrPr: 'example/app#1' },
    { nativeOwnerPrincipalId: 'owner', deferBackgroundPersist: true },
  );
  t.after(async () => {
    updateRun(busy.id, { status: 'cancelled' });
    await deleteRun(busy.id);
  });
  updateRun(busy.id, { status: 'reviewing' });
  const dispatched: string[] = [];
  let handedOff!: () => void;
  const handoff = new Promise<void>((resolve) => (handedOff = resolve));
  // Real Run creation from the queued record, then the row drop, as the gateway hands off.
  queue.initDispatchQueue(
    () => {},
    async (item) => {
      const { run } = await runWithSessionOriginator(owner, () =>
        runCreate(queue.queuedRunCreateParams(item, undefined), () => {}, { awaitPersist: true }),
      );
      dispatched.push(run.id);
      await queue.removeQueueItemInternalNow(item.id, 'dispatch-created');
      handedOff();
    },
  );
  const queued = await runWithSessionOriginator(owner, () =>
    dispatchQueueAdd({
      ...review,
      ticketOrPr: 'example/app#2',
      publishReview: true,
      reviewTeamId: 'team-b',
    }),
  );
  t.after(() => queue.removeQueueItemInternalNow(queued.item.id, 'test-cleanup'));
  await queue.tryDispatchNext();
  assert.deepEqual(dispatched, [], 'the active reviewer holds the only review slot');

  const at = new Date().toISOString();
  const result: RunReviewResult = {
    recommendation: 'APPROVE',
    reviewMd: 'Saved.',
    lineComments: [],
  };
  mkdirSync(path.join(root, 'task'), { recursive: true });
  writeFileSync(path.join(root, 'task/TASK.md'), '# Saved static review\n');
  updateRun(busy.id, {
    taskFile: path.join(root, 'task/TASK.md'),
    reviewResult: result,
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
      workspaceId: 'busy-workspace',
      machine: 'one',
      executionNodeId: 'local',
      checkoutPath: path.join(root, 'checkout'),
      taskPath: path.join(root, 'task'),
      artifactPath: path.join(root, 'task/artifacts'),
      retainedAt: at,
      cleanedAt: at,
    },
  });
  // No explicit dispatch call follows: the posting gate's wait must wake the queue itself.
  const gate = holdWorkspaceReview(busy.id);
  // Resolves when the handoff completes; the bound only limits a failing run.
  let bound: NodeJS.Timeout | undefined;
  await Promise.race([handoff, new Promise((resolve) => (bound = setTimeout(resolve, 10_000)))]);
  clearTimeout(bound);
  assert.equal(dispatched.length, 1);
  assert.equal(queue.listItems().length, 0, 'the queue row is dropped after the Run exists');
  const started = getRun(dispatched[0])!;
  t.after(async () => {
    updateRun(started.id, { status: 'cancelled' });
    await deleteRun(started.id);
  });
  assert.equal(started.ticketOrPr, 'example/app#2');
  assert.equal(started.reviewPublication?.direct?.policy.teamId, 'team-b');
  assert.equal(started.reviewPublication?.direct?.policy.account?.login, 'b-bot');
  assert.equal(getRun(busy.id)!.status, 'human-gating');
  const decision = getRun(busy.id)!.decisions.find((entry) => !entry.resolvedAt)!;
  assert(hasEngineDecisionWaiter(decision.id));
  // A cancelled run ends the gate instead of asking again.
  updateRun(busy.id, { status: 'cancelled' });
  resolveEngineDecision(decision.id, 'superseded');
  await assert.rejects(gate);
});
