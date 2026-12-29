import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import './paths-migrate.test-home.js';

import { migratePaths, planMigration } from './paths-migrate.js';
import { fixture, plannedBody, put } from './paths-migrate.test-support.js';
import { json } from './paths-migrate-rewrite.js';

for (const relative of [
  'checkout/.dispatch-queue.json',
  'checkout/.farm-status.json',
  'checkout/.runs/machine-parking-batches/operation.json',
  'home/review-workspaces/operations/operation/operation.json',
  'home/review-workspaces/owner/operations/operation/operation.json',
  'home/native-sessions/nodes/review-workspaces/owner/operations/operation/operation.json',
])
  test(`pass 2 producer audit: recovery metadata rewrites ${relative}`, async (t) => {
    const f = await fixture(t);
    const file = path.join(f.root, relative);
    if (relative.includes('/nodes/review-workspaces/'))
      await put(path.join(f.runs, 'node-review.json'), {
        id: 'node-review',
        status: 'done',
        reviewWorkspace: {
          checkoutPath: path.join(
            f.home,
            'native-sessions/nodes/review-workspaces/owner/runs/review/source',
          ),
        },
      });
    const source = path.join(f.home, 'review-workspaces/operations/previous');
    await put(path.join(f.home, 'runner-profiles/codex/work/auth.json'), 'opaque credentials');
    await put(file, {
      previousPath: source,
      records: [
        {
          recoveryHandle: {
            sessionPath: path.join(f.home, 'runner-profiles/codex/work/session.jsonl'),
          },
        },
      ],
      evalCell: { experimentManifestPath: path.join(f.runs, 'experiment.json') },
    });
    const plan = await planMigration(f.options);
    assert.deepEqual(plan.conflicts, []);
    const step = plan.steps.find((step) => step.kind === 'write' && step.source === file);
    assert.ok(step?.kind === 'write', file);
    const body = await plannedBody(plan, step);
    assert.equal(
      JSON.parse(body).previousPath,
      path.join(f.home, 'state/review-workspaces/operations/previous'),
    );
    assert.equal(
      JSON.parse(body).records[0].recoveryHandle.sessionPath,
      path.join(f.home, 'config/runner-profiles/codex/work/session.jsonl'),
    );
  });

test('pass 2 producer audit: encoded support admission identity matches the migrated Run', async (t) => {
  const f = await fixture(t);
  const workspace = {
    workspaceId: 'review',
    taskPath: path.join(f.home, 'review-workspaces/review/task'),
  };
  const run = { id: 'review', status: 'done', reviewWorkspace: workspace };
  await put(path.join(f.runs, 'review.json'), run);
  const file = path.join(f.runs, 'review-workspace-support/admissions/review.json');
  await put(file, {
    identity: JSON.stringify({ workspace }),
    fingerprint: 'frozen',
    digest: 'digest',
  });
  const frozen = path.join(f.runs, 'review-workspace-support/bundles/digest/manifest.json');
  const bytes = JSON.stringify({ path: workspace.taskPath });
  await put(frozen, bytes);
  await migratePaths(f.options, 'apply');
  const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
  const admitted = await json(
    path.join(paths.state.reviewWorkspaceSupport, 'admissions/review.json'),
  );
  assert.ok(admitted && typeof admitted === 'object' && 'identity' in admitted);
  assert.equal(
    admitted.identity,
    JSON.stringify({
      workspace: {
        ...workspace,
        taskPath: path.join(f.home, 'state/review-workspaces/review/task'),
      },
    }),
  );
  assert.equal(
    await readFile(
      path.join(paths.state.reviewWorkspaceSupport, 'bundles/digest/manifest.json'),
      'utf8',
    ),
    bytes,
  );
});

