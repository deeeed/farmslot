// Real source planning for warm QA: only the source authority's backing IO is replaced.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import type { RunCreateParams, SourceLock } from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'prior-qa-source-planning-'));
const pack = path.join(root, 'pack');
await Promise.all(['pool', 'home', 'projects', pack].map((dir) => mkdir(path.resolve(root, dir))));
Object.assign(process.env, {
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_SOURCES_CONFIG: path.join(root, 'sources.json'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
});
await writeFile(
  path.join(root, 'sources.json'),
  JSON.stringify({ packs: { demo: { sourceId: 'pack', entry: '.' } } }),
);
const qa = { profile: { id: 'pr', title: 'PR validation', template_id: 'qa/shared' } };
await writeFile(
  path.join(pack, 'project.json'),
  JSON.stringify({
    name: 'demo',
    ci: { repo: 'example/app' },
    execution_templates: { sources: [] },
    qa: { default_profile: 'pr', profiles: [qa.profile] },
  }),
);
// A project worker prompt keeps planning inside the demo pack's source closure.
await mkdir(path.join(pack, 'templates/prompts'), { recursive: true });
await writeFile(path.join(pack, 'templates/prompts/worker-dispatch.md'), 'Read {{TASK_FILE}}.');
await mkdir(path.join(pack, 'templates/worker'), { recursive: true });
await writeFile(path.join(pack, 'templates/worker/qa.shared.md'), '# QA\n\nValidate the change.\n');
// Three candidate slots on two nodes, so planning fans out across nodes and slots.
for (const [machine, slots] of [
  ['node-a', ['a1', 'a2']],
  ['node-b', ['b1']],
] as const)
  await writeFile(
    path.join(root, 'pool', machine + '.json'),
    JSON.stringify({
      machine,
      project: 'demo',
      platform: 'cli',
      host: 'localhost',
      ssh_user: 'dev',
      slots: slots.map((id) => ({ id, enabled: true, repo: root, session: id })),
    }),
  );
const slotStatus = (slot: string, machine: string) => ({
  slot,
  machine,
  project: 'demo',
  platform: 'cli',
  branch: 'main',
  enabled: true,
  dispatchable: true,
  ssh: 'LOCAL',
  agent: 'idle',
});
await writeFile(
  path.join(root, 'status.json'),
  JSON.stringify({
    checked_at: '2000-01-01T00:00:00Z',
    slots: [slotStatus('a1', 'node-a'), slotStatus('a2', 'node-a'), slotStatus('b1', 'node-b')],
  }),
);
await import('../runtime/mock-pty.test-support.js');
const retained = await import('../run-completion/retained-artifacts.js');
let bundleReads = 0;
// A pass-through counter: every read still verifies the real retained bundle.
mock.module('../run-completion/retained-artifacts.js', {
  namedExports: {
    ...retained,
    readRetainedBundleFor: (...args: Parameters<typeof retained.readRetainedBundleFor>) => {
      bundleReads += 1;
      return retained.readRetainedBundleFor(...args);
    },
  },
});
const { SourceMaterializer } = await import('@farmslot/slot-config/sources');
const { SourceAuthority } = await import('../sources/authority.js');
const runtime = await import('../sources/runtime.js');
const { sourceTestLock, sourceTestMaterialization } =
  await import('../sources/source.test-support.js');
const { retainRunFixture } = await import('../run-engine/test-fixtures.js');
const store = await import('../runs/store.js');
const { runCreate } = await import('../methods/run.js');

async function initialize(t: TestContext) {
  t.mock.method(SourceAuthority, 'open', async () => ({
    recoverRunCreations: async () => {},
    startReconciliation: () => () => {},
    observe: () => () => {},
    activatedAt: () => '2020-01-01T00:00:00Z',
    projectSelectionKey: () => 'fixture',
    lock: async (context: SourceLock['context']) =>
      sourceTestLock(context.nodeId, context.runId ?? null),
    // Run creation seals against the fixture lock, which is always current.
    withCurrentLock: (_lock: SourceLock, commit: () => Promise<unknown>) => commit(),
  }));
  t.mock.method(SourceMaterializer.prototype, 'materialize', async (lock: SourceLock) => ({
    ...sourceTestMaterialization(lock, 'gateway'),
    roots: { pack },
  }));
  await runtime.initializeSources();
  t.after(() => runtime.stopSourceReconciliation());
}

async function priorRun(t: TestContext, status: 'done' | 'failed') {
  const run = store.createRun(
    { flowType: 'qa', project: 'demo', ticketOrPr: 'example/app#42', slotId: 'b1' },
    { reviewQa: { flowType: 'qa', contract: { version: 1 }, qa: { ...qa, inputs: {} } } },
  );
  const dir = path.join(root, run.id);
  await mkdir(path.join(dir, 'artifacts'), { recursive: true });
  await writeFile(path.join(dir, 'TASK.md'), '# QA');
  const scope = { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) };
  await writeFile(path.join(dir, 'artifacts/qa-scope.json'), JSON.stringify(scope));
  const prior = store.updateRun(run.id, {
    taskFile: path.join(dir, 'TASK.md'),
    status,
    completedAt: new Date().toISOString(),
  });
  await retainRunFixture(prior);
  t.after(async () => {
    store.updateRun(run.id, { status: 'done' });
    await store.deleteRun(run.id);
  });
  return prior;
}

