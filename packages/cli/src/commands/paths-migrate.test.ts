import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { currentFarmPaths, resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import './paths-migrate.test-home.js';

import { migratePaths, type MigrationOptions, planMigration } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  files,
  fixture,
  plannedBody,
  put,
  saveJournal,
  startService,
} from './paths-migrate.test-support.js';
import { info, inventory } from './paths-migrate-io.js';
import { hashForCopy } from './paths-migrate-links.js';
import { json } from './paths-migrate-rewrite.js';

test('plan is read-only; apply rewrites all owners and rollback restores legacy bytes', async (t) => {
  const f = await fixture(t);
  const before = await readdir(f.root, { recursive: true });
  const plan = await migratePaths(f.options, 'plan');
  assert.deepEqual(plan.conflicts, []);
  assert.ok(
    plan.steps.some((step) => step.kind === 'move' && step.linksOnly && step.method === 'rename'),
  );
  for (const name of [
    'bundle-store.json',
    'store.json',
    'run-bundle-retention.json',
    'digest.json',
    'provenance.json',
    'harness-provenance.json',
  ])
    assert.ok(
      plan.steps.some((step) => step.kind === 'write' && step.target.endsWith(name)),
      name,
    );
  assert.ok(plan.stays.some((entry) => entry.reason.includes('slot checkouts')));
  assert.deepEqual(await readdir(f.root, { recursive: true }), before);
  const applied = await migratePaths(f.options, 'apply');
  await assertMigrated(f, applied);
  assert.equal((await migratePaths(f.options, 'apply')).id, applied.id);
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
  assert.equal((await migratePaths(f.options, 'rollback')).status, 'rolled-back');
});

test('migrate and rollback reset the cached instance marker within the same second', async (t) => {
  const f = await fixture(t);
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  assert.equal(currentFarmPaths('gateway', f.options.env, f.options.checkoutRoot).layout, 'legacy');
  await migratePaths(f.options, 'apply');
  assert.equal(currentFarmPaths('gateway', f.options.env, f.options.checkoutRoot).layout, 2);
  await migratePaths(f.options, 'rollback');
  assert.equal(currentFarmPaths('gateway', f.options.env, f.options.checkoutRoot).layout, 'legacy');
});

for (const relative of [
  'checkout/pool/local.json',
  'checkout/projects/pack/project.json',
  'home/run-bundle-retention.json',
  'checkout/.runs/bundle-store.json',
  'home/run-bundles/store.json',
  'home/git-identity.json',
  'home/provider-accounts.json',
  'checkout/.backlog.json',
  'checkout/.dispatch-queue.json',
  'checkout/.farm-status.json',
  'checkout/.work-graphs/graph.json',
  'checkout/.runs/review-workspace-tasks/run-a/snapshot.json',
  'checkout/.runs/review-workspace-support/admissions/run-a.json',
  'checkout/.runs/machine-parking-batches/operation.json',
  'home/review-workspaces/owner/operations/operation/operation.json',
  'home/native-sessions/sessions/session.journal',
  'home/native-sessions/nodes/node-a/sessions/session.journal',
  'checkout/.runs/retained-acceptance-links/task.json',
  'home/sources/runtime-settings/pack.json',
  'home/sources/gateway/receipts/digest.json',
  'home/sources/node/receipts/digest.json',
  'checkout/.runs/run-a.json',
  'checkout/.runs/archive/run-c.json',
  'checkout/.runs/run-a.decisions.jsonl',
  'home/run-bundles/availability/digest.json',
  'old-archive/run-a/manifest.json',
  'home/task-pins/pin/provenance.json',
  'home/task-pins/pin/task/artifacts/harness-provenance.json',
])
  test(`malformed owned document is a named conflict before mutation: ${relative}`, async (t) => {
    const f = await fixture(t);
    const file = path.join(f.root, relative);
    await put(file, '{invalid owned document');
    const before = await inventory(f.root);
    const plan = await migratePaths(f.options, 'plan');
    assert.ok(plan.conflicts.some((conflict) => conflict.includes(file)));
    await assert.rejects(migratePaths(f.options, 'apply'), /Migration conflicts/);
    assert.deepEqual(await inventory(f.root), before);
  });

