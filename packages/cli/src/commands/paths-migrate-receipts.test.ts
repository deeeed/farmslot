import assert from 'node:assert/strict';
import fs, { readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import './paths-migrate.test-home.js';

import { migratePaths, planMigration } from './paths-migrate.js';
import { fixture, put } from './paths-migrate.test-support.js';
import { inventory } from './paths-migrate-io.js';
import { json } from './paths-migrate-rewrite.js';

for (const location of ['slot', 'slot-under-home', 'other-lane'] as const)
  test(`historical task receipt outside farm roots is retained: ${location}`, async (t) => {
    const f = await fixture(t);
    const parent =
      location === 'slot' ? f.checkout : location === 'slot-under-home' ? f.home : f.root;
    const repo = path.join(parent, location);
    const taskDir = path.join(repo, '.agent/task');
    const receipt = path.join(taskDir, 'artifacts/harness-provenance.json');
    const raw = JSON.stringify({ pin: path.join(f.home, 'task-pins/pin') }) + '\n';
    await put(receipt, raw);
    await put(path.join(f.home, 'task-pins/pin/provenance.json'), {
      taskDir,
      pin: path.join(f.home, 'task-pins/pin'),
    });
    if (location !== 'other-lane')
      await put(path.join(f.checkout, 'pool/machine.json'), {
        slots: [{ repo }],
      });
    const plan = await planMigration(f.options);
    assert.deepEqual(plan.conflicts, []);
    assert.ok(
      plan.stays.some(
        (entry) =>
          entry.path === receipt && entry.reason === 'historical receipt outside farm roots',
      ),
    );
    assert.ok(!plan.steps.some((step) => step.kind === 'write' && step.source === receipt));
    await migratePaths(f.options, 'apply');
    assert.equal(await readFile(receipt, 'utf8'), raw);
    assert.deepEqual(await json(path.join(f.home, 'state/task-pins/pin/provenance.json')), {
      taskDir,
      pin: path.join(f.home, 'state/task-pins/pin'),
    });
  });

test('moved review task receipt rewrites while checkout content stays byte-identical', async (t) => {
  const f = await fixture(t);
  const workspace = path.join(f.home, 'review-workspaces/owner/runs/review');
  const taskDir = path.join(workspace, 'task');
  const receipt = path.join(taskDir, 'artifacts/harness-provenance.json');
  const checkoutFile = path.join(workspace, 'source/config.json');
  const raw = `{ "pin" : "${f.home}/task-pins/pin" }\n`;
  await put(receipt, raw);
  await put(checkoutFile, raw);
  await put(path.join(f.home, 'task-pins/pin/provenance.json'), { taskDir });
  await put(path.join(f.runs, 'review.json'), {
    id: 'review',
    status: 'done',
    reviewWorkspace: { checkoutPath: path.join(workspace, 'source'), taskPath: taskDir },
  });
  const plan = await planMigration(f.options);
  assert.deepEqual(plan.conflicts, []);
  assert.ok(plan.steps.some((step) => step.kind === 'write' && step.source === receipt));
  assert.ok(!plan.steps.some((step) => step.kind === 'write' && step.source === checkoutFile));
  await migratePaths(f.options, 'apply');
  const moved = path.join(f.home, 'state/review-workspaces/owner/runs/review');
  assert.deepEqual(await json(path.join(moved, 'task/artifacts/harness-provenance.json')), {
    pin: path.join(f.home, 'state/task-pins/pin'),
  });
  assert.equal(await readFile(path.join(moved, 'source/config.json'), 'utf8'), raw);
  await migratePaths(f.options, 'rollback');
  assert.equal(await readFile(receipt, 'utf8'), raw);
  assert.equal(await readFile(checkoutFile, 'utf8'), raw);
});

test('plan ignores checkout JSONC and arbitrary task artifacts', async (t) => {
  const f = await fixture(t);
  const evidenceManifest = path.join(
    f.checkout,
    'projects/pack/tasks/fix/task/artifacts/manifest.json',
  );
  const ignored = [
    [path.join(f.home, 'task-pins/pin/cli/.vscode/settings.json'), '// checkout settings\n{}'],
    [path.join(f.checkout, 'projects/pack/tasks/fix/task/artifacts/empty.json'), ''],
    [
      path.join(f.checkout, 'projects/pack/tasks/fix/task/artifacts/failure.json'),
      'Recipe artifact failure',
    ],
    [path.join(f.home, 'review-workspaces/review/node_modules/pkg/data.json'), '{invalid'],
    [path.join(f.checkout, '.backups/old.json'), '{invalid'],
    [evidenceManifest, 'Recipe artifact manifest'],
    [path.join(f.home, 'sources.json'), '{opaque declaration}'],
    [
      path.join(f.checkout, 'projects/pack/tasks/fix/task/artifacts/proof.json'),
      JSON.stringify({ path: f.home + '/task-pins/pin' }),
    ],
    [path.join(f.home, 'task-pins/pin/cli/node_modules/pkg/data.json'), '{invalid'],
  ];
  for (const [file, body] of ignored) await put(file, body);
  const run = await json(path.join(f.runs, 'run-a.json'));
  assert.ok(run && typeof run === 'object' && 'links' in run && Array.isArray(run.links));
  run.links.push({ label: 'Evidence', url: evidenceManifest });
  await put(path.join(f.runs, 'run-a.json'), run);
  const opened: string[] = [];
  const original = fs.readFile;
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    opened.push(String(args[0]));
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const plan = await planMigration(f.options);
  assert.deepEqual(plan.conflicts, []);
  for (const [file] of ignored) {
    assert.ok(!plan.steps.some((step) => step.kind === 'write' && step.source === file), file);
    // Move inventories hash bytes through streams; document discovery must not open these.
    assert.ok(!opened.includes(file), file);
  }
});

test('pass 2: native provider profiles retain their moved runner directory', async (t) => {
  const f = await fixture(t);
  const directory = path.join(f.home, 'runner-profiles/codex/work');
  await put(path.join(directory, 'auth.json'), '{ opaque native credentials }');
  await put(path.join(f.home, 'provider-accounts.json'), {
    version: 1,
    accounts: {},
    nativeProfiles: {
      work: {
        id: 'work',
        runner: 'codex',
        directory,
        accountContextId: '12345678-1234-1234-1234-123456789abc',
        state: 'active',
      },
    },
  });
  await migratePaths(f.options, 'apply');
  const config = await json(path.join(f.home, 'config/provider-accounts.json'));
  assert.ok(config && typeof config === 'object' && 'nativeProfiles' in config);
  assert.deepEqual(config.nativeProfiles, {
    work: {
      id: 'work',
      runner: 'codex',
      directory: path.join(f.home, 'config/runner-profiles/codex/work'),
      accountContextId: '12345678-1234-1234-1234-123456789abc',
      state: 'active',
    },
  });
  await readFile(path.join(f.home, 'config/runner-profiles/codex/work/auth.json'));
});

test('pass 2: review task snapshot matches the migrated Run workspace identity', async (t) => {
  const f = await fixture(t);
  const workspace = {
    workspaceId: 'review',
    checkoutPath: path.join(f.home, 'review-workspaces/review/repo'),
    taskPath: path.join(f.home, 'review-workspaces/review/task'),
    artifactPath: path.join(f.home, 'review-workspaces/review/task/artifacts'),
  };
  await put(path.join(f.runs, 'review.json'), {
    id: 'review',
    status: 'done',
    reviewWorkspace: workspace,
  });
  await put(path.join(f.runs, 'review-workspace-tasks/review/snapshot.json'), {
    version: 1,
    runId: 'review',
    workspace,
    prompt: `Read '${workspace.taskPath}/TASK.md'. Run '${workspace.taskPath}/mark' start before reviewing.`,
    files: [{ path: 'inputs/review-subject.json', sha256: 'frozen' }],
  });
  const frozen = path.join(
    f.runs,
    'review-workspace-tasks/review/bundle/inputs/review-subject.json',
  );
  const bytes = JSON.stringify({ checkoutPath: workspace.checkoutPath });
  await put(frozen, bytes);
  await migratePaths(f.options, 'apply');
  const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
  const run = await json(path.join(paths.state.runs, 'review.json'));
  const snapshot = await json(
    path.join(paths.state.runs, 'review-workspace-tasks/review/snapshot.json'),
  );
  assert.ok(run && typeof run === 'object' && 'reviewWorkspace' in run);
  assert.ok(snapshot && typeof snapshot === 'object' && 'workspace' in snapshot);
  assert.deepEqual(snapshot.workspace, run.reviewWorkspace);
  assert.ok('prompt' in snapshot);
  assert.equal(
    snapshot.prompt,
    `Read '${f.home}/state/review-workspaces/review/task/TASK.md'. Run '${f.home}/state/review-workspaces/review/task/mark' start before reviewing.`,
  );
  assert.equal(
    await readFile(
      path.join(
        paths.state.runs,
        'review-workspace-tasks/review/bundle/inputs/review-subject.json',
      ),
      'utf8',
    ),
    bytes,
  );
});

for (const stagedExists of [false, true])
  test(`pass 2: merged manifest already at destination refuses staged entry, staged file ${stagedExists}`, async (t) => {
    const f = await fixture(t);
    await rm(f.current, { recursive: true });
    const data = path.join(f.root, 'external-data');
    const archive = path.join(data, 'run-archive');
    const target = path.join(archive, 'run-a/manifest.json');
    const staged = path.join(f.root, 'staged-payload');
    if (stagedExists) await put(staged, 'staged bytes');
    await put(target, {
      runId: 'run-a',
      entries: [
        {
          state: stagedExists ? 'archived' : 'staged',
          staged,
          destination: path.join(archive, 'run-a/payload'),
        },
      ],
    });
    const options = {
      ...f.options,
      data,
      env: { ...f.options.env, FARMSLOT_RUN_ARCHIVE_ROOT: archive },
    };
    const plan = await planMigration(options);
    assert.deepEqual(plan.conflicts, []);
    assert.ok(
      plan.steps.some(
        (step) => step.kind === 'write' && step.target === target && step.source?.includes(', '),
      ),
    );
    const before = await inventory(f.root);
    await assert.rejects(migratePaths(options, 'apply'), /Staged storage-archive entry/);
    assert.deepEqual(await inventory(f.root), before);
  });