const warm: RunCreateParams = {
  flowType: 'qa',
  project: 'demo',
  ticketOrPr: 'example/app#42',
  mode: 'autonomous',
  qaProfileId: 'pr',
  qaMode: 'warm',
};
const failedPrecondition = (pattern: RegExp) => (error: unknown) =>
  error instanceof Error &&
  (error as Error & { code?: string }).code === 'FAILED_PRECONDITION' &&
  pattern.test(error.message);

test('source-backed warm QA planning reads the retained prior bundle once per request', async (t) => {
  await initialize(t);
  await assert.rejects(
    runtime.withSourceRequestPlanning(warm, 'preview', async () => 'unreachable'),
    failedPrecondition(/No eligible prior QA run/),
  );
  const prior = await priorRun(t, 'done');
  bundleReads = 0;
  // The preview shape: candidate planning inside the request, then a second planning pass.
  const plans = await runtime.withSourceRequestPlanning(warm, 'preview', (_plan, planning) =>
    runtime.planSourceRequestSlots(warm, planning),
  );
  const planned = [...(plans?.values() ?? [])];
  assert.equal(planned.length, 3);
  for (const plan of planned) {
    assert.ok('creationPlan' in plan, 'refusal' in plan ? plan.refusal : 'missing plan');
    assert.equal(plan.creationPlan.priorQa?.runId, prior.id);
  }
  assert.equal(bundleReads, 1);
});

test('delayed FIND_SLOT replans share one prior QA resolution across candidate slots', async (t) => {
  await initialize(t);
  const prior = await priorRun(t, 'failed');
  const { run } = await runCreate(warm, () => {}, { awaitPersist: true });
  t.after(async () => {
    store.updateRun(run.id, { status: 'done' });
    await store.deleteRun(run.id);
  });
  assert.equal(run.priorQa?.runId, prior.id);
  bundleReads = 0;
  const slots = [
    { slot: 'a1', machine: 'node-a', project: 'demo' },
    { slot: 'a2', machine: 'node-a', project: 'demo' },
    { slot: 'b1', machine: 'node-b', project: 'demo' },
  ];
  const plans = [...((await runtime.planRunSourceSlots(run, slots))?.values() ?? [])];
  assert.equal(plans.length, 3);
  for (const plan of plans) {
    assert.ok('run' in plan, 'refusal' in plan ? plan.refusal : 'missing plan');
    assert.equal(plan.priorQa?.runId, prior.id);
  }
  assert.equal(bundleReads, 1);
});

test('source-backed run.create keeps FAILED_PRECONDITION for warm QA with --task-file', async (t) => {
  await initialize(t);
  await assert.rejects(
    runCreate({ ...warm, taskFile: path.join(root, 'operator-task', 'TASK.md') }, () => {}),
    failedPrecondition(/cannot be combined with --task-file/),
  );
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});
