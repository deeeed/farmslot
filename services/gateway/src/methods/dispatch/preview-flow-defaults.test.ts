import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { Principal } from '@farmslot/protocol';

import '../../runtime/mock-pty.test-support.js';

import { startGitHubFixture } from '../../integrations/github-test-fixtures.js';

// A clean install writes `defaults["fix-bug"]` into project.json and leaves pool slots without
// a runner or model: preview and run creation must pick the project default, not the built-in runner.
const root = mkdtempSync(path.join(tmpdir(), 'preview-flow-defaults-'));
after(() => rmSync(root, { recursive: true, force: true }));
for (const directory of ['scripts', 'services/gateway', 'pool', 'projects/farm', 'repo', 'bin'])
  mkdirSync(path.join(root, directory), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Isolated fixture\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
writeFileSync(
  path.join(root, 'bin/gh'),
  `#!/usr/bin/env node\nif (process.argv[2] !== 'auth') process.exit(1);\nprocess.stdout.write('fixture-token');\n`,
  { mode: 0o700 },
);
// The issue is read from this fixture; writes are refused.
const github = await startGitHubFixture((request) =>
  request.method === 'GET' || request.path === '/graphql'
    ? {
        body: {
          number: 7,
          title: 'Fixture bug',
          state: 'open',
          body: '',
          user: { login: 'fixture' },
          labels: [],
        },
      }
    : { status: 500, body: { message: 'Fixture refuses writes' } },
);
after(() => github.close());
const flowDefault = { runner: 'pi', model: 'litellm/fixture-flash' };
const writeProject = (defaults: Record<string, typeof flowDefault>) =>
  writeFileSync(
    path.join(root, 'projects/farm/project.json'),
    JSON.stringify({
      name: 'farm',
      repo_url: 'https://github.com/example/app.git',
      ci: { repo: 'example/app' },
      defaults,
    }),
  );
writeProject({ 'fix-bug': flowDefault });
const machines = { runtime: 'runtime-host', other: 'other-host' };
// FIND_SLOT fetches each candidate's default branch, so every slot is a real clone of one origin.
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args],
    {
      cwd,
      stdio: 'ignore',
    },
  );
git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
git(root, 'clone', '-q', 'origin.git', 'seed');
git(path.join(root, 'seed'), 'commit', '-q', '--allow-empty', '-m', 'init');
git(path.join(root, 'seed'), 'push', '-q', 'origin', 'HEAD:main');
for (const slot of Object.keys(machines)) git(root, 'clone', '-q', 'origin.git', `repo-${slot}`);
for (const [slot, machine] of Object.entries(machines))
  writeFileSync(
    path.join(root, `pool/${slot}.json`),
    JSON.stringify({
      machine,
      project: 'farm',
      host: 'localhost',
      platform: 'cli',
      slots: [{ id: slot, enabled: true, repo: path.join(root, `repo-${slot}`), session: slot }],
    }),
  );
const slotStatus = (runner: string | null, model: string | null) =>
  writeFileSync(
    path.join(root, 'fixture-status.json'),
    JSON.stringify({
      checked_at: new Date().toISOString(),
      slots: Object.entries(machines).map(([slot, machine]) => ({
        slot,
        machine,
        project: 'farm',
        platform: 'cli',
        enabled: true,
        lifecycle: 'ready',
        agent: 'idle',
        branch: 'main',
        runner,
        model,
      })),
    }),
  );
slotStatus(null, null);
Object.assign(process.env, {
  FARMSLOT_ROOT: root,
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
  FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'fixture-status.json'),
  PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
  FARMSLOT_GITHUB_API_URL: github.origin,
});
const { dispatchPreview } = await import('./preview.js');
const { nodeModelCatalogs } = await import('../../runners/model-catalog.js');
const { runCreate } = await import('../run.js');
const { deleteRun } = await import('../../runs/store.js');
const { buildDispatchPreviewParamsForRun, resolveRunDispatchRunnerModel, runExplicitRunnerModel } =
  await import('../../run-engine/dispatch-policy.js');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');
