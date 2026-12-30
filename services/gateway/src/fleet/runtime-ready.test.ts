import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { ActiveResourcePointer, ResourceStatus, Run, SlotResource } from '@farmslot/protocol';

let row: Record<string, unknown>;
let run: Pick<Run, 'id' | 'status' | 'slotId' | 'steps' | 'engineState'>;
let resources: SlotResource[];
let states: Record<string, ResourceStatus[]>;
let active: ActiveResourcePointer | undefined;
let liveProcess = false;
let controlOk = true;
let refusal: string | undefined;
let afterProbe: (() => void) | undefined;
let locked = false;
let beforeCleanupWrite: (() => void) | undefined;
let cleanupWrites = 0;
/** An earlier runtime action is still running on the slot when the next control starts. */
let earlierControl = false;
const details: (string | undefined)[] = [];
const probesUnderLock: string[] = [];
const calls: string[] = [];
const realConfig = await import('../core/config.js');
let prepareSeconds: number | undefined;
let compileSeconds: number | undefined;
const bootTimeouts: number[] = [];
mock.module('../methods/slot/prepare-command.js', {
  namedExports: { PREPARE_PREFLIGHT_TIMEOUT_MS: 900_000 },
});
const realState = await import('../core/state.js');
mock.module('../core/state.js', {
  namedExports: {
    ...realState,
    readSlotRow: async () => ({ ...row }),
    updateSlotStatusIf: async (
      _slot: string,
      predicate: (value: Readonly<Record<string, unknown>>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      beforeCleanupWrite?.();
      if (!predicate(row)) return false;
      Object.assign(row, fields);
      cleanupWrites++;
      return true;
    },
  },
});
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    loadSlotVars: async () => ({
      slotId: 'slot',
      machine: 'boot-host',
      platform: 'ios',
      projectName: 'proof',
      resourceVars: {},
    }),
    loadProjectVars: async () => ({
      projectJson: {
        timeouts: { prepare_preflight_s: prepareSeconds, build_compile_s: compileSeconds },
      },
    }),
  },
});
mock.module('../runs/store.js', {
  namedExports: {
    getRun: () => run,
    updateRunStep: (_id: string, name: string, partial: { detail?: string }) => {
      details.push(partial.detail);
      run.steps.find((step) => step.name === name)!.detail = partial.detail;
    },
  },
});
mock.module('../sources/runtime.js', {
  namedExports: { withSlotSources: async (_id: string, body: () => Promise<void>) => body() },
});
mock.module('../methods/runtime-capabilities.js', {
  namedExports: {
    getRuntimeCapabilityRegistry: () => ({
      withSlotResourceShutdown: async (
        _slot: string,
        _run: string,
        _resource: string,
        device: boolean,
        body: () => Promise<void>,
        onWait?: () => void,
      ) => {
        assert.equal(device, true);
        if (refusal) return { ok: false, reason: refusal };
        if (earlierControl) {
          earlierControl = false;
          onWait?.();
        }
        locked = true;
        try {
          await body();
        } finally {
          locked = false;
        }
        return { ok: true };
      },
    }),
  },
});
mock.module('./resource-process.js', {
  namedExports: { probeResourceProcess: async () => (liveProcess ? { pid: 123 } : undefined) },
});
mock.module('./resource-manager.js', {
  namedExports: {
    resolveSlotResources: async () => resources,
    getActiveResource: () => active,
    probeResourceStatus: async (_slot: string, id: string) => {
      calls.push('probe:' + id);
      if (locked) probesUnderLock.push(id);
      const values = states[id];
      const status = values.length > 1 ? values.shift() : values[0];
      afterProbe?.();
      return { status, detail: 'test observation' };
    },
    executeResourceControl: async (
      slot: string,
      id: string,
      action: string,
      extras: unknown,
      owner: string,
      options: { bootTimeoutMs: number },
    ) => {
      assert.deepEqual([slot, action, extras, owner], ['slot', 'boot', undefined, 'run']);
      calls.push('boot:' + id);
      bootTimeouts.push(options.bootTimeoutMs);
      return { ok: controlOk, detail: 'test boot' };
    },
  },
});
const { ensureRunRuntimeReady } = await import('./runtime-ready.js');
const { createSubStepCollector } = await import('../run-engine/sub-step-collector.js');
const { acquireHostHeavyPermit } = await import('../methods/slot/host-heavy-gate.js');
function resource(id: string, type: SlotResource['definition']['type']): SlotResource {
  return {
    id,
    status: 'unknown',
    definition: {
      type,
      label: id,
      streamable: false,
      controllable: true,
      hooks: { health: 'probe', boot: 'launch' },
    },
  };
}
beforeEach(() => {
  prepareSeconds = undefined;
  compileSeconds = undefined;
  bootTimeouts.length = 0;
  row = { current_run_id: 'run', slot_epoch: 1 };
  run = {
    id: 'run',
    slotId: 'slot',
    status: 'dispatching',
    steps: [{ name: 'dispatch', status: 'running', detail: 'Launching worker' }],
  };
  resources = [resource('browser', 'browser'), resource('server', 'dev-server')];
  states = { browser: ['stopped', 'running'], server: ['stopped', 'running'] };
  active = undefined;
  liveProcess = false;
  controlOk = true;
  refusal = undefined;
  afterProbe = undefined;
  probesUnderLock.length = 0;
  calls.length = 0;
  earlierControl = false;
  details.length = 0;
  beforeCleanupWrite = undefined;
  cleanupWrites = 0;
});
const ready = (
  gate: () => Promise<void> = async () => {
    calls.push('pressure');
  },
) => ensureRunRuntimeReady('slot', 'run', gate, undefined, { pollMs: 1 });

