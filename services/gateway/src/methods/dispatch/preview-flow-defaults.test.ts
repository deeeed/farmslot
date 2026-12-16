import assert from 'node:assert/strict';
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
writeFileSync(
  path.join(root, 'projects/farm/project.json'),
  JSON.stringify({
    name: 'farm',
    repo_url: 'https://github.com/example/app.git',
    ci: { repo: 'example/app' },
    defaults: { 'fix-bug': flowDefault },
  }),
);
writeFileSync(
  path.join(root, 'pool/runtime.json'),
  JSON.stringify({
    machine: 'runtime-host',
    project: 'farm',
    host: 'localhost',
    platform: 'cli',
    slots: [{ id: 'runtime', enabled: true, repo: path.join(root, 'repo'), session: 'isolated' }],
  }),
);
const slotStatus = (runner: string | null, model: string | null) =>
  writeFileSync(
    path.join(root, 'fixture-status.json'),
    JSON.stringify({
      checked_at: new Date().toISOString(),
      slots: [
        {
          slot: 'runtime',
          machine: 'runtime-host',
          project: 'farm',
          platform: 'cli',
          enabled: true,
          lifecycle: 'ready',
          agent: 'idle',
          branch: 'main',
          runner,
          model,
        },
      ],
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