test('owned configuration, source receipts and run history references still rewrite', async (t) => {
  const f = await fixture(t);
  const old = path.join(f.home, 'task-pins/pin');
  const owners = [
    [path.join(f.checkout, 'pool/local.json'), { slots: [], runtime_dir: old }],
    [path.join(f.checkout, 'projects/pack/project.json'), { repo: old }],
    [path.join(f.home, 'git-identity.json'), { 'user.signingkey': old }],
    [path.join(f.checkout, '.work-graphs/graph.json'), { reference: { ref: old } }],
    [
      path.join(f.home, 'sources/runtime-settings/pack.json'),
      { values: { backlog: { root: old } } },
    ],
    [path.join(f.home, 'sources/gateway/receipts/digest.json'), { roots: { source: old } }],
    [path.join(f.home, 'sources/node/receipts/digest.json'), { receiptPath: old }],
    [path.join(f.runs, 'archive/run-c.json'), { id: 'run-c', status: 'done', taskFile: old }],
    [
      path.join(f.runs, 'run-a.decisions.jsonl'),
      JSON.stringify({ artifacts: [{ path: old }] }) + '\n',
    ],
    [
      path.join(f.runs, 'archive/run-c.decisions.jsonl'),
      JSON.stringify({ artifacts: [{ path: old }] }) + '\n',
    ],
  ] as const;
  for (const [file, value] of owners) await put(file, value);
  const plan = await migratePaths(f.options, 'plan');
  assert.deepEqual(plan.conflicts, []);
  for (const [file] of owners) {
    const step = plan.steps.find((step) => step.kind === 'write' && step.source === file);
    assert.ok(step?.kind === 'write', file);
    const body = await plannedBody(plan, step);
    assert.ok(body.includes(path.join(f.home, 'state/task-pins/pin')), file);
    assert.ok(!body.includes(old), file);
  }
});

for (const refusal of [
  'gateway-pid',
  'node-pid',
  'non-terminal',
  'staged-archive',
  'bundle-retention',
  'symlink-target',
  'space',
  'conflict',
] as const)
  test(`apply refuses ${refusal} without moving legacy files`, async (t) => {
    const f = await fixture(t);
    // Its environment selects another home, so only the recorded id can refuse.
    const other = { name: '@farmslot/gateway', env: { FARMSLOT_HOME: path.join(f.root, 'other') } };
    if (refusal === 'gateway-pid')
      await put(path.join(f.runs, 'gateway-65419.pid'), String(await startService(t, f, other)));
    if (refusal === 'node-pid')
      await put(path.join(f.home, 'node.pid'), String(await startService(t, f, other)));
    if (refusal === 'non-terminal')
      await put(path.join(f.runs, 'run-b.json'), { id: 'run-b', status: 'blocked' });
    if (refusal === 'staged-archive')
      await put(f.manifest, { runId: 'run-a', entries: [{ state: 'staged', staged: f.payload }] });
    if (refusal === 'bundle-retention')
      await mkdir(path.join(f.store.root, 'sha256/.retention-held'), { recursive: true });
    if (refusal === 'symlink-target') {
      await mkdir(path.join(f.root, 'redirect'));
      await symlink(path.join(f.root, 'redirect'), path.join(f.home, 'state/runs'));
    }
    if (refusal === 'conflict')
      await put(path.join(f.home, 'state/runs/run-a.json'), 'do not overwrite');
    const expected = {
      'gateway-pid': /running/,
      'node-pid': /running/,
      'non-terminal': /Non-terminal/,
      'staged-archive': /Staged/,
      'bundle-retention': /retention/,
      'symlink-target': /symlink/,
      space: /free space/,
      conflict: /Target exists/,
    }[refusal];
    await assert.rejects(
      migratePaths(
        f.options,
        'apply',
        refusal === 'space' ? { availableBytes: async () => 0 } : {},
      ),
      expected,
    );
    assert.equal(await info(path.join(f.home, 'config/instance.json')), undefined);
    assert.deepEqual(
      await readFile(path.join(f.runs, 'run-a.json')),
      f.snapshot.get(path.join(f.runs, 'run-a.json')),
    );
  });

test('apply refuses a listening instance port', async (t) => {
  const f = await fixture(t);
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  f.options.env = { ...f.options.env, GATEWAY_PORT: String(address.port) };
  await assert.rejects(migratePaths(f.options, 'apply'), /port is listening/);
});

test('archive payload collisions refuse rather than losing an entry', async (t) => {
  const f = await fixture(t);
  await put(path.join(f.current, 'run-a/old-generation/payload.txt'), 'different bytes');
  await assert.rejects(migratePaths(f.options, 'apply'), /Target exists/);
});

test('rollback reverses an interrupted apply without needing to finish it', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    migratePaths(f.options, 'apply', {
      checkpoint: async (plan, index) => {
        if (plan.steps[index].kind === 'write' && plan.steps[index].status === 'done')
          throw new Error('simulated interruption');
      },
    }),
    /simulated interruption/,
  );
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
});