test('cold runtime boots server then browser and rechecks each with explicit run ownership', async () => {
  await ready();
  assert.deepEqual(calls, [
    'probe:server',
    'pressure',
    'boot:server',
    'probe:server',
    'probe:browser',
    'pressure',
    'boot:browser',
    'probe:browser',
  ]);
});
function blindTrial(review: boolean): Run['engineState'] {
  const source = { baseSha: '1', headSha: '2', treeSha: '3', diffSha256: '4' };
  return {
    evalExperiment: {
      experimentId: 'e',
      experimentKey: 'k',
      experimentManifestPath: '/experiment.json',
      packagePath: '/package.json',
      candidateStrategyFingerprint: 'f',
      trialId: 'run',
      blind: {
        version: 1,
        baseSha: '2',
        problemDigest: 'p',
        referenceCommits: [],
        referencePatchId: 'r',
        forbiddenInputs: [],
        ...(review ? { reviewInput: { version: 1, source } } : {}),
      },
    },
  };
}
test('a blind review trial keeps the ownership fence and starts no runtime', async () => {
  run.engineState = blindTrial(true);
  resources.push(resource('phone', 'device'));
  row.cleanup_run_id = 'cancelled-predecessor';
  await ready();
  assert.deepEqual(calls, []);
  assert.equal(cleanupWrites, 1, 'a stale cleanup pointer is still cleared');
  for (const refuse of [
    () => (row.current_run_id = 'successor'),
    () => (run.slotId = 'other'),
    () => (run.status = 'cancelled'),
    () => (row.workspace_recovery = 'foreign'),
  ]) {
    row = { current_run_id: 'run', slot_epoch: 1 };
    Object.assign(run, { slotId: 'slot', status: 'dispatching' });
    refuse();
    await assert.rejects(ready(), /ownership changed/);
  }
  assert.deepEqual(calls, []);
});
test('a blind review trial refuses when its slot epoch moves during the ownership check', async () => {
  run.engineState = blindTrial(true);
  row.cleanup_run_id = 'cancelled-predecessor';
  beforeCleanupWrite = () => (row.slot_epoch = 2);
  await assert.rejects(ready(), /ownership changed/);
  assert.deepEqual(calls, []);
});
test('a blind trial that writes code still boots its runtime', async () => {
  run.engineState = blindTrial(false);
  await ready();
  assert.ok(calls.includes('boot:server') && calls.includes('boot:browser'));
});
test('healthy runtime and foreign healthy processes are reused without a boot', async () => {
  states = { browser: ['running'], server: ['running'] };
  active = { pid: 123, startedAt: '', runId: 'operator' };
  liveProcess = true;
  await ready();
  assert.deepEqual(calls, ['probe:server', 'probe:browser']);
});
test('missing-hook and attached resources retain existing policy', async () => {
  resources[0].definition.hooks = { health: 'probe' };
  resources[1].definition.controllable = false;
  await ready();
  assert.deepEqual(calls, []);
});
for (const status of ['unknown', 'error', 'stale'] as const)
  test(`${status} runtime refuses without boot`, async () => {
    states.server = [status];
    await assert.rejects(ready(), new RegExp(status));
    assert.deepEqual(calls, ['probe:server']);
  });
