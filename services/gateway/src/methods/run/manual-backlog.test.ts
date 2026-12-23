import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import '../../runtime/mock-pty.test-support.js';

const temporary = await mkdtemp(path.join(os.tmpdir(), 'manual-backlog-admission-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(temporary, 'backlog.json');
process.env.FARMSLOT_BACKLOG_SPEC_DIR = temporary;
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(temporary, 'queue.json');
process.env.FARMSLOT_RUNS_DIR = path.join(temporary, 'runs');

const backlog = await import('../../backlog/store.js');
const queue = await import('../../backlog/dispatch-queue.js');
const { backlogEnqueue } = await import('../backlog.js');
const { GatewayMethodError } = await import('../../core/method-error.js');
const { getAllRuns } = await import('../../runs/store.js');
const { planRunCreation } = await import('../run.js');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');

backlog.initBacklogStore(() => {});
queue.initDispatchQueue(
  () => {},
  async () => {},
);
test.after(async () => {
  await backlog.flushBacklogForTests();
  await queue.persistQueueNow();
  await rm(temporary, { recursive: true, force: true });
});

test('interactive creation refuses manual backlog refs before generating placeholder ticket data', async () => {
  const before = getAllRuns().map((run) => run.id);
  for (const ticketOrPr of ['MANUAL-000146', '  MANUAL-000146  ', 'manual-000146']) {
    await assert.rejects(
      planRunCreation({
        project: 'farmslot-farm',
        flowType: 'dev',
        mode: 'interactive',
        ticketOrPr,
      }),
      /manual backlog refs.*farmslot backlog enqueue MANUAL-000146/,
    );
  }
  assert.deepEqual(
    getAllRuns().map((run) => run.id),
    before,
  );
});

test('interactive backlog handoff keeps its manual identity, title, specification and ACs', async () => {
  const specPath = path.join(temporary, 'task.md');
  await writeFile(
    specPath,
    '# Backlog specification\n\nKeep the authored task.\n\n## Acceptance Criteria\n- Preserve the criterion\n',
  );
  const { item } = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      flowType: 'dev',
      mode: 'interactive',
      sourceKind: 'manual',
      title: 'Authored backlog task',
      notes: 'Keep the operator notes.',
      specPath,
      status: 'ready',
    },
    { kind: 'system' },
  );
  const { queueItem } = await backlog.enqueueBacklogItem({ itemId: item.id });
  const { params } = await planRunCreation({
    project: item.project,
    flowType: item.flowType,
    mode: 'interactive',
    ticketOrPr: item.sourceRef,
    backlogItemId: item.id,
    ticketData: queueItem.ticketData,
    initialContext: queueItem.initialContext,
  });
  assert.equal(params.ticketOrPr, item.sourceRef);
  assert.equal(params.ticketData?.title, item.title);
  assert.match(params.ticketData?.description ?? '', /Keep the authored task/);
  assert.deepEqual(params.ticketData?.acceptanceCriteria, ['Preserve the criterion']);
  assert.match(params.initialContext ?? '', /Keep the operator notes/);
});

test('interactive free-text tasks still retain their full context', async () => {
  const ticketOrPr = 'Investigate the local task\n\nKeep the detailed operator instructions.';
  const { params } = await planRunCreation({
    project: 'farmslot-farm',
    flowType: 'dev',
    mode: 'interactive',
    ticketOrPr,
  });
  assert.match(params.ticketOrPr, /^DEV-/);
  assert.equal(params.ticketData?.description, ticketOrPr);
});

test('backlogEnqueue fails fast on native-only runner when caller does not own the native profile', async (t) => {
  const prevOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const prevPosture = process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'farm-automation';
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  t.after(() => {
    if (prevOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwner;
    if (prevPosture === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
    else process.env.FARMSLOT_NATIVE_OWNER_POSTURE = prevPosture;
  });

  const { makeNativeOnly } = await import('../../runners/native-only-runner.test-support.js');
  const { item } = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      flowType: 'dev',
      mode: 'autonomous',
      sourceKind: 'manual',
      title: 'Native-only runner backlog task',
      runner: makeNativeOnly(t, 'codex'),
      status: 'ready',
    },
    { kind: 'principal', principalId: 'arthur' },
  );
  t.after(async () => {
    await backlog.deleteBacklogItem(item.id);
  });

  const arthur = {
    id: 'arthur',
    subject: { type: 'person' as const, displayName: 'Arthur' },
    roles: [{ role: 'admin' as const, scope: { kind: 'global' as const } }],
  };
  await assert.rejects(
    runWithSessionOriginator(arthur, () => backlogEnqueue({ itemId: item.id }, () => {})),
    (err: unknown) =>
      err instanceof GatewayMethodError &&
      err.code === 'AUTH_FORBIDDEN' &&
      /current principal 'arthur' does not match configured native runner owner 'farm-automation'/.test(
        err.message,
      ),
  );
  assert.equal(
    queue.listItems().some((entry) => entry.backlogItemId === item.id),
    false,
    'failed enqueue must not leave a doomed queue row',
  );
  assert.equal(backlog.getBacklogItemSnapshot(item.id)?.status, 'ready');
});