test('copy verification refuses mutated bytes and preserves the source', async (t) => {
  const f = await fixture(t);
  const plan = await planMigration(f.options);
  const move = plan.steps.find((step) => step.kind === 'move');
  assert.ok(move && move.kind === 'move');
  await hashForCopy(move);
  await saveJournal(plan);
  const file = (await files(move.source))[0];
  await writeFile(file, 'changed after planning');
  await assert.rejects(migratePaths(f.options, 'apply'), /bytes changed/);
  assert.equal(await readFile(file, 'utf8'), 'changed after planning');
  assert.equal(await info(move.target), undefined);
});

test('a directly launched node without a pid file refuses migration', async (t) => {
  const f = await fixture(t);
  const script = path.join(f.checkout, 'services/node/dist/index.js');
  await put(script, 'process.send({ready:true}); setInterval(() => {}, 1000);');
  const child = fork(script, [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await once(child, 'message');
  await assert.rejects(migratePaths(f.options, 'apply'), /node is running/);
  child.kill('SIGKILL');
  await once(child, 'exit');
});

test('rollback handles a journal persisted before the first move', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    migratePaths(f.options, 'apply', {
      checkpoint: async () => {
        throw new Error('interrupted before mutation');
      },
    }),
    /interrupted before mutation/,
  );
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
});

test('pass 2: backlog specPath stays inside the migrated spec directory', async (t) => {
  const f = await fixture(t);
  const specPath = path.join(f.checkout, '.backlog/specs/x.md');
  await put(specPath, '# Acceptance criteria\n- Works\n');
  await put(path.join(f.checkout, '.backlog.json'), [{ id: 'item', specPath }]);
  await migratePaths(f.options, 'apply');
  const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
  assert.deepEqual(await json(paths.state.backlogFile), [
    { id: 'item', specPath: path.join(paths.state.backlogSpecs, 'x.md') },
  ]);
  await readFile(path.join(paths.state.backlogSpecs, 'x.md'));
});

test('pass 3: relative backlog specPath migrates and rolls back its original bytes', async (t) => {
  const started = performance.now();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'farm-migrate-spec-')));
  // Cleanup is registered first so it still runs when the timing check fails.
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() =>
    assert.ok(performance.now() - started < 5000, 'spec migration must stay under 5 s'),
  );
  const home = path.join(root, 'home');
  const checkout = path.join(root, 'checkout');
  await mkdir(home);
  const options: MigrationOptions = {
    home,
    checkoutRoot: checkout,
    userHome: root,
    env: {
      HOME: root,
      FARMSLOT_HOME: home,
      GATEWAY_PORT: '65419',
      CANARY_HOME: path.join(root, 'canary'),
    },
  };
  const f = { root, home, checkout, options };
  await put(path.join(f.checkout, 'projects/test/project.json'), { name: 'test' });
  const specPath = '.backlog/specs/x.md';
  const markdown = '# Spec\n\n## Acceptance Criteria\n- Works\n';
  await put(path.join(f.checkout, specPath), markdown);
  const backlogFile = path.join(f.checkout, '.backlog.json');
  await put(backlogFile, [
    {
      id: 'item',
      project: 'test',
      title: 'Relative spec',
      sourceKind: 'manual',
      sourceRef: 'MANUAL-000001',
      flowType: 'dev',
      status: 'ready',
      priority: 10,
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
      specPath,
      notes: specPath,
    },
    { id: 'outside', specPath: 'tasks/unmoved.md' },
  ]);
  const before = await readFile(backlogFile);
  await migratePaths(f.options, 'apply');
  const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
  const migratedBytes = await readFile(paths.state.backlogFile);
  const migrated = await json(paths.state.backlogFile);
  assert.ok(Array.isArray(migrated));
  assert.equal(migrated[0].notes, specPath);
  assert.deepEqual(migrated[1], { id: 'outside', specPath: 'tasks/unmoved.md' });
  assert.equal(await readFile(path.join(paths.state.backlogSpecs, 'x.md'), 'utf8'), markdown);
  // paths-migrate-gateway.live.ts reads and enqueues through a gateway child at this point, which
  // mutates the backlog. Both tests restore the applied bytes before testing migration rollback.
  await writeFile(paths.state.backlogFile, migratedBytes);
  await migratePaths(f.options, 'rollback');
  assert.deepEqual(await readFile(backlogFile), before);
  assert.equal(await readFile(path.join(f.checkout, specPath), 'utf8'), markdown);
});