test('failed boot and unhealthy post-boot both refuse later resources', async () => {
  controlOk = false;
  await assert.rejects(ready(), /failed to boot/);
  assert.ok(!calls.includes('probe:browser'));
  controlOk = true;
  states.server = ['stopped'];
  prepareSeconds = 0.05;
  await assert.rejects(ready(), /stopped after boot/);
});
test('a runtime still busy after boot is probed again until healthy within its launch budget', async () => {
  states = { browser: ['running'], server: ['stopped', 'stopped', 'stopped', 'running'] };
  await ready();
  assert.deepEqual(calls, [
    'probe:server',
    'pressure',
    'boot:server',
    'probe:server',
    'probe:server',
    'probe:server',
    'probe:browser',
  ]);
  // Only the first post-boot probe holds the capability lock other slots share.
  assert.deepEqual(probesUnderLock, ['server']);
});
test('an ownership change while probing a busy runtime refuses before the next resource', async () => {
  states = { browser: ['running'], server: ['stopped', 'stopped', 'stopped', 'running'] };
  let probes = 0;
  afterProbe = () => {
    if (++probes === 3) row.current_run_id = 'successor';
  };
  await assert.rejects(ready(), /ownership changed/);
  assert.deepEqual(calls, [
    'probe:server',
    'pressure',
    'boot:server',
    'probe:server',
    'probe:server',
  ]);
});
test('changed owner, epoch and cancellation during health cannot authorize a boot', async () => {
  for (const change of [
    () => {
      row.current_run_id = 'successor';
    },
    () => {
      row.slot_epoch = 2;
    },
    () => {
      run.status = 'cancelled';
    },
  ]) {
    row = { current_run_id: 'run', slot_epoch: 1 };
    run.status = 'dispatching';
    calls.length = 0;
    afterProbe = change;
    await assert.rejects(ready(), /ownership changed/);
    assert.deepEqual(calls, ['probe:server']);
  }
});
test('pressure refusal and foreign device/runtime ownership stop boot', async () => {
  await assert.rejects(
    ready(async () => {
      throw new Error('pressure refused');
    }),
    /pressure refused/,
  );
  refusal = 'foreign device lease';
  await assert.rejects(ready(), /foreign device lease/);
  states.server = ['stopped'];
  refusal = undefined;
  active = { pid: 123, startedAt: '', runId: 'foreign' };
  liveProcess = true;
  await assert.rejects(ready(), /foreign live process/);
  assert.ok(!calls.some((call) => call.startsWith('boot:')));
});
test('cleanup, handoff and recovery fences refuse before health', async () => {
  for (const field of ['handoff_run_id', 'workspace_recovery']) {
    row = { current_run_id: 'run', slot_epoch: 1, [field]: 'foreign' };
    await assert.rejects(ready(), /ownership changed/);
  }
  assert.deepEqual(calls, []);
});

test('undeclared launch budget uses normal prepare budget, allowing a cold Terminal boot', async () => {
  await ready();
  assert.deepEqual(bootTimeouts, [900_000, 900_000]);
});
for (const field of ['prepare', 'compile'])
  test(`only fresh boot receives its declared ${field} launch budget`, async () => {
    if (field === 'prepare') prepareSeconds = 3600;
    else compileSeconds = 600;
    await ready();
    assert.deepEqual(bootTimeouts, [
      field === 'prepare' ? 3_600_000 : 900_000,
      field === 'prepare' ? 3_600_000 : 900_000,
    ]);
  });

// F330: a dispatch waiting on a boot, or on another runtime action, showed no detail.
test('a boot and its wait are named on the active step, which gets its detail back', async () => {
  earlierControl = true;
  await ready();
  assert.deepEqual(details, [
    'Starting server on slot (up to 900 s)',
    'Waiting for an earlier runtime action on slot',
    'Starting server on slot (up to 900 s)',
    'Starting browser on slot (up to 900 s)',
    'Launching worker',
  ]);
  assert.equal(run.steps[0]?.detail, 'Launching worker');
});

