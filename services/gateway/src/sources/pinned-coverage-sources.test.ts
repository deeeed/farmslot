// Source-backed creation of a pinned run on nodes whose packs differ: only the source authority's
// backing IO is replaced.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import type { RunCreateParams, SourceLock } from '@farmslot/protocol';

import type { PreparedSourcePins } from './authority.js';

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
const origin = path.join(root, 'origin');
const repo = path.join(root, 'repo');
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { encoding: 'utf8' },
  ).trim();
git('init', '--quiet', '--initial-branch=main', origin);
git('-C', origin, 'commit', '--quiet', '--allow-empty', '-m', 'base');
git('clone', '--quiet', origin, repo);
// node-a's pack builds pinned runs from source. node-b's installs a prebuilt artifact and has no
// hook to say whether one exists. Only node-a's pack, which the gateway reads by default, reserves
// phones for runs that ask for one; node-b's slot is a phone.
const kinds = { 'node-a': 'source', 'node-b': 'runway' } as const;
for (const [machine, kind] of Object.entries(kinds)) {
  await put(`packs/${machine}/project.json`, {
    name: 'demo',
    execution_templates: { sources: [] },
    slot_selection: { physical_devices: machine === 'node-a' ? 'on-request' : 'any' },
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
    slots: [{ id: `${machine}-1`, enabled: true, repo, session: `${machine}-1` }],
  });
}
await put('status.json', {
  checked_at: '2000-01-01T00:00:00Z',
  slots: Object.keys(kinds).map((machine) => ({
    slot: `${machine}-1`,
    machine,
    project: 'demo',
    platform: machine === 'node-a' ? 'cli' : 'android',
    ...(machine === 'node-a' ? {} : { resources: { 'android-device': { adb_serial: 'P1' } } }),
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
const { assertTrialNativeCoverage } = await import('../evals/native-coverage-guard.js');
const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
const { handleNodeResponse } = await import('../fleet/node-rpc.js');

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

const preparedPins: PreparedSourcePins = {
  declarationRevision: 1,
  previousPinRevision: 0,
  pins: [],
};

/** The gateway's own copy of each node's pack lives under `packs/`. Returns the pins each lock was asked with. */
async function openAuthority(t: TestContext) {
  const locked: { nodeId?: string; pins?: PreparedSourcePins }[] = [];
  t.mock.method(SourceAuthority, 'open', async () => ({
    configuration: sources,
    recoverRunCreations: async () => {},
    startReconciliation: () => () => {},
    observe: () => () => {},
    activatedAt: () => '2020-01-01T00:00:00Z',
    projectSelectionKey: () => 'fixture',
    prepareRunSelections: async () => preparedPins,
    lock: async (context: SourceLock['context'], pins?: PreparedSourcePins) => {
      locked.push({ nodeId: context.nodeId, pins });
      return sourceTestLock(context.nodeId, context.runId ?? null);
    },
    withCurrentLock: (_lock: SourceLock, commit: () => Promise<unknown>) => commit(),
  }));
  t.mock.method(SourceMaterializer.prototype, 'materialize', async (lock: SourceLock) => ({
    ...sourceTestMaterialization(lock, 'gateway'),
    roots: { pack: path.join(root, 'packs', lock.context.nodeId ?? 'node-a') },
  }));
  await runtime.initializeSources();
  t.after(() => runtime.stopSourceReconciliation());
  return locked;
}

/** A connected node that attests `pack` as its own copy of the pack. */
function connectNode(t: TestContext, machine: string, pack: string) {
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(raw: string, callback?: () => void) {
      const { id, method, params } = JSON.parse(raw);
      callback?.();
      const result =
        method === 'sources.materialize'
          ? { ...sourceTestMaterialization(params.lock, machine), roots: { pack } }
          : {};
      handleNodeResponse(id, true, result, undefined, undefined, ws);
    },
  });
  const ws = socket as WebSocket;
  registerNode(machine, 1, ws);
  t.after(() => unregisterByWs(ws));
}

test('a pinned run is refused when any node it could land on needs a build nobody can vouch for', async (t) => {
  const locked = await openAuthority(t);
  // Planning succeeds on node-a first, and the run could still be placed on node-b.
  await assert.rejects(
    runCreate(structuredClone(request), () => {}),
    { code: 'NATIVE_COVERAGE_UNAVAILABLE' },
  );
  assert.deepEqual(store.getAllRuns(), []);
  // The gate reads node-b's pack as the run being created would, including the pins it asked for.
  locked.length = 0;
  await assert.rejects(
    runCreate(
      {
        ...request,
        sourceSelections: [{ sourceId: 'pack', selection: 'branch', ref: 'candidate' }],
      },
      () => {},
    ),
    { code: 'NATIVE_COVERAGE_UNAVAILABLE' },
  );
  const onNodeB = locked.filter(({ nodeId }) => nodeId === 'node-b');
  assert.ok(onNodeB.length && onNodeB.every(({ pins }) => pins === preparedPins));
  const { run } = await runCreate({ ...request, allowedSlots: ['node-a-1'] }, () => {});
  t.after(async () => {
    store.updateRun(run.id, { status: 'done' });
    await store.deleteRun(run.id);
  });
  assert.equal(run.project, 'demo');
});

test('an eval trial is checked under the sources of each node it could land on', async (t) => {
  await openAuthority(t);
  const trial = { project: 'demo', baseSha: 'a'.repeat(40), taskProfile: 'fix-bug' as const };
  await assert.rejects(assertTrialNativeCoverage(trial), {
    code: 'NATIVE_COVERAGE_UNAVAILABLE',
  });
  await assertTrialNativeCoverage({ ...trial, nativeCoverage: 'skip' });
  await assertTrialNativeCoverage({ ...trial, taskProfile: 'proof' });
  // node-a is offline here: a source build needs nothing from it.
  await assertTrialNativeCoverage({ ...trial, allowedSlots: ['node-a-1'] });
});

test('a hook runs from the copy of its pack the node attests, not from the gateway copy', async (t) => {
  await openAuthority(t);
  const file = path.join(root, 'packs/node-b/project.json');
  const original = await readFile(file, 'utf8');
  t.after(() => writeFile(file, original));
  await put('packs/node-b/project.json', {
    ...(JSON.parse(original) as object),
    hooks: { native_coverage: 'sh {{source:pack}}/coverage.sh' },
  });
  // Only the node has the script: a gateway path names nothing there.
  const nodeCopy = path.join(root, 'node-copy');
  await put(
    'node-copy/coverage.sh',
    `sha="$FARMSLOT_COVERAGE_BASE_SHAS"
printf '{"cases":[{"baseSha":"%s","status":"covered","artifact":{"runId":"1","revision":"%s","match":"exact"}}]}\\n' "$sha" "$sha"
`,
  );
  const pinned = { ...request, allowedSlots: ['node-b-1'] };
  await assert.rejects(
    runCreate(structuredClone(pinned), () => {}),
    { code: 'NATIVE_COVERAGE_UNVERIFIED', message: /node-b/u },
  );
  connectNode(t, 'node-b', nodeCopy);
  // A full commit, and a branch the node's own checkout has to resolve.
  for (const startRef of [request.startRef, 'main']) {
    const { run } = await runCreate({ ...pinned, startRef }, () => {});
    store.updateRun(run.id, { status: 'done' });
    await store.deleteRun(run.id);
  }
});

test('a pack update after creation cannot admit the run on a slot without the build', async (t) => {
  await openAuthority(t);
  const file = path.join(root, 'packs/node-b/project.json');
  const original = await readFile(file, 'utf8');
  t.after(() => writeFile(file, original));
  const pack = (physical_devices: string, status: string) =>
    put('packs/node-b/project.json', {
      ...(JSON.parse(original) as object),
      slot_selection: { physical_devices },
      hooks: {
        native_coverage: `printf '{"cases":[{"baseSha":"%s","status":"${status}","artifact":{"runId":"1","revision":"%s","match":"exact"}}]}' "$FARMSLOT_COVERAGE_BASE_SHAS" "$FARMSLOT_COVERAGE_BASE_SHAS"`,
      },
    });
  for (const machine of ['node-a', 'node-b'])
    connectNode(t, machine, path.join(root, 'packs', machine));
  // Selection restarts once on the slot's own plan, then admits it or refuses.
  const admitOn = async (machine: string, skip?: 'skip') => {
    // node-b's phone is reserved when the run is created, so its missing build refuses nothing.
    await pack('on-request', 'missing-native-build');
    const variant = `admit-${machine}-${skip ?? 'checked'}`;
    const { run } = await runCreate({ ...request, variant }, () => {});
    t.after(async () => {
      store.updateRun(run.id, { status: 'done' });
      await store.deleteRun(run.id);
    });
    const evalExperiment = {
      experimentId: 'e',
      experimentKey: 'e',
      experimentManifestPath: 'e',
      packagePath: 'e',
      candidateStrategyFingerprint: 'e',
      trialId: 'e',
      nativeCoverage: skip,
    };
    if (skip) store.updateRun(run.id, { engineState: { ...run.engineState, evalExperiment } });
    return async (status: string) => {
      await pack('any', status);
      const admit = () =>
        runtime.admitRunSources(run.id, { nodeId: machine, slotId: `${machine}-1` });
      await admit().catch((error: unknown) => {
        if (!(error instanceof runtime.SourcePlanRestart)) throw error;
        return admit();
      });
      return Boolean(store.getRun(run.id)?.sourceProvenance);
    };
  };
  const admit = await admitOn('node-b');
  await assert.rejects(admit('missing-native-build'), {
    name: 'Error',
    message: /^slot admission refused: no native build for base a+: node-b \(android\)/u,
  });
  // The refused run stays unsealed and is admitted once the build exists.
  assert.equal(await admit('covered'), true);
  assert.equal(await (await admitOn('node-b', 'skip'))('missing-native-build'), true);
  // node-a builds from source.
  assert.equal(await (await admitOn('node-a'))('missing-native-build'), true);
});
