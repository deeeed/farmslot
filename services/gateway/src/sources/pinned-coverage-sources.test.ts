// Source-backed creation of a pinned run on nodes whose packs differ: only the source authority's
// backing IO is replaced.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { RunCreateParams, SourceLock } from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'pinned-coverage-sources-'));
after(() => rm(root, { recursive: true, force: true }));
const put = async (file: string, content: unknown) => {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, typeof content === 'string' ? content : JSON.stringify(content));
};
Object.assign(process.env, {
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_SOURCES_CONFIG: path.join(root, 'sources.json'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
});
const sources = { packs: { demo: { sourceId: 'pack', entry: '.' } } };
await put('sources.json', sources);
// node-a's pack builds pinned runs from source. node-b's installs a prebuilt artifact and has no
// hook to say whether one exists.
const kinds = { 'node-a': 'source', 'node-b': 'runway' } as const;
for (const [machine, kind] of Object.entries(kinds)) {
  await put(`packs/${machine}/project.json`, {
    name: 'demo',
    execution_templates: { sources: [] },
    prepare: {
      default: 'pinned',
      profiles: { pinned: { phases: ['git'], pinned_kind: kind } },
      pinned_profiles: ['pinned'],
    },
  });
  await put(`packs/${machine}/templates/prompts/worker-dispatch.md`, 'Read {{TASK_FILE}}.');
  for (const flow of ['fix-bug', 'dev'])
    await put(`packs/${machine}/templates/worker/${flow}.md`, '# Task\n');
  await put(`pool/${machine}.json`, {
    machine,
    project: 'demo',
    platform: 'cli',
    host: 'localhost',
    ssh_user: 'dev',
    slots: [{ id: `${machine}-1`, enabled: true, repo: root, session: `${machine}-1` }],
  });
}
await put('status.json', {
  checked_at: '2000-01-01T00:00:00Z',
  slots: Object.keys(kinds).map((machine) => ({
    slot: `${machine}-1`,
    machine,
    project: 'demo',
    platform: 'cli',
    branch: 'main',
    enabled: true,
    dispatchable: true,
    ssh: 'LOCAL',
    agent: 'idle',
  })),
});
await mkdir(path.join(root, 'home'));
await mkdir(path.join(root, 'projects'));
await import('../runtime/mock-pty.test-support.js');
const { SourceMaterializer } = await import('@farmslot/slot-config/sources');
const { SourceAuthority } = await import('./authority.js');
const runtime = await import('./runtime.js');
const { sourceTestLock, sourceTestMaterialization } = await import('./source.test-support.js');
const store = await import('../runs/store.js');
const { runCreate } = await import('../methods/run.js');

test('a pinned run is refused when any node it could land on needs a build nobody can vouch for', async (t) => {
  t.mock.method(SourceAuthority, 'open', async () => ({
    configuration: sources,
    recoverRunCreations: async () => {},
    startReconciliation: () => () => {},
    observe: () => () => {},
    activatedAt: () => '2020-01-01T00:00:00Z',
    projectSelectionKey: () => 'fixture',
    lock: async (context: SourceLock['context']) =>
      sourceTestLock(context.nodeId, context.runId ?? null),
    withCurrentLock: (_lock: SourceLock, commit: () => Promise<unknown>) => commit(),
  }));
  t.mock.method(SourceMaterializer.prototype, 'materialize', async (lock: SourceLock) => ({
    ...sourceTestMaterialization(lock, 'gateway'),
    roots: { pack: path.join(root, 'packs', lock.context.nodeId ?? 'node-a') },
  }));
  await runtime.initializeSources();
  t.after(() => runtime.stopSourceReconciliation());
  const request: RunCreateParams = {
    flowType: 'fix-bug',
    project: 'demo',
    ticketOrPr: 'PROJ-4444',
    familyId: 'family-sources',
    lane: 'comparison',
    variant: 'v1',
    completionPolicy: 'artifact-only',
    startRef: 'a'.repeat(40),
  };
  // Planning succeeds on node-a first, and the run could still be placed on node-b.
  await assert.rejects(
    runCreate(structuredClone(request), () => {}),
    { code: 'NATIVE_COVERAGE_UNAVAILABLE' },
  );
  assert.deepEqual(store.getAllRuns(), []);
  const { run } = await runCreate({ ...request, allowedSlots: ['node-a-1'] }, () => {});
  t.after(async () => {
    store.updateRun(run.id, { status: 'done' });
    await store.deleteRun(run.id);
  });
  assert.equal(run.project, 'demo');
});