const owner: Principal = {
  id: 'owner',
  subject: { type: 'service', displayName: 'Owner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const asOwner = <T>(operation: () => T) => runWithSessionOriginator(owner, operation);
const request = {
  flowType: 'fix-bug' as const,
  project: 'farm',
  ticketOrPr: 'https://github.com/example/app/issues/7',
  mode: 'autonomous' as const,
};
const execution = ({ preview }: { preview: { runner: string; model: string } }) => ({
  runner: preview.runner,
  model: preview.model,
});

test('preview and run creation take project defaults[flowType] for a slot without a runner', async (t) => {
  assert.deepEqual(execution(await asOwner(() => dispatchPreview(request))), flowDefault);

  // FIND_SLOT previews the created run and keeps that runner and model.
  const { run } = await asOwner(() => runCreate(request, () => {}, { awaitPersist: true }));
  t.after(async () => {
    run.status = 'cancelled';
    await deleteRun(run.id);
  });
  assert.equal(run.metrics.runner, null);
  const preview = await asOwner(() =>
    dispatchPreview({ ...buildDispatchPreviewParamsForRun(run), ...runExplicitRunnerModel(run) }),
  );
  assert.deepEqual(resolveRunDispatchRunnerModel(run, preview.preview), flowDefault);
});

test('explicit runner/model and a slot runner still take precedence over the project default', async (t) => {
  assert.deepEqual(
    execution(await asOwner(() => dispatchPreview({ ...request, runner: 'codex' }))).runner,
    'codex',
  );
  assert.deepEqual(
    execution(await asOwner(() => dispatchPreview({ ...request, model: 'litellm/other' }))),
    { runner: 'pi', model: 'litellm/other' },
  );
  slotStatus('claude', 'sonnet');
  t.after(() => slotStatus(null, null));
  assert.deepEqual(execution(await asOwner(() => dispatchPreview(request))), {
    runner: 'claude',
    model: 'sonnet',
  });
  // Another flow without a project default keeps the built-in fallback.
  slotStatus(null, null);
  assert.equal(
    execution(await asOwner(() => dispatchPreview({ ...request, flowType: 'dev' }))).runner,
    'claude',
  );
});

test('a project defaults.fix entry (the launch key for fix-bug) also applies', async (t) => {
  writeProject({ fix: flowDefault });
  t.after(() => writeProject({ 'fix-bug': flowDefault }));
  assert.deepEqual(execution(await asOwner(() => dispatchPreview(request))), flowDefault);
  // The exact flow type wins over the launch key when both are present.
  const exact = { runner: 'pi', model: 'litellm/exact' };
  writeProject({ fix: flowDefault, 'fix-bug': exact });
  assert.deepEqual(execution(await asOwner(() => dispatchPreview(request))), exact);
});

test('placement checks the project default model against each node catalog', async () => {
  // Without catalog evidence either slot is eligible; list the model only on the other node.
  const unlisted = (await asOwner(() => dispatchPreview(request))).preview.slotId!;
  const listed = unlisted === 'runtime' ? 'other' : 'runtime';
  nodeModelCatalogs.record('pi', machines[unlisted as keyof typeof machines], ['litellm/other']);
  nodeModelCatalogs.record('pi', machines[listed as keyof typeof machines], [flowDefault.model]);
  const placed = await asOwner(() => dispatchPreview(request));
  assert.equal(placed.preview.slotId, listed);
  assert.deepEqual(execution(placed), flowDefault);
});

test('FIND_SLOT places a clean runnerless fix-bug run on the node listing the default model', async (t) => {
  const { executeFindSlotStep } = await import('../../run-engine/find-slot-step.js');
  const { setRunFlags } = await import('../../run-engine/orchestrator.js');
  const { requiresCollisionPrecheck } = await import('../../run-engine/decision-replay.js');
  const { determineSelectionMethodForRun } = await import('../../run-engine/dispatch-policy.js');
  const { createEngineDecision, handleCollisionDecision } =
    await import('../../run-engine/engine-decisions.js');
  const { getRun } = await import('../../runs/store.js');
  // Without catalog evidence FIND_SLOT ranks `runtime` first; only `other` lists the model.
  nodeModelCatalogs.record('pi', machines.runtime, ['litellm/other']);
  nodeModelCatalogs.record('pi', machines.other, [flowDefault.model]);
  const { run } = await asOwner(() => runCreate(request, () => {}, { awaitPersist: true }));
  t.after(async () => {
    getRun(run.id)!.status = 'cancelled';
    await deleteRun(run.id);
  });
  const result = await asOwner(() =>
    executeFindSlotStep(run.id, getRun(run.id)!, 0, {
      broadcastFn: () => {},
      buildDispatchPreviewParamsForRun,
      createEngineDecision,
      determineSelectionMethodForRun,
      handleCollisionDecision,
      requiresCollisionPrecheck,
      resolveRunDispatchRunnerModel,
      setRunFlags,
    }),
  );
  assert.equal(result.outputs?.selectedSlot, 'other');
  const { runner, model } = getRun(run.id)!.metrics;
  assert.deepEqual({ runner, model }, flowDefault);
});