test('a current launch reconciles only a superseded inactive cleanup pointer', async () => {
  row.cleanup_run_id = 'cancelled-predecessor';
  row.cleanup_release_token = null;
  row.cleanup_stop_unconfirmed = null;
  row.releasing_since = null;
  await ready();
  assert.equal(row.cleanup_run_id, null);
  assert.equal(row.current_run_id, 'run');
  assert.equal(row.slot_epoch, 1);
  assert.equal(cleanupWrites, 1);
  assert.ok(calls.includes('boot:server'));
});

for (const fence of [
  { cleanup_run_id: 'run' },
  { cleanup_release_token: 'active-release' },
  { cleanup_stop_unconfirmed: 'uncertain-stop' },
  { phase: 'releasing' },
  { releasing_since: '2026-11-04T16:54:30Z' },
  { handoff_run_id: 'successor' },
  { workspace_recovery: { id: 'recovery' } },
])
  test(`readiness preserves cleanup fence ${JSON.stringify(fence)}`, async () => {
    Object.assign(row, { cleanup_run_id: 'predecessor', ...fence });
    await assert.rejects(ready(), /ownership changed/);
    assert.equal(cleanupWrites, 0);
    assert.deepEqual(calls, []);
  });

for (const change of [
  () => {
    row.current_run_id = 'successor';
  },
  () => {
    row.slot_epoch = 2;
  },
  () => {
    row.cleanup_run_id = 'new-cleanup';
    row.cleanup_release_token = 'active';
  },
  () => {
    run.status = 'blocked';
  },
  () => {
    run.status = 'cancelled';
  },
])
  test(`cleanup reconciliation refuses a concurrent change ${change.toString()}`, async () => {
    row.cleanup_run_id = 'predecessor';
    beforeCleanupWrite = change;
    await assert.rejects(ready(), /ownership changed/);
    assert.equal(cleanupWrites, 0);
    assert.deepEqual(calls, []);
  });

const holdHost = () =>
  acquireHostHeavyPermit({
    vars: { slotId: 'other', machine: 'boot-host', platform: 'web' },
    phase: 'preflight',
    signal: new AbortController().signal,
    onStep: (detail) => assert.fail(`the host is still held: ${detail}`),
  });
const queued = async () => {
  for (
    const end = Date.now() + 2_000;
    !details.some((detail) => detail?.includes('other running preflight'));
  ) {
    if (Date.now() > end) assert.fail('the launch did not queue');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
};
test('a boot queues for its host, and a runtime that came up meanwhile is not booted', async () => {
  states = { browser: ['stopped', 'running'], server: ['stopped', 'running'] };
  const release = await holdHost();
  const launch = ready();
  await queued();
  assert.deepEqual(calls, ['probe:server'], 'nothing boots while another slot is busy');
  release();
  await launch;
  assert.deepEqual(calls, [
    'probe:server',
    'probe:server',
    'probe:browser',
    'pressure',
    'boot:browser',
    'probe:browser',
  ]);
  (await holdHost())();
});
test('a queued boot is its own substep that says what held the host', async () => {
  const release = await holdHost();
  const collector = createSubStepCollector();
  const step = (name: string, detail: string) => collector.emit('dispatch.step', { name, detail });
  step('runtime', 'Starting the run runtime...');
  const launch = ensureRunRuntimeReady('slot', 'run', async () => {}, undefined, {
    pollMs: 1,
    step,
  });
  await queued();
  release();
  await launch;
  const substeps = collector.finish();
  assert.deepEqual(
    substeps.map(({ name }) => name),
    ['runtime', 'host-permit', 'runtime'],
  );
  assert.match(
    substeps[1]!.detail!,
    /^Acquired boot-host .*queued behind other running preflight$/,
  );
});
test('a healthy runtime, and a blind review, never wait for the host', async () => {
  const release = await holdHost();
  states = { browser: ['running'], server: ['running'] };
  await ready();
  run.engineState = blindTrial(true);
  await ready();
  release();
  assert.equal(
    details.some((detail) => detail?.includes('Waiting to run')),
    false,
  );
});
test('a launch that loses its slot while queued leaves the queue and boots nothing', async () => {
  const release = await holdHost();
  const launch = ready();
  await queued();
  row.current_run_id = 'successor';
  await assert.rejects(launch, /ownership changed/);
  assert.deepEqual(calls, ['probe:server']);
  release();
  (await holdHost())();
});
test('a failed boot gives the host back', async () => {
  controlOk = false;
  await assert.rejects(ready(), /failed to boot/);
  (await holdHost())();
});