for (const scope of ['sessions', 'nodes/node-a/sessions'])
  test(`pass 2 producer audit: native ${scope} journal relocates metadata and preserves events`, async (t) => {
    const f = await fixture(t);
    const directory = path.join(f.home, 'runner-profiles/codex/work');
    await put(path.join(directory, 'auth.json'), 'opaque credentials');
    const file = path.join(f.home, 'native-sessions', scope, 'session.journal');
    const event = { type: 'tool.completed', path: directory, text: directory };
    const commands = [{ text: directory, commandId: 'command' }];
    await put(
      file,
      JSON.stringify({
        info: { cwd: directory },
        context: { profileDirectory: directory },
        event,
        commands,
      }) + '\n',
    );
    const plan = await planMigration(f.options);
    assert.deepEqual(plan.conflicts, []);
    const step = plan.steps.find((step) => step.kind === 'write' && step.source === file);
    assert.ok(step?.kind === 'write', file);
    const body = await plannedBody(plan, step);
    const row = JSON.parse(body);
    assert.equal(
      row.context.profileDirectory,
      path.join(f.home, 'config/runner-profiles/codex/work'),
    );
    assert.equal(row.info.cwd, path.join(f.home, 'config/runner-profiles/codex/work'));
    assert.deepEqual(row.event, event);
    assert.deepEqual(row.commands, commands);
    assert.ok(body.includes(JSON.stringify(event)));
    assert.ok(body.includes(JSON.stringify(commands)));
    const original = await readFile(file);
    await migratePaths(f.options, 'apply');
    const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
    const migrated = await readFile(
      path.join(paths.state.nativeSessions, scope, 'session.journal'),
      'utf8',
    );
    assert.equal(migrated, body);
    await migratePaths(f.options, 'rollback');
    assert.deepEqual(await readFile(file), original);
  });

test('pass 2 producer audit: retained acceptance sidecar rekeys its moved task directory', async (t) => {
  const f = await fixture(t);
  const taskDir = path.join(f.home, 'review-workspaces/owner/runs/review/task');
  const relative = 'artifacts/evidence-manifest.json';
  const evidence = JSON.stringify({ taskDir });
  await put(path.join(taskDir, relative), evidence);
  const oldKey = createHash('sha256').update(taskDir).digest('hex');
  await put(path.join(f.runs, 'retained-acceptance-links', oldKey + '.json'), {
    version: 1,
    taskDir,
    artifacts: [{ path: relative, sha256: createHash('sha256').update(evidence).digest('hex') }],
  });
  await migratePaths(f.options, 'apply');
  const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
  const moved = path.join(paths.state.reviewWorkspaces, 'owner/runs/review/task');
  const newKey = createHash('sha256').update(moved).digest('hex');
  const snapshot = await json(
    path.join(paths.state.runs, 'retained-acceptance-links', newKey + '.json'),
  );
  assert.ok(snapshot && typeof snapshot === 'object' && 'taskDir' in snapshot);
  assert.equal(snapshot.taskDir, moved);
  assert.equal(await readFile(path.join(moved, relative), 'utf8'), evidence);
  await migratePaths(f.options, 'rollback');
  assert.equal(await readFile(path.join(taskDir, relative), 'utf8'), evidence);
  await readFile(path.join(f.runs, 'retained-acceptance-links', oldKey + '.json'));
});

test('pass 2 producer audit: native journal preserves raw evidence rows and fields', async (t) => {
  const f = await fixture(t);
  const directory = path.join(f.home, 'runner-profiles/codex/work');
  await put(path.join(directory, 'auth.json'), 'opaque credentials');
  const file = path.join(f.home, 'native-sessions/sessions/session.journal');
  const event = `{ "text" : "${directory}", "escaped": "\\u0061", "nested": { "context": "${directory}" } }`;
  const history = `{ "event": ${event}, "processesAdded" : [ { "pid": 1 } ] }\n\n`;
  const metadata = `{ "event": ${event}, "context" : {"profileDirectory":"${directory}"}, "commands": [{ "text" : "${directory}" }] }\n`;
  await put(file, history + metadata);
  const plan = await planMigration(f.options);
  assert.deepEqual(plan.conflicts, []);
  const step = plan.steps.find((step) => step.kind === 'write' && step.source === file);
  assert.ok(step?.kind === 'write');
  const body = await plannedBody(plan, step);
  assert.equal(
    body,
    history +
      metadata.replace(
        `{"profileDirectory":"${directory}"}`,
        JSON.stringify({
          profileDirectory: path.join(f.home, 'config/runner-profiles/codex/work'),
        }),
      ),
  );
});
