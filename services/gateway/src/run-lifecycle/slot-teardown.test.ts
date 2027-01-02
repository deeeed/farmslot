import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, mock, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';

import {
  cancelledRunHoldReason,
  FLOW_STEPS,
  type Run,
  slotRecoveryEligibility,
  type SlotResource,
} from '@farmslot/protocol';

// mock.module replaces a module wholesale, so the real namespaces are spread in
// and only the slot row, project vars, exec layer, worker stop, run store,
// capability ownership release and transcript archive are faked. The fake exec models the prepare identity file
// and the process group the holder lives in. The task watcher stays real: its
// import graph reaches slot-teardown, which would then load before the mocks apply.
import * as realCore from '../core/index.js';
import * as realTmux from '../core/tmux.js';
import { TMUX_FIELD_SEPARATOR } from '../core/tmux-fields.js';
import * as realOwnedStop from '../runners/owned-stop.js';
import * as realSessionArchive from '../runners/session-archive.js';
import type { RunnerDescendantPidProbe } from '../runners/session-process.js';
import * as realSessionProcess from '../runners/session-process.js';
import * as realRunStore from '../runs/store.js';

const RUN_ID = 'run-cancelled';
const SLOT_ID = 'macpro-mm-pixel6';
const IDENTITY = '/slot/.agent/preflight.identity';
const SCOPE = 'a'.repeat(32);

let slotRow: Record<string, unknown> | null;
let slotWrites: Record<string, unknown>[];
let commands: string[];
/** Scope in the identity file, null once a reap removed it. */
let recordedScope: string | null;
/** The preflight group (and its farmslot-prepare-scope holder) is running. */
let holderAlive: boolean;
/** The group ignores SIGKILL too, so the reap reports it and keeps the identity. */
let holderSurvives: boolean;
/** Runs when the canceller reads the recorded scope, before its ownership re-check. */
let onIdentityRead: (() => void) | null;
let otherRuns: Run[];
let archived: number;
let liveRun: boolean;
let workerBlocker: string | null;
let providerCleanups: number;
let workspaceHelperAlive = false;
let rawProcessCensus: string | null = null;
let cwdProcessCensus: string | null = null;
let tmuxInventory = '';
let logTailArgs = '';
let logTailArgsExitCode = 0;
let devServerLog: string | undefined;
/** The pane process's own command line, as `ps` reports it. */
let paneLaunch = '';
let shellChildFiles = '';
let shellChildIdentity = '';
let shellChildProbeExit = 0;
let runnerProbe: RunnerDescendantPidProbe = { state: 'absent' };
let runnerProbePids: string[] = [];
let runUpdates: Partial<Run>[] = [];
let slotAgentKills: string[] = [];
let slotAgentKillError: Error | null = null;

/** A process on the slot machine, for the browser session a run leaves behind. */
interface SlotProcess {
  pid: number;
  ppid: number;
  pgid: number;
  args: string;
  /** The program path the occupancy census reads; `node` unless the test names one. */
  comm?: string;
  cwd: string;
  onCdpPort?: boolean;
  /** The run whose worker launch its environment names, when the kernel shows its environment. */
  launchedBy?: string;
  /** Ignores SIGKILL, so the reap must name it. */
  survives?: boolean;
  alive: boolean;
}
const STARTED = 'Sun Oct 18 08:48:13 2026';
let slotProcesses: SlotProcess[] = [];
let configuredCdpPort: string | undefined;
let daemonRecords: Array<{ pid: number; start: string; updater: boolean }> = [];
let onDaemonCensus: (() => void) | null = null;
let leases: Array<Record<string, unknown>> = [];
/** The gateway's watched resource processes on the slot (resourceId -> pid). */
let activeResources = new Map<string, { pid: number }>();
let configuredResources: SlotResource[] = [];
let stoppedResources: string[] = [];
/** How many resources had been stopped when the simulator's claim was released. */
let deviceClaimReleases: number[] = [];
let deviceClaimLeft: string | null = null;
let shutdownFailure: string | null = null;
let shutdownSkipped = false;
let resourceStillHealthy = false;
let shutdownHookNeverSettles = false;
let shutdownHookNotSent = false;
let slowShutdown = false;
const slowShutdownStarted = new EventEmitter();
const finishSlowShutdowns = new Map<string, (ok?: boolean) => void>();
const retainedDevices: Promise<unknown>[] = [];
let onResolveResources: (() => void) | null = null;

function browserSessionCensus() {
  const live = slotProcesses.filter((proc) => proc.alive);
  const onPort = live.filter((proc) => proc.onCdpPort).map((proc) => proc.pid);
  return [
    ...live.map((proc) => `${proc.pid} ${proc.ppid} ${proc.pgid} ${STARTED} ${proc.args}`),
    '--repo-- /slot',
    `--cdp-- ${onPort.join(',')}`,
    ...live.filter((proc) => onPort.includes(proc.pid)).flatMap((p) => [`p${p.pid}`, `n${p.cwd}`]),
    '',
  ].join('\n');
}

function reapBrowserSession(cmd: string) {
  const targets = /targets='([^']*)'/.exec(cmd)?.[1] ?? '';
  const survivors: number[] = [];
  for (const line of targets.split('\n')) {
    const [pid, , identity] = line.split('|');
    const proc = slotProcesses.find((candidate) => candidate.pid === Number(pid));
    if (!proc?.alive || identity !== STARTED) continue;
    if (proc.survives) survivors.push(proc.pid);
    else proc.alive = false;
  }
  return survivors.map((pid) => `survivor ${pid}\n`).join('');
}

function reapIdentity(cmd: string) {
  const expected = /if \[ "\$scope" != '([0-9a-f]+)' \]/.exec(cmd)?.[1];
  if (recordedScope && expected && expected !== recordedScope)
    return { stdout: '', stderr: '', exitCode: 0 }; // A foreign scope is left alone.
  if (recordedScope && holderAlive && holderSurvives)
    return { stdout: '', stderr: 'preflight group 4242 survived SIGKILL\n', exitCode: 1 };
  const killed = recordedScope !== null && holderAlive;
  if (killed) holderAlive = false;
  recordedScope = null;
  return {
    stdout: killed ? 'killed verified preflight group (4242)\n' : '',
    stderr: '',
    exitCode: 0,
  };
}

mock.module('../core/index.js', {
  namedExports: {
    ...realCore,
    loadSlotVars: async () => ({
      slotId: SLOT_ID,
      remoteRepo: '/slot',
      host: 'localhost',
      machine: 'teardown-node',
      projectName: 'mm',
      session: 'mmt-1',
      resourceVars: { cdp_port: configuredCdpPort },
    }),
    loadProjectVars: async () => ({
      runtimeDir: '.agent',
      projectJson: { health: { dev_server_log: devServerLog } },
    }),
    readSlotRow: async () => slotRow,
    markSlotStatusIf: async (
      _id: string,
      predicate: (row: Record<string, unknown>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (!slotRow || !predicate(slotRow)) return { applied: false };
      slotWrites.push(fields);
      slotRow = { ...slotRow, ...fields };
      return { applied: true };
    },
    resetSlotIf: async (_id: string, predicate: (row: Record<string, unknown>) => boolean) => {
      if (!slotRow || !predicate(slotRow)) return false;
      if (expectRecipeCollectionBeforeReady)
        assert(!recipeBucketsPresent, 'Owned recipe output must be retained before readiness');
      slotRow = {
        ...slotRow,
        lifecycle: 'ready',
        phase: null,
        current_run_id: null,
        cleanup_run_id: null,
        held_reason: null,
      };
      slotWrites.push(slotRow);
      return true;
    },
    updateSlotStatusIf: async (
      _slotId: string,
      predicate: (slot: Record<string, unknown>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (!slotRow || !predicate(slotRow)) return false;
      slotWrites.push(fields);
      slotRow = { ...slotRow, ...fields };
      return true;
    },
    execOnSlot: async (_vars: unknown, cmd: string) => {
      commands.push(cmd);
      if (cmd.startsWith(': farmslot-runner-daemon-census')) {
        onDaemonCensus?.();
        return {
          stdout:
            slotProcesses
              .filter((proc) => proc.alive)
              .map((proc) => `${proc.pid} ${proc.ppid} ${proc.pgid} ${STARTED} ${proc.args}\n`)
              .join('') +
            '--records--\n' +
            JSON.stringify({
              home: '/.farmslot-runtime/slot/.agent/codex-home',
              records: daemonRecords,
            }),
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.startsWith(': farmslot-browser-session-census'))
        return { stdout: browserSessionCensus(), stderr: '', exitCode: 0 };
      if (cmd.startsWith(': farmslot-owned-process-reap'))
        return { stdout: reapBrowserSession(cmd), stderr: '', exitCode: 0 };
      if (cmd.startsWith(': farmslot-worker-process-census')) {
        const marks = /-v marks='([^']*)'/.exec(cmd)?.[1].split(' ') ?? [];
        const asked = / -p ([\d,]+) /.exec(cmd)?.[1].split(',') ?? [];
        return {
          stdout: slotProcesses
            .filter(
              (proc) =>
                proc.alive &&
                asked.includes(String(proc.pid)) &&
                proc.launchedBy &&
                marks.includes(`FARMSLOT_WORKER_RUN_ID=${proc.launchedBy}`),
            )
            .map((proc) => `${proc.pid}\n`)
            .join(''),
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.includes('list-panes -a')) return { stdout: tmuxInventory, stderr: '', exitCode: 0 };
      if (cmd.startsWith('lsof -a -p '))
        return { stdout: shellChildFiles, stderr: '', exitCode: shellChildProbeExit };
      if (cmd.startsWith('ps -ww -o pid=,ppid=,pgid=,lstart=,command= -p'))
        return { stdout: shellChildIdentity, stderr: '', exitCode: shellChildProbeExit };
      if (cmd.startsWith('ps -ww -o args= -p'))
        return { stdout: logTailArgs, stderr: '', exitCode: logTailArgsExitCode };
      if (cmd.startsWith('ps -ww -o pid=,args= -p'))
        return {
          stdout: slotProcesses.map((proc) => `${proc.pid} ${proc.args}\n`).join(''),
          stderr: '',
          exitCode: 0,
        };
      if (cmd.startsWith('ps -ww -o command= -p'))
        return { stdout: paneLaunch, stderr: '', exitCode: paneLaunch ? 0 : 1 };
      const display = /display-message -p -t '(%\d+)'/.exec(cmd);
      const shown =
        display &&
        tmuxInventory
          .split('\n')
          .map((line) => line.split(TMUX_FIELD_SEPARATOR))
          .find((fields) => fields[1] === display[1]);
      if (shown)
        return {
          stdout: `${shown.slice(0, 3).join(TMUX_FIELD_SEPARATOR)}\n`,
          stderr: '',
          exitCode: 0,
        };
      if (/send-keys -t '%\d+' -l '\/exit'/.test(cmd)) runnerProbe = { state: 'absent' };
      if (cmd.startsWith('lsof -a -d cwd'))
        return {
          stdout:
            cwdProcessCensus ??
            (workspaceHelperAlive
              ? 'p999\nn/slot\n'
              : slotProcesses
                  .filter((proc) => proc.alive)
                  .map((proc) => `p${proc.pid}\nn${proc.cwd}\n`)
                  .join('')),
          stderr: '',
          exitCode: 0,
        };
      if (cmd.startsWith('ps -axo'))
        return {
          stdout:
            rawProcessCensus ??
            (workspaceHelperAlive
              ? '999 1 999 Fri Oct 9 01:00:00 2026 node\n'
              : slotProcesses
                  .filter((proc) => proc.alive)
                  .map(
                    (proc) =>
                      `${proc.pid} ${proc.ppid} ${proc.pgid} ${STARTED} ${proc.comm ?? 'node'}\n`,
                  )
                  .join('')),
          stderr: '',
          exitCode: 0,
        };
      if (cmd.startsWith(`cat '${IDENTITY}'`)) {
        onIdentityRead?.();
        return {
          stdout: recordedScope ? `4242\t4243\t${recordedScope}\n` : '',
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.includes(`identityfile='${IDENTITY}'`)) return reapIdentity(cmd);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  },
});
mock.module('../core/tmux.js', {
  namedExports: { ...realTmux, resolveTmuxSession: async () => 'mmt-1' },
});
const realDeviceClaims = await import('../fleet/slot-device-claims.js');
mock.module('../fleet/slot-device-claims.js', {
  namedExports: {
    ...realDeviceClaims,
    releaseSlotDeviceClaims: async (slotId: string, owner: string | null) => {
      assert.deepEqual([slotId, owner], [SLOT_ID, RUN_ID]);
      deviceClaimReleases.push(stoppedResources.length);
      return deviceClaimLeft;
    },
  },
});
mock.module('../runners/session-process.js', {
  namedExports: {
    ...realSessionProcess,
    probeRunnerDescendantPid: async (_vars: unknown, panePid: string) => {
      runnerProbePids.push(panePid);
      return runnerProbe;
    },
  },
});

mock.module('../runs/store.js', {
  namedExports: {
    ...realRunStore,
    listRuns: () => ({ runs: otherRuns }),
    getRun: (id: string) => (liveRun && id === RUN_ID ? run : undefined),
    getRunWithArchived: async (id: string) => (id === RUN_ID ? run : undefined),
    persistRunNow: async () => {},
    updateRun: (_id: string, patch: Partial<Run>) => {
      runUpdates.push(patch);
      Object.assign(run, patch);
      return run;
    },
  },
});
// A fresh instance runs the real closed-run worker exit against the fakes above.
const closedRunWorkerStop: typeof import('../runners/owned-stop.js') = await import(
  new URL('../runners/owned-stop.js?closed-run-worker', import.meta.url).href
);
mock.module('../runners/owned-stop.js', {
  namedExports: {
    ...realOwnedStop,
    stopRunOwnedTmuxWorkers: async () => workerBlocker,
    exitClosedRunUnrecordedWorker: closedRunWorkerStop.exitClosedRunUnrecordedWorker,
  },
});
mock.module('../runners/session-archive.js', {
  namedExports: {
    ...realSessionArchive,
    archiveRunnerSessionsForSlotRelease: async () => {
      archived += 1;
      return { summary: 'none' };
    },
  },
});
mock.module('../server.js', { namedExports: { broadcastEvent: () => {} } });
const realSlotIO = await import('../core/slot-io.js');
mock.module('../core/slot-io.js', {
  namedExports: { ...realSlotIO, slotRealpath: async (_vars: unknown, file: string) => file },
});
const realPosture = await import('../methods/runtime-posture.js');
mock.module('../methods/runtime-posture.js', {
  namedExports: {
    ...realPosture,
    getRunResourcePostureReconciler: () => ({
      apply: async () => {
        providerCleanups += 1;
        workspaceHelperAlive = false;
        return { ok: true, transition: { failures: [] } };
      },
    }),
  },
});
// Loaded only after the mocks above, so its graph sees them; teardown imports
// it lazily, so the override below is what releaseRunOwnedCapabilities gets.
const realRuntimeCapabilities = await import('../methods/runtime-capabilities.js');
mock.module('../methods/runtime-capabilities.js', {
  namedExports: {
    ...realRuntimeCapabilities,
    getRuntimeCapabilityRegistry: () => ({
      withSlotResourceShutdown: async <T>(
        _slotId: string,
        owner: string,
        _resourceId: string,
        _device: boolean,
        shutdown: (retainDevice: (stillRunning: Promise<unknown>) => void) => Promise<T>,
      ) =>
        leases.some((lease) => {
          const leaseOwner = lease.owner;
          return (
            leaseOwner &&
            typeof leaseOwner === 'object' &&
            'runId' in leaseOwner &&
            leaseOwner.runId !== owner &&
            lease.state === 'acquired'
          );
        })
          ? { ok: false, reason: 'Another runtime capability owner still uses this slot' }
          : {
              ok: true,
              value: await shutdown((stillRunning) => retainedDevices.push(stillRunning)),
            },
      settledStatus: async () => ({
        catalog: [],
        leases,
      }),
      releaseRunTerminal: async () => {
        providerCleanups += 1;
        workspaceHelperAlive = false;
        return { ok: true, failures: [] };
      },
    }),
  },
});

const realResourceManager = await import('../fleet/resource-manager.js');
mock.module('../fleet/resource-manager.js', {
  namedExports: {
    ...realResourceManager,
    getActiveResources: () => activeResources,
    resolveSlotResources: async () => {
      onResolveResources?.();
      return configuredResources;
    },
    executeResourceControl: async (_slotId: string, resourceId: string, action: string) => {
      assert.equal(action, 'shutdown');
      stoppedResources.push(resourceId);
      if (slowShutdown)
        return new Promise<{ ok: boolean; detail: string }>((resolve) => {
          finishSlowShutdowns.set(resourceId, (ok = true) =>
            resolve({ ok, detail: ok ? 'stopped' : 'still running' }),
          );
          slowShutdownStarted.emit(resourceId);
        });
      if (shutdownHookNotSent)
        return { ok: false, detail: 'No node connected for biggy', hookSent: false };
      if (shutdownSkipped) return { ok: true, detail: 'skipped (port not configured)' };
      return {
        ok: resourceId !== shutdownFailure,
        detail: resourceId === shutdownFailure ? 'still running' : 'stopped',
      };
    },
    executeResourceHealth: async () => ({ ok: resourceStillHealthy }),
  },
});
// Loaded after the resource-manager mock, so the real stop below still uses it.
const realSlotCleanup = await import('../fleet/slot-cleanup.js');
mock.module('../fleet/slot-cleanup.js', {
  namedExports: {
    ...realSlotCleanup,
    shutdownSlotResource: async (
      ...args: Parameters<typeof realSlotCleanup.shutdownSlotResource>
    ) => {
      if (!shutdownHookNeverSettles) return realSlotCleanup.shutdownSlotResource(...args);
      // The hook timed out and is still running: its late settle never lands.
      args[4].push(
        new Promise<Awaited<ReturnType<typeof realSlotCleanup.shutdownSlotResource>>>(() => {}),
      );
      return { resourceId: args[1], kind: 'skipped', reason: 'timeout after 15000ms', torn: false };
    },
  },
});

const realRelease = await import('../methods/slot/release.js');
mock.module('../methods/slot/release.js', {
  namedExports: {
    ...realRelease,
    killSlotAgents: async (slotId: string) => {
      slotAgentKills.push(slotId);
      if (slotAgentKillError) throw slotAgentKillError;
    },
  },
});

const safeIdle = await import('./safe-idle-slot.js');
let idleReturnResult: import('./safe-idle-slot.js').SafeIdleSlotResult = {
  kind: 'unavailable',
  reason: 'No fixture Git checkout',
};
let idleReturnCalls = 0;
let idleReturnRetained: (boolean | undefined)[] = [];
let onIdleReturn: (() => void) | undefined;
mock.module('./safe-idle-slot.js', {
  namedExports: {
    ...safeIdle,
    reuseSafeIdleSlot: async (
      _slotId: string,
      _emit: unknown,
      expected?: { retainedCandidate?: boolean },
    ) => {
      idleReturnCalls++;
      idleReturnRetained.push(expected?.retainedCandidate);
      onIdleReturn?.();
      if (idleReturnResult.kind === 'ready' && slotRow) {
        slotRow = {
          ...slotRow,
          current_run_id: null,
          cleanup_run_id: null,
          lifecycle: 'ready',
          phase: null,
          held_reason: null,
        };
      }
      return idleReturnResult;
    },
  },
});
const realBlindTrial = await import('../evals/blind-trial.js');
let blindRestores: string[] = [];
let blindRestoreResult: string | null = null;
let onBlindRestore: (() => void) | undefined;
mock.module('../evals/blind-trial.js', {
  namedExports: {
    ...realBlindTrial,
    restoreFinishedBlindTrialGit: async (target: Run) => {
      // A blind trial's restore runs before the run gives the slot up.
      if (target.engineState?.evalExperiment?.blind) {
        assert.ok(
          slotRow?.current_run_id === target.id || slotRow?.cleanup_run_id === target.id,
          'restored while the run owns the slot',
        );
        assert.notEqual(slotRow?.lifecycle, 'ready');
      }
      blindRestores.push(target.id);
      onBlindRestore?.();
      return blindRestoreResult;
    },
  },
});
let expectRecipeCollectionBeforeReady = false;
let recipeBucketsPresent = false;
let recipeCollections = 0;
let recipeArchiveError: Error | null = null;
const recipeArtifacts = await import('./recipe-artifacts.js');
mock.module('./recipe-artifacts.js', {
  namedExports: {
    ...recipeArtifacts,
    archiveRunRecipeArtifacts: async (_run: Run, beforeRemove: () => Promise<void>) => {
      if (!recipeBucketsPresent) return;
      await beforeRemove();
      assert.equal(slotRow?.phase, 'releasing');
      recipeCollections++;
      if (recipeArchiveError) throw recipeArchiveError;
      recipeBucketsPresent = false;
    },
  },
});
const {
  slotTeardownBlocker,
  stopRunOwnedTmuxAndWatches,
  retryOccupiedRunSlot,
  shutdownRunSlotResources,
} = await import('./slot-teardown.js');
const { UnconfirmedStops } = await import('./unconfirmed-stops.js');
const { connectNodeAgent, connectSettlingNode } =
  await import('../fleet/settling-node.test-support.js');
const { replaySlotReclaimCheck } = await import('../methods/run/replay-step.js');
const { activeRunOnSlotReason, parentHoldForWarmChild } =
  await import('../methods/dispatch/slot-scoring.js');
const { buildFleetRefreshSnapshot } = await import('../methods/fleet.js');
const { defaultCancelCollaborators } = await import('./cancel-transition.js');
const { reclaimCancelledSlot, cancelledSlotReplayRefusal } =
  await import('./cancelled-slot-reclaim.js');
const { releaseCompletedRunSlot } = await import('../methods/run/lifecycle-control.js');
const { clearConsecutivePidBlock } = await import('./cleanup-hold.js');

const { makeRun: makeCleanupRun } = await import('../run-engine/test-fixtures.js');
const run = makeCleanupRun({
  id: RUN_ID,
  slotId: SLOT_ID,
  status: 'cancelled',
  agentContexts: [],
});
const reaps = () => commands.filter((cmd) => cmd.includes(`identityfile='${IDENTITY}'`));

beforeEach(() => {
  clearConsecutivePidBlock();
  expectRecipeCollectionBeforeReady = false;
  recipeBucketsPresent = false;
  recipeCollections = 0;
  recipeArchiveError = null;
  configuredCdpPort = '9542';
  blindRestores = [];
  blindRestoreResult = null;
  onBlindRestore = undefined;
  idleReturnRetained = [];
  run.engineState = undefined;
  run.status = 'cancelled';
  idleReturnResult = { kind: 'ready' };
  idleReturnCalls = 0;
  onIdleReturn = undefined;
  run.slotReclaimed = undefined;
  run.steps = [];
  slotRow = { current_run_id: RUN_ID, slot_epoch: 1 };
  slotWrites = [];
  commands = [];
  recordedScope = SCOPE;
  holderAlive = true;
  holderSurvives = false;
  onIdentityRead = null;
  otherRuns = [];
  archived = 0;
  liveRun = true;
  workerBlocker = null;
  providerCleanups = 0;
  workspaceHelperAlive = false;
  rawProcessCensus = null;
  cwdProcessCensus = null;
  tmuxInventory = '';
  logTailArgs = 'tail -F /slot/.agent/dev-server.log';
  logTailArgsExitCode = 0;
  devServerLog = '{{runtime_dir}}/dev-server.log';
  paneLaunch = '';
  shellChildFiles = '';
  shellChildIdentity = '';
  shellChildProbeExit = 0;
  run.agentContexts = [];
  run.taskFile = null;
  runnerProbe = { state: 'absent' };
  runnerProbePids = [];
  slotProcesses = [];
  daemonRecords = [];
  onDaemonCensus = null;
  leases = [];
  activeResources = new Map();
  runUpdates = [];
  slotAgentKills = [];
  slotAgentKillError = null;
  configuredResources = [];
  stoppedResources = [];
  deviceClaimReleases = [];
  deviceClaimLeft = null;
  shutdownFailure = null;
  slowShutdown = false;
  slowShutdownStarted.removeAllListeners();
  finishSlowShutdowns.clear();
  shutdownSkipped = false;
  resourceStillHealthy = false;
  shutdownHookNeverSettles = false;
  shutdownHookNotSent = false;
  retainedDevices.length = 0;
  onResolveResources = null;
});

function slotRuntimeResources(): SlotResource[] {
  return ['dev-server', 'browser', 'ios-sim'].map((id) => ({
    id,
    definition: {
      type: id === 'ios-sim' ? 'device' : id === 'browser' ? 'browser' : 'dev-server',
      label: id,
      controllable: true,
      streamable: false,
      hooks: { shutdown: 'stop-owned-fixture' },
    },
    // Detached services can have no watcher, including after node reconnect.
    status: 'unknown',
  }));
}

for (const status of ['done', 'failed', 'cancelled'] as const) {
  test(`${status} stops the slot runtime and an idle worker without a recorded conversation`, async () => {
    run.status = status;
    configuredResources = slotRuntimeResources();
    workerBlocker = 'Worker dev has no exact pane identity; cleanup deferred';
    if (status === 'cancelled') {
      const cancel = defaultCancelCollaborators();
      await cancel.releaseCapabilities(run);
      await cancel.releaseSlot(run);
      assertKeptForReplay();
    } else {
      assert.equal((await releaseCompletedRunSlot(run)).released, true);
    }
    assert.deepEqual(slotAgentKills, [SLOT_ID]);
    assert.deepEqual(deviceClaimReleases, [0]);
    assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
  });
}

for (const status of ['monitoring', 'reviewing'] as const) {
  test(`terminal cleanup preserves a live ${status} stacked child or fix round`, async () => {
    run.status = 'done';
    configuredResources = slotRuntimeResources();
    otherRuns = [{ ...run, id: 'live-child', parentRunId: run.id, status }];
    workerBlocker = 'Worker dev has no exact pane identity; cleanup deferred';
    assert.equal((await releaseCompletedRunSlot(run)).released, false);
    assert.deepEqual(slotAgentKills, []);
    assert.deepEqual(deviceClaimReleases, []);
    assert.deepEqual(stoppedResources, []);
  });
}

test('slot cleanup frees the simulator first and names a claim that stays', async () => {
  configuredResources = slotRuntimeResources();
  deviceClaimLeft = 'daemon 42 also holds another device';
  const result = await realSlotCleanup.slotCleanup({ slotId: SLOT_ID, reason: 'manual' });
  assert.deepEqual(deviceClaimReleases, [0]);
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
  assert.equal(result.skippedReason?.['agent-device'], deviceClaimLeft);
});

test('a failed runtime shutdown is recorded and does not publish the slot ready', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources();
  shutdownFailure = 'dev-server';
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, false);
  assert.match(result.skipped ?? '', /dev-server.*still running/);
  assert.notEqual(slotRow?.lifecycle, 'ready');
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
});

test('a cleanup retry that finds the same blocker does not rewrite the run', async () => {
  run.status = 'done';
  run.slotTeardownSkipped = undefined;
  otherRuns = [{ ...run, id: 'live-child', parentRunId: run.id, status: 'monitoring' }];
  for (let pass = 0; pass < 3; pass++)
    assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.deepEqual(
    runUpdates.filter((patch) => 'slotTeardownSkipped' in patch),
    [{ slotTeardownSkipped: 'Another active run live-child uses this slot' }],
  );
});

test('a failed browser shutdown settles once instead of rerunning teardown on every reconcile', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources();
  shutdownFailure = 'browser';
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  const recorded = runUpdates.length;
  for (let tick = 0; tick < 2; tick++) assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server'], 'teardown ran once');
  assert.equal(providerCleanups, 1);
  assert.equal(runUpdates.length, recorded, 'the done run is not rewritten each tick');
  assert.equal(run.slotTeardownSkipped, 'browser: still running');
  assert.equal(slotRow?.held_reason, 'browser: still running');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.equal(slotRow?.cleanup_stop_unconfirmed, true);
  assert.notEqual(slotRow?.lifecycle, 'ready');
});

test('a skipped shutdown and a surviving healthy resource retain cleanup ownership', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources().slice(0, 1);
  shutdownSkipped = true;
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.notEqual(slotRow?.lifecycle, 'ready');
  shutdownSkipped = false;
  resourceStillHealthy = true;
  configuredResources[0].definition.hooks!.health = 'fixture-health';
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.match(String(slotRow?.held_reason), /still running/);
});

// F330: mini-mme-3's teardown waited with no bound on a hook that never settled.
test(
  'a shutdown hook that never settles returns within the grace, unconfirmed',
  { timeout: 5_000 },
  async () => {
    run.status = 'done';
    configuredResources = slotRuntimeResources().filter((resource) => resource.id === 'ios-sim');
    shutdownHookNeverSettles = true;
    const unconfirmed = new UnconfirmedStops();
    assert.equal(
      await shutdownRunSlotResources(run, unconfirmed, { settleGraceMs: 20 }),
      'ios-sim: shutdown hook still running after its timeout',
    );
    assert.deepEqual(unconfirmed.resourceIds, ['ios-sim']);
    assert.equal(retainedDevices.length, 1, 'the device stays fenced until the hook settles');
  },
);

// biggy-mme-1's dev-server stop waited for a node bundle that never arrived, so the hook never ran,
// yet the slot was held as if it had and nothing retried it.
test('a stop hook that was never sent holds the slot only until a retry can send it', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources().filter((resource) => resource.id === 'dev-server');
  shutdownHookNotSent = true;
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.equal(slotRow?.held_reason, 'dev-server: No node connected for biggy');
  assert.notEqual(slotRow?.cleanup_stop_unconfirmed, true);
  shutdownHookNotSent = false;
  idleReturnResult = { kind: 'ready' };
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.deepEqual(stoppedResources, ['dev-server', 'dev-server'], 'the retry sent the stop');
});

// biggy-mme-2's dev-server stop ended after 44 s, just past the grace, and the slot stayed held.
for (const healthy of [false, true])
  test(
    `a stop confirmed after the grace hands its hold back for retry unless still healthy=${healthy}`,
    { timeout: 5_000 },
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
      run.status = 'done';
      configuredResources = slotRuntimeResources().filter(
        (resource) => resource.id === 'dev-server',
      );
      configuredResources[0].definition.hooks!.health = 'fixture-health';
      resourceStillHealthy = healthy;
      slowShutdown = true;
      const started = once(slowShutdownStarted, 'dev-server');
      const released = releaseCompletedRunSlot(run);
      await started;
      t.mock.timers.tick(15_000);
      await setImmediate();
      t.mock.timers.tick(30_000);
      assert.equal((await released).released, false);
      assert.match(String(slotRow?.held_reason), /still running after its timeout/);
      assert.equal(slotRow?.cleanup_stop_unconfirmed, true);
      assert.equal(await retryOccupiedRunSlot(SLOT_ID), false, 'the hook may still be running');

      slowShutdown = false;
      finishSlowShutdowns.get('dev-server')!();
      await setImmediate();
      t.mock.timers.tick(500);
      for (let turn = 0; turn < 20; turn++) await setImmediate();
      assert.equal(slotRow?.cleanup_stop_unconfirmed === true, healthy);
      assert.equal(slotRow?.lifecycle, 'held', 'only the retry releases the slot');
      if (healthy) return;
      t.mock.timers.reset();
      idleReturnResult = { kind: 'ready' };
      assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
    },
  );

/** Holds the slot on a dev-server stop that outlasts its grace; returns what ends that stop. */
async function holdOnLateStop(t: TestContext) {
  const started = once(slowShutdownStarted, 'dev-server');
  const released = releaseCompletedRunSlot(run);
  await started;
  t.mock.timers.tick(15_000);
  await setImmediate();
  t.mock.timers.tick(30_000);
  assert.equal((await released).released, false);
  assert.equal(slotRow?.cleanup_stop_unconfirmed, true);
  const finish = finishSlowShutdowns.get('dev-server')!;
  return async (ok = true) => {
    finish(ok);
    for (let turn = 0; turn < 20; turn++) await setImmediate();
  };
}

function lateStopFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  run.status = 'done';
  configuredResources = slotRuntimeResources().filter((resource) => resource.id === 'dev-server');
  slowShutdown = true;
}

for (const superseded of ['failed operator release', 'new epoch'] as const)
  test(
    `a stop confirmed after the grace leaves a hold from a ${superseded} alone`,
    { timeout: 5_000 },
    async (t) => {
      lateStopFixture(t);
      const finish = await holdOnLateStop(t);
      if (superseded === 'failed operator release')
        slotRow = { ...slotRow, held_reason: 'timed out. Cleanup stop is unconfirmed; retry' };
      else slotRow = { ...slotRow, slot_epoch: Number(slotRow?.slot_epoch) + 1 };
      await finish();
      assert.equal(slotRow?.cleanup_stop_unconfirmed, true);
    },
  );

// Two cleanups of one slot can each leave a stop running; the retry must wait for both.
for (const [ending, firstEnds, clears] of [
  ['the earlier one first', 'first', true],
  ['the earlier one last', 'last', true],
  ['the earlier one last, in a failure', 'last', false],
] as const)
  test(`a hold waits for the stops of two cleanups, ${ending}`, { timeout: 5_000 }, async (t) => {
    lateStopFixture(t);
    const finishEarlier = await holdOnLateStop(t);
    const finishLater = await holdOnLateStop(t);
    if (firstEnds === 'first') await finishEarlier();
    else await finishLater();
    assert.equal(slotRow?.cleanup_stop_unconfirmed, true, 'the other stop is still running');
    if (firstEnds === 'first') await finishLater();
    else await finishEarlier(clears);
    assert.equal(slotRow?.cleanup_stop_unconfirmed !== true, clears);
  });

for (const resourceId of ['browser', 'dev-server'])
  for (const healthy of [false, true]) {
    test(
      `a timed-out ${resourceId} shutdown settling during grace preserves verified health=${healthy}`,
      { timeout: 5000 },
      async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
        run.status = 'done';
        configuredResources = slotRuntimeResources().filter(
          (resource) => resource.id === resourceId,
        );
        configuredResources[0].definition.hooks!.health = 'fixture-health';
        resourceStillHealthy = healthy;
        slowShutdown = true;
        const unconfirmed = new UnconfirmedStops();
        // Cold module loading can require I/O turns before the hook starts.
        const started = once(slowShutdownStarted, resourceId);
        const shutdown = shutdownRunSlotResources(run, unconfirmed);
        await started;
        const finishSlowShutdown = finishSlowShutdowns.get(resourceId);
        assert(finishSlowShutdown, 'the shutdown hook started');
        t.mock.timers.tick(15000);
        await setImmediate();
        finishSlowShutdown();
        await setImmediate();
        t.mock.timers.tick(500);
        const reason = await shutdown;
        if (healthy) {
          assert(reason?.startsWith(resourceId + ':'));
          assert.deepEqual(unconfirmed.resourceIds, [resourceId]);
        } else {
          assert.equal(reason, null, 'a confirmed late stop must not leave the done slot held');
          assert.deepEqual(unconfirmed.resourceIds, []);
        }
        assert.deepEqual(stoppedResources, [resourceId], 'the hook runs once');
      },
    );
  }

test(
  'explicit cleanup keeps a verified late stop while another resource remains pending',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    configuredResources = slotRuntimeResources()
      .filter((resource) => ['browser', 'dev-server'].includes(resource.id))
      .reverse();
    for (const resource of configuredResources)
      resource.definition.hooks!.health = 'fixture-health';
    slowShutdown = true;
    const serverStarted = once(slowShutdownStarted, 'dev-server');
    const browserStarted = once(slowShutdownStarted, 'browser');
    const cleanup = realSlotCleanup.slotCleanup({ slotId: SLOT_ID, reason: 'manual' });
    await serverStarted;
    assert(finishSlowShutdowns.has('dev-server'));
    t.mock.timers.tick(15000);
    await browserStarted;
    assert(finishSlowShutdowns.has('browser'));
    t.mock.timers.tick(15000);
    await setImmediate();
    finishSlowShutdowns.get('dev-server')!();
    await setImmediate();
    t.mock.timers.tick(500);
    await setImmediate();
    t.mock.timers.tick(15000);
    const result = await cleanup;
    assert.deepEqual(result.cleaned, ['dev-server']);
    assert.deepEqual(result.skipped, ['browser']);
    assert.match(result.skippedReason?.browser ?? '', /timeout/);
  },
);

test('a successor claiming the slot before runtime shutdown keeps all resources', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources();
  onResolveResources = () => {
    slotRow = { current_run_id: 'successor', slot_epoch: 2, phase: 'working' };
  };
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.deepEqual(stoppedResources, []);
  assert.equal(slotRow?.current_run_id, 'successor');
});

test('a foreign capability lease keeps its runtime during terminal cleanup', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources();
  leases = [{ owner: { runId: 'live-child' }, state: 'acquired' }];
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.deepEqual(stoppedResources, []);
});

test('cancel during or after prepare stops the run prepare-scope holder', async () => {
  // Both shapes leave the nohup'd holder behind: a kept-alive preflight window
  // outlives prepare, and an aborted window's descendant cleanup skips the holder.
  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);

  assert.equal(reaps().length, 1, 'release must reap the recorded prepare scope');
  assert.equal(holderAlive, false);
  assert.match(reaps()[0]!, new RegExp(`!= '${SCOPE}'`), 'the reap is fenced to the read scope');
  assert.match(reaps()[0]!, /kill -KILL -"\$group"/, 'the reap waits out and escalates');
  assert.equal(archived, 1);
});

test('releasing twice is a no-op the second time', async () => {
  await stopRunOwnedTmuxAndWatches(run);
  commands = [];

  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);
  assert.equal(reaps().length, 0, 'nothing is recorded, so nothing is signalled');
});

test('a slot another run now owns keeps its prepare scope', async () => {
  slotRow = { current_run_id: 'successor', slot_epoch: 2 };

  await stopRunOwnedTmuxAndWatches(run);

  assert.equal(reaps().length, 0);
  assert.equal(holderAlive, true);
});

test('a slot reserved by another run handoff keeps its prepare scope', async () => {
  slotRow = { current_run_id: RUN_ID, slot_epoch: 1, handoff_run_id: 'successor' };

  await stopRunOwnedTmuxAndWatches(run);

  assert.equal(reaps().length, 0);
  assert.equal(holderAlive, true);
});

test('a slot another active run shares keeps its prepare scope', async () => {
  // Two active runs on one slot: the recorded preflight may be the other run's.
  otherRuns = [{ id: 'sibling', slotId: SLOT_ID, status: 'running' } as unknown as Run];

  await stopRunOwnedTmuxAndWatches(run);

  assert.equal(reaps().length, 0);
  assert.equal(holderAlive, true);
});

test('a successor that claims the slot while the scope is read keeps its prepare', async () => {
  // Release and redispatch race the cancel: the claim lands after the snapshot.
  onIdentityRead = () => {
    slotRow = { current_run_id: 'successor', slot_epoch: 2 };
  };

  await stopRunOwnedTmuxAndWatches(run);

  assert.equal(reaps().length, 0);
  assert.equal(holderAlive, true);
});

test('a scope replaced after the ownership check is not signalled', async () => {
  onIdentityRead = () => {
    queueMicrotask(() => {
      recordedScope = 'b'.repeat(32);
    });
  };

  await stopRunOwnedTmuxAndWatches(run);

  assert.equal(reaps().length, 1);
  assert.equal(holderAlive, true, 'the reap only matches the scope that was read');
  assert.equal(recordedScope, 'b'.repeat(32), 'the successor identity stays recorded');
});

test('a completed run whose holder survives keeps the slot held with the reason', async () => {
  holderSurvives = true;

  const result = await releaseCompletedRunSlot(run);

  assert.equal(result.released, false);
  assert.match(result.skipped ?? '', /Prepare scope cleanup failed: preflight group 4242 survived/);
  const held = slotWrites.at(-1);
  assert.equal(held?.lifecycle, 'held');
  assert.equal(held?.phase, 'occupied');
  assert.match(String(held?.held_reason), /Prepare scope cleanup failed/);
  assert.equal(archived, 1, 'the transcript archive still runs');
  assert.equal(recordedScope, SCOPE, 'the identity is kept for a retry');
});

test('terminal cleanup releases providers independently of a surviving worker hold', async () => {
  workerBlocker = 'Worker primary pane ownership changed; cleanup deferred';
  slotAgentKillError = new Error(workerBlocker);
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, false);
  assert.equal(providerCleanups, 1);
  assert.equal(slotRow?.current_run_id, null);
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.equal(slotRow?.phase, 'occupied');
});

// A cancelled run keeps only the slot it still owns for replay; a cleanup hold
// that names it only as cleanup owner is retried like any terminal run's.
for (const status of ['failed', 'cancelled'] as const) {
  test(`an identified ${status} cleanup hold is freed after its worker disappears`, async () => {
    run.status = status;
    workerBlocker = 'worker still alive';
    slotAgentKillError = new Error(workerBlocker);
    await releaseCompletedRunSlot(run);
    assert.equal(
      slotRow?.current_run_id ?? null,
      null,
      'the hold names the run only as cleanup owner',
    );
    assert.equal(slotRow?.cleanup_run_id, RUN_ID);
    workerBlocker = null;
    assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
    assert.equal(slotRow?.lifecycle, 'ready');
    assert.equal(slotRow?.cleanup_run_id, null);
  });
}

for (const name of ['complete', 'finalize']) {
  test(`an occupied ${name} prerequisite hold retains its workspace and providers`, async () => {
    run.status = 'failed';
    run.steps = [
      { name, status: 'failed', outputs: { gatePrerequisiteRefusal: { kind: 'evidence' } } },
    ];
    for (const owner of [
      { current_run_id: RUN_ID },
      { current_run_id: null, cleanup_run_id: RUN_ID },
    ]) {
      slotRow = {
        ...owner,
        slot_epoch: 4,
        lifecycle: 'held',
        phase: 'occupied',
        held_reason: 'recipe closeout unconfirmed',
      };
      const before = structuredClone(slotRow);
      assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
      assert.deepEqual(slotRow, before);
      assert.equal(providerCleanups, 0);
      assert.equal(archived, 0);
      assert.deepEqual(commands, []);
      assert.deepEqual(slotWrites, []);
      assert.equal(holderAlive, true);
      assert.equal(recordedScope, SCOPE);
    }
  });
}

test('an unconfirmed command stop is retained across reconciliation until explicit release', async () => {
  run.status = 'failed';
  slotRow = {
    slot: SLOT_ID,
    current_run_id: null,
    cleanup_run_id: RUN_ID,
    cleanup_stop_unconfirmed: true,
    slot_epoch: 4,
    lifecycle: 'held',
    phase: 'occupied',
  };
  const probe = {
    slot: SLOT_ID,
    machine: 'localhost',
    platform: 'cli',
    project: 'proof',
    ssh: 'LOCAL',
    dev: '-',
    devserver: '-',
    device: '-',
    cdp: '-',
    fixtures: '-',
    branch: 'main',
    agent: 'idle',
    enabled: true,
    mode: 'dispatch',
    dispatchable: true,
  };
  for (let pass = 0; pass < 2; pass++) {
    slotRow = buildFleetRefreshSnapshot([slotRow], [probe], [], 'now').slots[0]!;
    assert.equal(slotRow.cleanup_stop_unconfirmed, true);
    const before: Record<string, unknown> = structuredClone(slotRow);
    assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
    assert.deepEqual(slotRow, before);
  }
  assert.equal(providerCleanups, 0);
  assert.equal(archived, 0);
  assert.deepEqual(commands, []);
  assert.deepEqual(slotWrites, []);
});

test('an archived terminal owner can finish an identified hold without changing its record', async () => {
  run.status = 'failed';
  slotRow = {
    current_run_id: null,
    cleanup_run_id: RUN_ID,
    slot_epoch: 4,
    lifecycle: 'held',
    phase: 'occupied',
  };
  liveRun = false;
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.equal(providerCleanups, 1);
  assert.equal(slotRow?.lifecycle, 'ready');
});

test('a surviving worker keeps the identified hold across reconciliation', async () => {
  workerBlocker = 'worker still alive';
  slotAgentKillError = new Error(workerBlocker);
  await releaseCompletedRunSlot(run);
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
  assert.equal(slotRow?.phase, 'occupied');
  assert.equal(slotRow?.held_reason, workerBlocker);
});

test('an unidentified hold and a successor claim grant no terminal cleanup authority', async () => {
  for (const row of [
    { current_run_id: null },
    { current_run_id: 'successor', cleanup_run_id: RUN_ID },
  ]) {
    slotRow = { ...row, slot_epoch: 5, lifecycle: 'held', phase: 'occupied' };
    assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
  }
  assert.equal(providerCleanups, 0);
  assert.equal(slotWrites.length, 0);
});

test('a successor claiming during a retry preserves its owner and epoch', async () => {
  run.status = 'failed';
  slotRow = {
    current_run_id: null,
    cleanup_run_id: RUN_ID,
    slot_epoch: 4,
    lifecycle: 'held',
    phase: 'occupied',
  };
  onIdentityRead = () => {
    slotRow = { current_run_id: 'successor', slot_epoch: 5, lifecycle: 'busy', phase: 'working' };
  };
  const result = await retryOccupiedRunSlot(SLOT_ID);
  assert.equal(result, false);
  assert.equal(slotRow?.current_run_id, 'successor');
  assert.equal(slotRow?.slot_epoch, 5);
});

test('terminal provider shutdown precedes the workspace occupancy census', async () => {
  workspaceHelperAlive = true;
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, true);
  assert.equal(workspaceHelperAlive, false);
  assert.equal(providerCleanups, 1);
  assert.equal(slotRow?.lifecycle, 'ready');
});

test('an unreadable live process identity cannot masquerade as an exited occupant', async () => {
  cwdProcessCensus = 'p999\nn/slot\n';
  rawProcessCensus = '999 unreadable identity\n';
  assert.match((await slotTeardownBlocker(run)) ?? '', /Process 999 still uses/);
  rawProcessCensus = '';
  assert.match((await slotTeardownBlocker(run)) ?? '', /identity census is unreadable/);
  rawProcessCensus = '1000 1 1000 Fri Oct 9 01:00:00 2026 node\n';
  assert.equal(await slotTeardownBlocker(run), null, 'the original occupant is verifiably gone');
});

test('a reused configured slot session accepts its unrecorded idle shell', async () => {
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  rawProcessCensus = '111 1 111 Fri Oct 9 01:00:00 2026 /bin/zsh\n';
  cwdProcessCensus = 'p111\nn/slot\n';
  assert.equal(await slotTeardownBlocker(run), null);
});

test('boot failure before worker launch releases a slot whose only pane tails the dev-server log', async () => {
  run.status = 'failed';
  run.agentContexts = [
    {
      id: 'dev',
      role: 'dev',
      label: 'Dev',
      status: 'working',
      slotId: SLOT_ID,
      runId: RUN_ID,
      runner: 'pi',
      target: null,
    },
  ];
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%250${TMUX_FIELD_SEPARATOR}88042${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049${TMUX_FIELD_SEPARATOR}devserver-log\n`;
  rawProcessCensus = '88042 1 88042 Fri Oct 9 01:00:00 2026 /usr/bin/tail\n';
  cwdProcessCensus = 'p88042\nn/slot\n';

  const result = await releaseCompletedRunSlot(run);

  assert.equal(result.released, true, result.skipped);
  assert.equal(slotRow?.phase, null);
  assert.equal(slotRow?.current_run_id, null);
  assert.equal(slotRow?.cleanup_run_id, null);
  assert.equal(run.agentContexts?.[0]?.target, null);
  assert.deepEqual(runnerProbePids, [], 'no worker probe waits on the log pane');
});

test('a childless tail of another file in the dev-server log window still blocks teardown', async () => {
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%250${TMUX_FIELD_SEPARATOR}88042${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049${TMUX_FIELD_SEPARATOR}devserver-log\n`;
  rawProcessCensus = '88042 1 88042 Fri Oct 9 01:00:00 2026 /usr/bin/tail\n';
  cwdProcessCensus = 'p88042\nn/slot\n';
  logTailArgs = 'tail -F /slot/another-file.log';

  assert.match((await slotTeardownBlocker(run)) ?? '', /log pane process 88042 is still occupied/);
});

test('the dev-server log tail requires readable matching arguments and no children', async () => {
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%250${TMUX_FIELD_SEPARATOR}88042${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049${TMUX_FIELD_SEPARATOR}devserver-log\n`;
  const root = '88042 1 88042 Fri Oct 9 01:00:00 2026 /usr/bin/tail\n';
  rawProcessCensus = root;
  cwdProcessCensus = 'p88042\nn/slot\n';
  logTailArgs = '/usr/bin/tail -F /slot/.agent/dev-server.log\n';
  assert.equal(await slotTeardownBlocker(run), null);

  logTailArgsExitCode = 1;
  assert.ok(await slotTeardownBlocker(run), 'unreadable arguments block cleanup');
  logTailArgsExitCode = 0;
  logTailArgs = '';
  assert.ok(await slotTeardownBlocker(run), 'empty arguments block cleanup');
  logTailArgs = 'tail -F /slot/.agent/dev-server.log /slot/another-file.log';
  assert.ok(await slotTeardownBlocker(run), 'an additional file blocks cleanup');
  logTailArgs = 'tail -f /slot/.agent/dev-server.log';
  assert.ok(await slotTeardownBlocker(run), 'only the preparation command is exempt');
  logTailArgs = 'tail -F /slot/.agent/dev-server.log';
  rawProcessCensus = `${root}88043 88042 88042 Fri Oct 9 01:00:00 2026 node\n`;
  assert.ok(await slotTeardownBlocker(run), 'a tail with children blocks cleanup');
  rawProcessCensus = root;
  devServerLog = undefined;
  assert.ok(await slotTeardownBlocker(run), 'an unconfigured log path blocks cleanup');
});

test('a dev-server log name grants no authority over a foreign pane or another process', async () => {
  for (const [session, command] of [
    ['foreign', '/usr/bin/tail'],
    ['mmt-1', 'node'],
  ]) {
    tmuxInventory = `${session}${TMUX_FIELD_SEPARATOR}%250${TMUX_FIELD_SEPARATOR}88042${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049${TMUX_FIELD_SEPARATOR}devserver-log\n`;
    rawProcessCensus = `88042 1 88042 Fri Oct 9 01:00:00 2026 ${command}\n`;
    cwdProcessCensus = 'p88042\nn/slot\n';
    assert.ok(await slotTeardownBlocker(run));
  }
});

test('a foreign controller and a different session origin remain protected', async () => {
  tmuxInventory = `xreview-controller${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  assert.match((await slotTeardownBlocker(run)) ?? '', /without verified slot ownership/);
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/operator${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  assert.match((await slotTeardownBlocker(run)) ?? '', /started outside this slot checkout/);
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}${TMUX_FIELD_SEPARATOR}\n`;
  assert.match((await slotTeardownBlocker(run)) ?? '', /without verified slot ownership/);
});

test('a live unrecorded runner in the reused slot session stays protected', async () => {
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  runnerProbe = { state: 'present', pid: '222' };
  assert.match((await slotTeardownBlocker(run)) ?? '', /is not quiescent/);
});

test('a non-runner child in an unrecorded slot pane still blocks cleanup', async () => {
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  rawProcessCensus =
    '111 1 111 Fri Oct 9 01:00:00 2026 /bin/zsh\n222 111 111 Fri Oct 9 01:00:00 2026 node\n';
  cwdProcessCensus = 'p111\nn/slot\np222\nn/slot\n';
  assert.match((await slotTeardownBlocker(run)) ?? '', /pane process 111 is still occupied/);
});

/** Run ba397e2c on echobridge-3 (F315): the record names %53, its idle claude holds %3. */
function closedRunUnrecordedWorker(taskDir: string | null): void {
  run.taskFile = '/farm/tasks/dev/manual-000163-1102-084955/TASK.md';
  run.agentContexts = [
    {
      id: 'dev',
      role: 'dev',
      label: 'Dev',
      status: 'complete',
      runner: 'claude',
      runId: RUN_ID,
      slotId: SLOT_ID,
      target: { session: 'mmt-1', window: 'dev', pane: '0', paneId: '%53', target: 'mmt-1:dev' },
    },
  ];
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  paneLaunch = taskDir
    ? `bash -c bash -lc 'export DISABLE_OMC=1; if [ -f "\${HOME}/slot/${taskDir}/inputs/inherited/recipe-source.json" ]; then :; fi; claude'`
    : '-zsh';
  runnerProbe = { state: 'present', pid: '222' };
  rawProcessCensus = '111 1 111 Fri Oct 9 01:00:00 2026 /bin/zsh\n';
  cwdProcessCensus = 'p111\nn/slot\n';
}
const exitsSent = () => commands.filter((cmd) => /send-keys -t '%3' -l '\/exit'/.test(cmd)).length;

test('a closed run ends its own unrecorded worker in the slot session instead of deferring', async () => {
  run.status = 'done';
  closedRunUnrecordedWorker('.task/dev/manual-000163-1102-084955');
  assert.equal(await slotTeardownBlocker(run), null);
  assert.equal(exitsSent(), 1);
});

test('a live unrecorded runner launched for another task folder, or none, still defers', async (t) => {
  run.status = 'done';
  const log = t.mock.method(console, 'log', () => undefined);
  for (const taskDir of ['.task/dev/manual-000164-1102-090112', null]) {
    commands = [];
    log.mock.resetCalls();
    closedRunUnrecordedWorker(taskDir);
    assert.equal(
      await slotTeardownBlocker(run),
      'Unrecorded pane %3 in slot session mmt-1 is not quiescent; cleanup deferred',
    );
    assert.equal(exitsSent(), 0);
    // The deferral message stays the same; the log names why the worker was left running.
    assert.ok(
      log.mock.calls.some((call) =>
        /^\[slot-teardown\] .*: left pane %3 running: the pane's launch does not name the run's task directory$/.test(
          String(call.arguments[0]),
        ),
      ),
    );
  }
});

test('an open run never stops an unrecorded worker pane', async () => {
  run.status = 'monitoring';
  closedRunUnrecordedWorker('.task/dev/manual-000163-1102-084955');
  assert.match((await slotTeardownBlocker(run)) ?? '', /without verified slot ownership/);
  assert.ok(!commands.some((cmd) => cmd.includes('send-keys') || cmd.startsWith('ps -ww')));
});

/** Run 22e62daa's macpro-mmt-2 after cancel: the browser session its worker's recipe calls started. */
function leftBrowserSession(): SlotProcess[] {
  const harness = '/home/.farmslot-dev/task-pins/855904b4/inputs/1/metamask-harness';
  const runtime = '/slot/temp/recipe/runtime/terminal';
  return [
    {
      pid: 11425,
      ppid: 1,
      pgid: 11425,
      cwd: '/slot',
      onCdpPort: true,
      args: `node ${harness}/adapters/extension/console-tail.mjs --cdp-port 9542 --extension-log ${runtime}/extension-console.log`,
      alive: true,
    },
    {
      pid: 22867,
      ppid: 1,
      pgid: 22867,
      cwd: '/',
      onCdpPort: true,
      args: `node ${harness}/node_modules/@farmslot/adapter-web/src/web-dapp/wallet-host.mjs --cdp-port 9542 --runtime-dir ${runtime} --target /slot`,
      alive: true,
    },
    {
      pid: 20419,
      ppid: 1,
      pgid: 20419,
      cwd: '/',
      onCdpPort: true,
      args: `/home/chrome/Google Chrome for Testing --remote-debugging-port=9542 --user-data-dir=${runtime}/browser-profile`,
      alive: true,
    },
    {
      pid: 20430,
      ppid: 20419,
      pgid: 20419,
      cwd: '/',
      args: '/home/chrome/Google Chrome for Testing Helper (Renderer) --type=renderer',
      alive: true,
    },
    // Not this run's: a person's Chrome attached to the port, a tool for another
    // checkout, and the slot's dev server, which is not on the CDP port.
    {
      pid: 30001,
      ppid: 1,
      pgid: 30001,
      cwd: '/',
      onCdpPort: true,
      args: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      alive: true,
    },
    {
      pid: 30002,
      ppid: 1,
      pgid: 30002,
      cwd: '/',
      onCdpPort: true,
      args: 'node /slot-2/tool.mjs --cdp-port 9542 --target /slot-2',
      alive: true,
    },
    // The slot's dev server, which dispatch needs, runs in the checkout.
    {
      pid: 40000,
      ppid: 1,
      pgid: 40000,
      cwd: '/slot',
      args: 'node /slot/node_modules/.bin/next dev -p 9342',
      alive: true,
    },
    {
      pid: 40001,
      ppid: 40000,
      pgid: 40000,
      cwd: '/slot',
      args: 'next-server (v15)',
      alive: true,
    },
    // Still attached to a live parent (a worker pane), and a tmux server.
    {
      pid: 50001,
      ppid: 5000,
      pgid: 5000,
      cwd: '/slot',
      onCdpPort: true,
      args: 'node /slot/scripts/probe.mjs --cdp-port 9542',
      alive: true,
    },
    {
      pid: 60001,
      ppid: 1,
      pgid: 60001,
      cwd: '/slot',
      args: 'tmux new-session -d -c /slot node probe.mjs --cdp-port 9542',
      alive: true,
    },
  ];
}
const untouched = [30001, 30002, 40000, 40001, 50001, 60001];
const alivePids = () => slotProcesses.filter((proc) => proc.alive).map((proc) => proc.pid);

test("cancel stops the browser session its run left on the slot's CDP port", async () => {
  slotProcesses = leftBrowserSession();
  activeResources = new Map([['dev-server', { pid: 40000 }]]);

  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);

  assert.deepEqual(alivePids(), untouched, 'only the run session was stopped');
  slotProcesses = slotProcesses.filter((proc) => proc.pid !== 50001 && proc.pid !== 60001);
  assert.equal(
    await slotTeardownBlocker(run),
    null,
    'the dev server is a resident, not an occupant',
  );
});

// Blind-trial diagnostics started Chrome directly on port9557, outside managed9544.
function leftDiagnosticBrowser(): SlotProcess[] {
  return [
    {
      pid: 60370,
      ppid: 1,
      pgid: 60370,
      cwd: '/slot',
      args: '/cache/Google Chrome for Testing --user-data-dir=/slot/temp/diag --remote-debugging-port=9557',
      alive: true,
    },
    {
      pid: 60371,
      ppid: 60370,
      pgid: 60370,
      cwd: '/slot',
      args: '/cache/Google Chrome for Testing Helper --type=renderer',
      alive: true,
    },
  ];
}

for (const cdpPort of ['9542', undefined]) {
  test(`teardown reaps an orphan diagnostic browser with ${cdpPort ? 'a different' : 'no configured'} CDP port`, async () => {
    configuredCdpPort = cdpPort;
    slotProcesses = leftDiagnosticBrowser();
    if (!cdpPort)
      slotProcesses[0].args = slotProcesses[0].args.replace(
        '--remote-debugging-port=9557',
        '--remote-debugging-pipe',
      );

    assert.equal(await stopRunOwnedTmuxAndWatches(run), null);
    assert.equal(await slotTeardownBlocker(run), null);
    assert.deepEqual(alivePids(), []);
  });
}

for (const profile of ['/personal/profile', '/slot-2/temp/diag', '/slot/../other/diag']) {
  test(`diagnostic cleanup preserves a browser using ${profile}`, async () => {
    slotProcesses = leftDiagnosticBrowser();
    slotProcesses[0].args = slotProcesses[0].args.replace('/slot/temp/diag', profile);
    assert.equal(await stopRunOwnedTmuxAndWatches(run), null);
    assert.match(
      (await slotTeardownBlocker(run)) ?? '',
      /Process 60370 still uses the slot repository/,
    );
    assert.deepEqual(alivePids(), [60370, 60371]);
  });
}

test('diagnostic cleanup preserves a browser attached to a live worker', async () => {
  slotProcesses = leftDiagnosticBrowser();
  slotProcesses[0].ppid = 5000;
  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);
  assert.match(
    (await slotTeardownBlocker(run)) ?? '',
    /Process 60370 still uses the slot repository/,
  );
  assert.deepEqual(alivePids(), [60370, 60371]);
});

test('diagnostic cleanup accepts a profile flag with a space separator', async () => {
  slotProcesses = leftDiagnosticBrowser();
  slotProcesses[0].args = slotProcesses[0].args.replace(
    '--user-data-dir=/slot/temp/diag',
    '--user-data-dir /slot/temp/diag',
  );
  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);
  assert.equal(await slotTeardownBlocker(run), null);
  assert.deepEqual(alivePids(), []);
});

test('a diagnostic browser that survives signals keeps a profile-specific hold', async () => {
  slotProcesses = leftDiagnosticBrowser();
  slotProcesses[0].survives = true;
  assert.match(
    (await slotTeardownBlocker(run)) ?? '',
    /Browser session process 60370 .*with a profile in the slot repository did not stop$/,
  );
  assert.deepEqual(alivePids(), [60370]);
});

function leftManagedRunnerDaemons() {
  slotProcesses = [
    {
      pid: 55354,
      ppid: 1,
      pgid: 55354,
      cwd: '/slot',
      args: '/.farmslot-runtime/slot/.agent/codex-home/packages/app-server-daemon/releases/0.166.0/bin/codex app-server --listen unix:///slot-runtime/control.sock --managed-daemon',
      alive: true,
    },
    {
      pid: 55559,
      ppid: 1,
      pgid: 55559,
      cwd: '/slot',
      args: '/.farmslot-runtime/slot/.agent/codex-home/packages/app-server-daemon/releases/0.166.0/bin/codex app-server daemon pid-update-loop',
      alive: true,
    },
  ];
  daemonRecords = [
    { pid: 55354, start: STARTED, updater: false },
    { pid: 55559, start: STARTED, updater: true },
  ];
}

test('done cleanup stops the slot-isolated managed runner daemon and updater', async () => {
  leftManagedRunnerDaemons();
  slotProcesses.push({
    pid: 55355,
    ppid: 55354,
    pgid: 55354,
    cwd: '/slot',
    args: 'node helper.mjs',
    alive: true,
  });
  assert.equal(await stopRunOwnedTmuxAndWatches({ ...run, status: 'done' }), null);
  assert.equal(await slotTeardownBlocker(run), null);
  assert.deepEqual(alivePids(), []);
});

for (const foreign of [
  'missing record',
  'changed start',
  'other home',
  'attached process',
] as const) {
  test(`runner daemon cleanup preserves a ${foreign}`, async () => {
    leftManagedRunnerDaemons();
    slotProcesses = slotProcesses.slice(0, 1);
    daemonRecords = daemonRecords.slice(0, 1);
    if (foreign === 'missing record') daemonRecords = [];
    if (foreign === 'changed start') daemonRecords[0].start = 'Sun Oct 18 08:48:14 2026';
    if (foreign === 'other home')
      slotProcesses[0].args = slotProcesses[0].args.replace(
        '/.farmslot-runtime/slot/',
        '/.farmslot-runtime/other/',
      );
    if (foreign === 'attached process') slotProcesses[0].ppid = 5000;
    assert.equal(await stopRunOwnedTmuxAndWatches({ ...run, status: 'done' }), null);
    assert.deepEqual(alivePids(), [55354]);
    assert.match((await slotTeardownBlocker(run)) ?? '', /Process 55354 still uses/);
  });
}

test('runner cleanup names a daemon that survives signals and keeps its slot held', async () => {
  leftManagedRunnerDaemons();
  slotProcesses[0].survives = true;
  assert.match(
    (await slotTeardownBlocker({ ...run, status: 'done' })) ?? '',
    /Managed runner daemon process\(es\) 55354 did not stop/,
  );
  assert.deepEqual(alivePids(), [55354]);
});

test('runner cleanup leaves the daemon when its slot owner changes during the census', async () => {
  leftManagedRunnerDaemons();
  onDaemonCensus = () => {
    slotRow = { ...slotRow, current_run_id: 'another-run', cleanup_run_id: null };
  };
  await slotTeardownBlocker({ ...run, status: 'done' });
  assert.deepEqual(alivePids(), [55354, 55559]);
  assert.equal(
    commands.some((cmd) => cmd.startsWith(': farmslot-owned-process-reap')),
    false,
  );
});

test('done cleanup preserves an unrecorded worker for another task and its managed daemons', async () => {
  run.status = 'done';
  leftManagedRunnerDaemons();
  closedRunUnrecordedWorker('.task/dev/manual-000164-1102-090112');
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, false);
  assert.match(result.skipped ?? '', /Unrecorded pane %3.*not quiescent/);
  assert.deepEqual(alivePids(), [55354, 55559]);
});

test('done cleanup preserves diagnostic Chrome while an unrecorded worker protects the checkout', async () => {
  run.status = 'done';
  slotProcesses = leftDiagnosticBrowser();
  closedRunUnrecordedWorker('.task/dev/manual-000164-1102-090112');

  const result = await releaseCompletedRunSlot(run);

  assert.equal(result.released, false);
  assert.match(result.skipped ?? '', /Unrecorded pane %3.*not quiescent/);
  assert.deepEqual(alivePids(), [60370, 60371]);
});

test('a dev server the gateway does not watch still holds the slot', async () => {
  slotProcesses = leftBrowserSession().filter((proc) => proc.pid !== 50001 && proc.pid !== 60001);

  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);

  assert.equal(
    await slotTeardownBlocker(run),
    'Process 40000 still uses the slot repository; slot teardown was skipped',
  );
});

/** The host's one adb server and watchman, started by whichever run first needed them. */
function sharedHostDaemons(): SlotProcess[] {
  const shared = { ppid: 1, cwd: '/slot', alive: true, launchedBy: RUN_ID };
  return [
    {
      ...shared,
      pid: 22553,
      pgid: 22553,
      args: 'adb -L tcp:5037 fork-server server --reply-fd 4',
      comm: 'adb',
    },
    {
      ...shared,
      pid: 22554,
      pgid: 22554,
      args: '/opt/homebrew/bin/watchman --foreground --logfile=/tmp/log',
      comm: '/opt/homebrew/bin/watchman',
    },
  ];
}

test('a finished run releases a slot whose checkout only started the shared host daemons', async () => {
  run.status = 'done';
  slotProcesses = sharedHostDaemons();

  const result = await releaseCompletedRunSlot(run);

  assert.deepEqual(result, { released: true });
  assert.equal(slotRow?.lifecycle, 'ready');
  assert.deepEqual(alivePids(), [22553, 22554], 'other slots still use the daemons');
});

test('a slot already held for a shared host daemon is released by the held-slot retry', async () => {
  run.status = 'failed';
  slotProcesses = [{ ...sharedHostDaemons()[0]!, comm: 'editor', launchedBy: undefined }];
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.equal(slotRow?.lifecycle, 'held');

  slotProcesses = sharedHostDaemons();
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.equal(slotRow?.lifecycle, 'ready');
});

test('an adb command that is not the detached server still holds the slot', async () => {
  const server = sharedHostDaemons()[0]!;
  for (const client of [
    { ...server, ppid: 40 },
    { ...server, pgid: 40 },
    { ...server, args: 'adb logcat -f ./device.log' },
  ]) {
    slotProcesses = [client];
    assert.equal(
      await slotTeardownBlocker(run),
      'Process 22553 still uses the slot repository; slot teardown was skipped',
    );
  }
});

/** Detached background tree: the worker's shell is gone, its `&` subshell and server are not. */
function leftBackgroundServer(): SlotProcess[] {
  const shared = { pgid: 31327, cwd: '/slot', alive: true };
  return [
    { ...shared, pid: 31328, ppid: 1, args: 'bash' },
    { ...shared, pid: 31331, ppid: 31328, args: 'python -m http.server 9399', launchedBy: RUN_ID },
  ];
}

test('a closed run stops the background server its worker left in the checkout', async () => {
  run.status = 'done';
  slotProcesses = leftBackgroundServer();

  assert.equal(await slotTeardownBlocker(run), null);
  assert.deepEqual(alivePids(), []);
});

test('a background process that survives its stop is named and keeps the slot held', async () => {
  run.status = 'done';
  slotProcesses = leftBackgroundServer();
  slotProcesses[1].survives = true;

  assert.equal(
    await slotTeardownBlocker(run),
    'Process 31331 still uses the slot repository; slot teardown was skipped',
  );
  const reaps = commands.filter((cmd) => cmd.startsWith(': farmslot-owned-process-reap'));
  assert.equal(reaps.length, 1, 'one inspection signals once');
});

test('an open run or a fenced inspection names the background server and stops nothing', async () => {
  for (const [status, options] of [
    ['monitoring', {}],
    ['done', { inspectReleaseFence: true }],
  ] as const) {
    run.status = status;
    slotProcesses = leftBackgroundServer();
    assert.equal(
      await slotTeardownBlocker(run, options),
      'Process 31328 still uses the slot repository; slot teardown was skipped',
    );
    assert.deepEqual(alivePids(), [31328, 31331]);
  }
});

test('a browser session process that survives SIGKILL is named and keeps the slot held', async () => {
  slotProcesses = leftBrowserSession();
  slotProcesses.find((proc) => proc.pid === 20419)!.survives = true;

  const blocker = await stopRunOwnedTmuxAndWatches(run);

  assert.match(
    blocker ?? '',
    /^Browser session process 20419 \(\/home\/chrome\/Google Chrome for Testing --remote-debugging-port=9542 .*\) on CDP port 9542 did not stop$/,
  );
  assert.deepEqual(alivePids(), [20419, ...untouched]);
});

test('while a capability lease holds the slot, its release effect decides', async () => {
  slotProcesses = leftBrowserSession();
  leases = [{ owner: { runId: RUN_ID }, state: 'acquired' }];

  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);

  assert.equal(alivePids().length, slotProcesses.length);
});

test('a process a released lease recorded is never reaped', async () => {
  slotProcesses = leftBrowserSession();
  leases = [
    {
      owner: { runId: RUN_ID },
      state: 'released',
      providerProcesses: [{ pid: 20419, group: 20419, identity: STARTED }],
    },
  ];

  assert.equal(await stopRunOwnedTmuxAndWatches(run), null);

  assert.deepEqual(alivePids(), [20419, 20430, ...untouched]);
});

test('the browser session of a slot another active run uses is left alone', async () => {
  slotProcesses = leftBrowserSession();
  otherRuns = [{ ...run, id: 'run-active', status: 'monitoring' } as Run];

  await stopRunOwnedTmuxAndWatches(run);

  assert.equal(alivePids().length, slotProcesses.length);
});

/** The slot as replay needs it after cancel: still the run's, held, checkout untouched. */
function assertKeptForReplay() {
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.phase, 'occupied');
  assert.equal(slotRow?.current_run_id, RUN_ID);
  assert.equal(slotRow?.held_reason, cancelledRunHoldReason(RUN_ID));
  assert.equal(replaySlotReclaimCheck(slotRow!, RUN_ID).ok, true, 'run.replayStep reclaims it');
  assert.deepEqual(
    commands.filter((cmd) => /git (reset|clean|checkout)/.test(cmd)),
    [],
    'cancel never touches the checkout',
  );
}

// TAT-4146 run db0b2ef5 on macpro-mmt-1, 10-19 06:47:20Z: the run's own detached harness helper
// was still exiting at cancel, and an editor had the checkout open on Arthur's cancels that day.
test('cancel keeps the slot for replay past its own exiting helper and an editor', async () => {
  slotProcesses = [
    {
      pid: 5054,
      ppid: 1,
      pgid: 5054,
      args: 'node metamask-harness/adapters/extension/console-collector.mjs',
      cwd: '/slot',
      alive: true,
    },
    {
      pid: 44809,
      ppid: 44700,
      pgid: 44700,
      args: 'Cursor Helper (Plugin)',
      cwd: '/slot',
      alive: true,
    },
  ];
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(run);
  assert.equal(await cancel.releaseSlot(run), undefined);

  assertKeptForReplay();
  assert.equal(runUpdates.at(-1)?.slotTeardownSkipped, undefined);
  // Automatic reconciliation leaves the kept slot alone.
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
  assertKeptForReplay();
});

// 510ed181 on macpro-mmt-6, 11-23 16:21Z: cancelled while prepare resolved its base ref. Its worker
// was never dispatched, so there was nothing to replay, yet the slot stayed held for it.
test('a run cancelled before its worker was dispatched releases its slot', async () => {
  const preparing = {
    ...run,
    steps: [
      { name: 'prepare', status: 'skipped', startedAt: '2026-11-23T16:21:09.377Z' },
      { name: 'dispatch', status: 'skipped' },
    ],
  } as Run;
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(preparing);
  assert.equal(await cancel.releaseSlot(preparing), undefined);

  assert.equal(slotRow?.lifecycle, 'ready');
  assert.equal(slotRow?.current_run_id, null);
  assert.equal(slotRow?.held_reason ?? null, null);
});

test('a pre-dispatch cancel stops and joins the run’s in-flight prepare before releasing', async (t) => {
  const { activePrepareAborts } = await import('../methods/slot/shared.js');
  const events: string[] = [];
  let settle!: () => void;
  activePrepareAborts.set(SLOT_ID, {
    runId: RUN_ID,
    abort: () => {
      events.push('abort');
      // The prepare unwinds after its abort, a moment later.
      globalThis.setImmediate(() => {
        events.push('prepare settled');
        settle();
      });
    },
    settled: new Promise<void>((resolve) => (settle = resolve)),
  });
  t.after(() => activePrepareAborts.delete(SLOT_ID));
  const preparing = {
    ...run,
    steps: [
      { name: 'prepare', status: 'skipped', startedAt: '2026-11-23T16:21:09.377Z' },
      { name: 'dispatch', status: 'skipped' },
    ],
  } as Run;
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(preparing);
  events.push('capabilities released');
  await cancel.releaseSlot(preparing);

  assert.deepEqual(events, ['abort', 'prepare settled', 'capabilities released']);
  assert.equal(slotRow?.lifecycle, 'ready');
});

test('a pre-dispatch cancel never stops another run’s prepare on its slot', async (t) => {
  const { activePrepareAborts } = await import('../methods/slot/shared.js');
  let aborted = false;
  activePrepareAborts.set(SLOT_ID, {
    runId: 'other-run',
    abort: () => (aborted = true),
    settled: new Promise<void>(() => {}),
  });
  t.after(() => activePrepareAborts.delete(SLOT_ID));
  const preparing = {
    ...run,
    steps: [
      { name: 'prepare', status: 'skipped', startedAt: '2026-11-23T16:21:09.377Z' },
      { name: 'dispatch', status: 'skipped' },
    ],
  } as Run;

  await defaultCancelCollaborators().releaseCapabilities(preparing);

  assert.equal(aborted, false, "the other run's prepare keeps running");
});

test('a pre-dispatch cancel joins the prepare of a slot reserved for the run’s warm handoff', async (t) => {
  const { activePrepareAborts } = await import('../methods/slot/shared.js');
  let aborted = false;
  activePrepareAborts.set(SLOT_ID, {
    runId: RUN_ID,
    abort: () => (aborted = true),
    settled: Promise.resolve(),
  });
  t.after(() => activePrepareAborts.delete(SLOT_ID));
  slotRow = { ...slotRow, current_run_id: 'other-run', handoff_run_id: RUN_ID };
  const preparing = {
    ...run,
    steps: [
      { name: 'prepare', status: 'skipped', startedAt: '2026-11-23T16:21:09.377Z' },
      { name: 'dispatch', status: 'skipped' },
    ],
  } as Run;

  await defaultCancelCollaborators().releaseCapabilities(preparing);

  assert.equal(aborted, true, 'the reserved run’s prepare is stopped before release');
});

test('a pre-dispatch cancel whose prepare will not stop keeps the slot and names why', async (t) => {
  const { activePrepareAborts } = await import('../methods/slot/shared.js');
  activePrepareAborts.set(SLOT_ID, {
    runId: RUN_ID,
    abort: () => {},
    settled: new Promise<void>(() => {}),
  });
  t.after(() => activePrepareAborts.delete(SLOT_ID));
  const preparing = {
    ...run,
    steps: [
      { name: 'prepare', status: 'skipped', startedAt: '2026-11-23T16:21:09.377Z' },
      { name: 'dispatch', status: 'skipped' },
    ],
  } as Run;
  const cancel = defaultCancelCollaborators({ prepareStopTimeoutMs: 20 });

  await cancel.releaseCapabilities(preparing);
  await cancel.releaseSlot(preparing);

  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.current_run_id, RUN_ID);
  assert.match(String(runUpdates.at(-1)?.slotTeardownSkipped), /In-flight prepare did not stop/);
});

test('a replayed run whose earlier dispatch started a worker keeps the replay hold', async () => {
  // Replay resets the dispatch step; the worker context the earlier dispatch started stays.
  const replayed = {
    ...run,
    agentContexts: [
      {
        id: 'fix-bug',
        role: 'fix-bug',
        label: 'fix-bug',
        status: 'failed',
        slotId: SLOT_ID,
        runId: RUN_ID,
        startedAt: '2026-11-23T16:00:00.000Z',
      },
    ],
    steps: [
      { name: 'prepare', status: 'skipped' },
      { name: 'dispatch', status: 'skipped' },
    ],
  } as Run;
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(replayed);
  await cancel.releaseSlot(replayed);

  assertKeptForReplay();
});

// macwork-mmt-3 on Arthur's cancels: the run's own finished worker had no exact pane identity.
test('cancel stops its own worker without a pane identity the way slot.release does', async () => {
  workerBlocker = `Worker dev has no exact pane identity; cleanup deferred. Verify its window, then use farmslot slot release --keep-work ${SLOT_ID}`;
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(run);
  assert.equal(await cancel.releaseSlot(run), undefined);

  assert.deepEqual(slotAgentKills, [SLOT_ID]);
  assertKeptForReplay();
  assert.equal(runUpdates.at(-1)?.slotTeardownSkipped, undefined);
});

test('a worker the slot agent kill cannot stop is named, and the slot is kept for replay', async () => {
  workerBlocker = 'Worker dev has no exact pane identity; cleanup deferred';
  slotAgentKillError = new Error('Agent windows in mmt-1 did not close');
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(run);
  assert.equal(await cancel.releaseSlot(run), undefined);

  assertKeptForReplay();
  assert.equal(runUpdates.at(-1)?.slotTeardownSkipped, 'Agent windows in mmt-1 did not close');
});

test('a run-owned process that survives cancel is named, and the slot is kept for replay', async () => {
  slotProcesses = leftBrowserSession();
  slotProcesses.find((proc) => proc.pid === 20419)!.survives = true;
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(run);
  assert.equal(await cancel.releaseSlot(run), undefined);

  assertKeptForReplay();
  assert.match(
    runUpdates.at(-1)?.slotTeardownSkipped ?? '',
    /^Browser session process 20419 .* did not stop$/,
  );
});

test('another active run on the slot still keeps it on cancel', async () => {
  otherRuns = [{ ...run, id: 'run-active', status: 'monitoring' } as Run];
  workerBlocker = 'Worker dev has no exact pane identity; cleanup deferred';
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(run);
  assert.deepEqual(await cancel.releaseSlot(run), {
    skipped: 'Another active run run-active uses this slot',
  });

  assert.deepEqual(slotAgentKills, [], 'the other run keeps its workers');
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(
    runUpdates.at(-1)?.slotTeardownSkipped,
    'Another active run run-active uses this slot',
  );
});

test('a warm child already active on the slot gets a hold it can claim', async () => {
  // 12afdc85 chained c616be16, which was writing its task when the parent's cleanup ran.
  slotRow = { ...slotRow, slot: SLOT_ID };
  const child: Run = {
    ...run,
    id: 'warm-child',
    status: 'writing-task',
    parentRunId: RUN_ID,
    engineState: { generation: 0, flags: { warmSessionReuse: true } },
  };
  otherRuns = [child];
  const cancel = defaultCancelCollaborators();

  await cancel.releaseCapabilities(run);
  await cancel.releaseSlot(run);

  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.held_reason, activeRunOnSlotReason(child.id));
  assert.equal(parentHoldForWarmChild(slotRow, child), true);
});

test('cancel retains replay until a pinned new request needs the slot, preserving checkout and evidence', async () => {
  const cancel = defaultCancelCollaborators();
  await cancel.releaseCapabilities(run);
  await cancel.releaseSlot(run);
  assertKeptForReplay();
  otherRuns = [
    {
      ...run,
      id: 'requester',
      status: 'slot-finding',
      steps: [{ name: 'find-slot', status: 'running' }],
    },
  ];
  assert.equal(await reclaimCancelledSlot(SLOT_ID, 'requester'), true);
  assert.equal(slotRow?.lifecycle, 'ready');
  assert.equal(slotRow?.current_run_id, null);
  assert.equal(run.status, 'cancelled');
  assert.equal(run.slotReclaimed?.byRunId, 'requester');
  assert.match(cancelledSlotReplayRefusal(run) ?? '', /slot .* was reclaimed by run requester/);
  assert.deepEqual(
    commands.filter((cmd) => /git (reset|clean|checkout)/.test(cmd)),
    [],
  );
});

test('deferred cleanup preserves the reclaim identity after a surviving worker exits', async () => {
  workerBlocker = 'worker still alive';
  slotAgentKillError = new Error('worker did not stop');
  await assert.rejects(reclaimCancelledSlot(SLOT_ID, 'requester'), /cleanup refused/);
  assert.notEqual(slotRow?.lifecycle, 'ready');
  assert.equal(run.slotReclaimed?.byRunId, 'requester');
  workerBlocker = null;
  slotAgentKillError = null;
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.equal(slotRow?.lifecycle, 'ready');
  // A successor can use and release the checkout; the old replay remains refused.
  slotRow = { ...slotRow, current_run_id: 'successor', slot_epoch: 2 };
  slotRow = { ...slotRow, current_run_id: null, slot_epoch: 3 };
  assert.match(cancelledSlotReplayRefusal(run) ?? '', /reclaimed by run requester/);
});

for (const state of ['successor', 'handoff'] as const) {
  test(`cancelled reclamation never touches a ${state}`, async () => {
    if (state === 'successor') slotRow!.current_run_id = 'successor';
    else slotRow!.handoff_run_id = 'successor';
    assert.equal(await reclaimCancelledSlot(SLOT_ID, 'requester'), false);
    assert.deepEqual(commands, []);
    assert.deepEqual(slotWrites, []);
    assert.equal(run.slotReclaimed, undefined);
  });
}

function asFinishedBlindTrial() {
  const headSha = 'c'.repeat(40);
  run.engineState = {
    evalExperiment: {
      experimentId: 'experiment',
      experimentKey: 'key',
      experimentManifestPath: '/gateway/experiment.json',
      packagePath: '/gateway/candidate.json',
      candidateStrategyFingerprint: 'fingerprint',
      trialId: RUN_ID,
      blind: {
        version: 1,
        baseSha: 'b'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: ['d'.repeat(40)],
        referencePatchId: 'reference',
        forbiddenInputs: [],
        isolation: {
          slotId: SLOT_ID,
          slotEpoch: 1,
          capsulePath: '/slots/.farmslot-blind-evals/capsule',
          verifiedAt: '2026-10-31T00:00:00.000Z',
        },
        firstOutput: {
          headSha,
          capturedAt: '2026-10-31T00:10:00.000Z',
          diffPath: '/gateway/first-output.diff',
          diffSha256: 'e'.repeat(64),
          patchId: 'candidate',
          diff: {
            source: 'artifact',
            available: true,
            kind: 'contribution',
            baseSha: 'b'.repeat(40),
            headSha,
            files: 1,
            additions: 1,
            deletions: 0,
          },
        },
      },
    },
  };
}

test('a blind trial keeps its checkout owner through COMPLETE until terminal cleanup', async () => {
  run.status = 'completing';
  asFinishedBlindTrial();
  idleReturnResult = { kind: 'unavailable', reason: 'Slot is working' };

  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.equal(slotRow?.current_run_id, RUN_ID);
  assert.deepEqual(blindRestores, [], 'COMPLETE must not restore its still-active trial');
  assert.equal(idleReturnCalls, 0);

  run.status = 'done';
  idleReturnResult = { kind: 'ready' };
  assert.deepEqual(await releaseCompletedRunSlot(run), { released: true });
  assert.deepEqual(blindRestores, [RUN_ID]);
  assert.deepEqual(idleReturnRetained, [true]);
});

for (const status of ['done', 'failed'] as const) {
  test(`a ${status} blind trial gets its Git back while it owns the slot, then returns it idle`, async () => {
    run.status = status;
    asFinishedBlindTrial();
    idleReturnResult = { kind: 'ready' };
    assert.deepEqual(await releaseCompletedRunSlot(run), { released: true });
    assert.deepEqual(blindRestores, [RUN_ID]);
    assert.deepEqual(idleReturnRetained, [true], 'its retained candidate needs no confirmation');
  });
}

test('an idle return that fails holds the slot, and a succeeding retry clears the first attempt note', async () => {
  run.status = 'done';
  idleReturnResult = { kind: 'unavailable', reason: 'Slot is working' };
  const first = await releaseCompletedRunSlot(run);
  assert.equal(first.released, false);
  assert.equal(idleReturnCalls, 1);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.phase, 'occupied');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.ok(slotWrites.every((write) => write.lifecycle !== 'ready'));
  assert.equal(run.slotTeardownSkipped, 'Checkout retained: Slot is working');

  idleReturnResult = { kind: 'ready' };
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.equal(idleReturnCalls, 2);
  assert.equal(slotRow?.lifecycle, 'ready');
  const notes = runUpdates.filter((patch) => 'slotTeardownSkipped' in patch);
  assert.equal(notes[0]?.slotTeardownSkipped, 'Checkout retained: Slot is working');
  assert.equal(notes.at(-1)?.slotTeardownSkipped, undefined);
  assert.equal(run.slotTeardownSkipped, undefined);
});

test('a blind trial whose Git cannot be restored keeps the slot held for retry', async () => {
  run.status = 'done';
  asFinishedBlindTrial();
  blindRestoreResult = 'Blind trial Git was not restored: Cannot read the blind trial Git marker';
  idleReturnResult = { kind: 'ready' };
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, false);
  assert.match(result.skipped ?? '', /Cannot read the blind trial Git marker/);
  assert.equal(idleReturnCalls, 0);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.match(String(slotRow?.held_reason), /Cannot read the blind trial Git marker/);
  assert.equal(slotRow?.cleanup_run_id, RUN_ID, 'occupied-slot recovery can retry it');
});

test('a selection that takes the slot during restoration keeps its new owner', async () => {
  run.status = 'done';
  asFinishedBlindTrial();
  onBlindRestore = () => {
    slotRow = { ...slotRow, current_run_id: 'successor', slot_epoch: 2 };
  };
  blindRestoreResult = 'Blind trial Git was not restored: slot ownership changed';
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.equal(slotRow?.current_run_id, 'successor');
  assert.equal(slotRow?.slot_epoch, 2);
});

test('a cancelled blind trial gets its Git back before the slot is released, never kept for replay', async () => {
  asFinishedBlindTrial();
  const cancel = defaultCancelCollaborators();
  await cancel.releaseCapabilities(run);
  await cancel.releaseSlot(run);
  // The restore mock asserts the run still owned the slot when it ran.
  assert.deepEqual(blindRestores, [RUN_ID]);
  assert.deepEqual(idleReturnRetained, [true]);
  assert.equal(slotRow?.current_run_id, null);
  assert.equal(slotRow?.lifecycle, 'ready');
  assert.equal(await reclaimCancelledSlot(SLOT_ID, 'requester'), false, 'nothing left to reclaim');
});

test('a cancelled blind trial whose Git restore fails keeps the slot held for retry', async () => {
  asFinishedBlindTrial();
  blindRestoreResult = 'Blind trial Git was not restored: node unreachable';
  const cancel = defaultCancelCollaborators();
  await cancel.releaseCapabilities(run);
  assert.deepEqual(await cancel.releaseSlot(run), { skipped: blindRestoreResult });
  assert.deepEqual(blindRestores, [RUN_ID]);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID, 'occupied-slot recovery retries the restore');
});

test('the retry of a cancelled blind trial gives the slot up before returning its checkout', async () => {
  asFinishedBlindTrial();
  configuredResources = slotRuntimeResources();
  shutdownHookNotSent = true;
  const cancel = defaultCancelCollaborators();
  await cancel.releaseCapabilities(run);
  await cancel.releaseSlot(run);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);

  shutdownHookNotSent = false;
  // As workspaceProtectedReason: a checkout its cancelled run still owns is never recovered.
  onIdleReturn = () => {
    idleReturnResult =
      slotRow?.current_run_id === RUN_ID
        ? { kind: 'unavailable', reason: 'Use the owner-bound cancelled-run release action' }
        : idleReturnCalls === 1
          ? { kind: 'unavailable', reason: 'fetch failed' }
          : { kind: 'ready' };
  };
  // A failed return takes the hold back, so the dirty checkout is not left on a ready slot.
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.match(String(slotRow?.held_reason), /checkout return failed: fetch failed/);

  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.equal(idleReturnCalls, 2);
  assert.equal(slotRow?.lifecycle, 'ready');
  assert.equal(slotRow?.current_run_id, null);
  assert.equal(slotRow?.cleanup_run_id ?? null, null);
});

test('the engine cleans up a successful CI end that deferred no slot release', async () => {
  const { makeRun } = await import('../run-engine/test-fixtures.js');
  Object.assign(
    run,
    makeRun({
      id: RUN_ID,
      slotId: SLOT_ID,
      flowType: 'dev',
      mode: 'interactive',
      status: 'ci-watching',
      steps: FLOW_STEPS.dev.map((name) => ({ name, status: 'done' })),
    }),
  );
  configuredResources = slotRuntimeResources();
  const { initRunEngine, startRun } = await import('../run-engine/orchestrator.js');
  const published: string[] = [];
  initRunEngine(() => {
    published.push(run.status);
  });
  await startRun(RUN_ID);
  assert.equal(run.status, 'done');
  assert.equal(published[0], 'done');
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
  assert.equal(slotRow?.lifecycle, 'ready');
});

test('the engine failure path stops the runtime before dropping its slot ownership', async () => {
  const { makeRun } = await import('../run-engine/test-fixtures.js');
  Object.assign(run, makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'failed' }));
  configuredResources = slotRuntimeResources();
  const { cleanupSlotAfterRunFailure } = await import('../run-engine/failed-run-slot-cleanup.js');
  await cleanupSlotAfterRunFailure(SLOT_ID, RUN_ID, 'review failure');
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
  assert.equal(slotRow?.lifecycle, 'ready');
});

test('done cleanup attempts safe checkout return after resource shutdown', async () => {
  run.status = 'done';
  configuredResources = slotRuntimeResources();
  idleReturnResult = { kind: 'ready' };
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, true);
  assert.equal(idleReturnCalls, 1);
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
});

test('failed cleanup retains its checkout until archive rather than resetting it', async () => {
  run.status = 'failed';
  recipeBucketsPresent = true;
  await releaseCompletedRunSlot(run);
  assert.equal(idleReturnCalls, 0);
  assert.equal(recipeCollections, 0);
  assert.equal(recipeBucketsPresent, true);
});

test('a confirmed pre-worker failure returns its parked checkout before publishing ready', async () => {
  run.status = 'failed';
  run.steps = [
    { name: 'dispatch', status: 'failed', outputs: { failedPhase: 'before-worker-launch' } },
  ];
  configuredResources = slotRuntimeResources();
  idleReturnResult = { kind: 'ready' };
  onIdleReturn = () => {
    assert.equal(slotRow?.current_run_id, RUN_ID);
    assert.notEqual(slotRow?.lifecycle, 'ready');
    assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
  };
  assert.equal((await releaseCompletedRunSlot(run)).released, true);
  assert.equal(idleReturnCalls, 1);
  assert.equal(run.status, 'failed');
});

test('a dispatch failure after a launch attempt retains the checkout for replay', async () => {
  run.status = 'failed';
  recipeBucketsPresent = true;
  run.steps = [{ name: 'dispatch', status: 'failed', outputs: { failedPhase: 'worker-launch' } }];
  await releaseCompletedRunSlot(run);
  assert.equal(idleReturnCalls, 0);
  assert.equal(recipeCollections, 0);
  assert.equal(recipeBucketsPresent, true);
});

test('a pre-worker idle-return failure stays held instead of publishing a ready task branch', async () => {
  run.status = 'failed';
  run.steps = [
    { name: 'dispatch', status: 'failed', outputs: { failedPhase: 'before-worker-launch' } },
  ];
  idleReturnResult = { kind: 'unavailable', reason: 'default branch unavailable' };
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.equal(idleReturnCalls, 1);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.ok(slotWrites.every((write) => write.lifecycle !== 'ready'));
  slotWrites = [];
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.ok(slotWrites.every((write) => write.lifecycle !== 'ready'));
  idleReturnResult = { kind: 'ready' };
  onIdleReturn = () => {
    assert.equal(slotRow?.current_run_id, RUN_ID);
    assert.equal(slotRow?.cleanup_run_id, null);
    assert.notEqual(slotRow?.lifecycle, 'ready');
    const lifecycle = slotRow?.lifecycle;
    const phase = slotRow?.phase;
    assert.ok(lifecycle === 'busy' || lifecycle === 'held');
    assert.equal(phase, null, 'the production recovery mutation guard refuses occupied');
    const eligibility = slotRecoveryEligibility({
      slot: SLOT_ID,
      machine: 'fixture',
      project: 'fixture',
      platform: 'cli',
      branch: 'fix/retained',
      agent: 'idle',
      enabled: true,
      dispatchable: false,
      lifecycle,
      phase: null,
      warm: false,
      heldReason: typeof slotRow?.held_reason === 'string' ? slotRow.held_reason : undefined,
      cleanupRunId: null,
      handoffRunId: null,
      currentRunId: RUN_ID,
      health: { ssh: 'OK', device: '-', devserver: 'OFF', cdp: 'OFF', fixtures: 'OK' },
      taskId: null,
      taskFile: null,
      dispatchedAt: null,
      completedAt: null,
      runner: null,
      model: null,
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
      workspace: {
        epoch: 1,
        currentRunId: RUN_ID,
        cleanupRunId: null,
        handoffRunId: null,
        branch: 'fix/retained',
        headSha: '1'.repeat(40),
        dirtyFingerprint: 'fixture',
        recoveryId: null,
        observedAt: new Date().toISOString(),
        defaultBranch: 'main',
        localDefaultSha: '1'.repeat(40),
        defaultFetchedAt: null,
        remoteDefaultSha: '1'.repeat(40),
        remoteObservedAt: null,
        behind: 0,
        remoteAdvanced: false,
        publication: 'baseline',
        dirtyCount: 0,
        unpublishedCount: 0,
        terminalOwner: true,
      },
    });
    assert.equal(eligibility.allowed, true, eligibility.detail);
  };
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
});

test('pre-worker cleanup cannot return a foreign owner to idle', async () => {
  run.status = 'failed';
  run.steps = [
    { name: 'dispatch', status: 'failed', outputs: { failedPhase: 'before-worker-launch' } },
  ];
  slotRow = { current_run_id: 'foreign-run', slot_epoch: 2, lifecycle: 'busy' };
  const before = structuredClone(slotRow);
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.equal(idleReturnCalls, 0);
  assert.deepEqual(slotRow, before);
});

for (const reason of ['dirty files', 'unpushed commits'])
  test(`done cleanup holds ${reason} without marking ready or collecting recipes`, async () => {
    run.status = 'done';
    recipeBucketsPresent = true;
    idleReturnResult = { kind: 'local-work', reason };
    const result = await releaseCompletedRunSlot(run);
    assert.equal(result.released, false);
    assert.equal(slotRow?.lifecycle, 'held');
    assert.equal(slotRow?.phase, 'occupied');
    assert.equal(slotRow?.cleanup_run_id, RUN_ID);
    assert.equal(slotRow?.current_run_id, null);
    assert.ok(slotWrites.every((write) => write.lifecycle !== 'ready'));
    assert.equal(idleReturnCalls, 1);
    assert.equal(recipeCollections, 0);
    assert.equal(recipeBucketsPresent, true);
  });
test('done cleanup preserves an unfinished recovery hold', async () => {
  run.status = 'done';
  idleReturnResult = { kind: 'unavailable', reason: 'fixture verify failed' };
  onIdleReturn = () => {
    slotRow = { ...slotRow, lifecycle: 'held', workspace_recovery: { id: 'recovery' } };
  };
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, false);
  assert.equal(slotRow?.current_run_id, RUN_ID);
  assert.equal(idleReturnCalls, 1);
});
test('done cleanup fails closed to held instead of ready when idle return is unavailable', async () => {
  run.status = 'done';
  idleReturnResult = { kind: 'unavailable', reason: 'Node is offline' };
  const result = await releaseCompletedRunSlot(run);
  assert.equal(result.released, false);
  assert.match(result.skipped ?? '', /Finished run checkout return failed: Node is offline/);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.phase, 'occupied');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.equal(slotRow?.current_run_id, null);
  assert.ok(slotWrites.every((write) => write.lifecycle !== 'ready'));
  assert.equal(idleReturnCalls, 1);
});

test('a normal-slot first output releases through ordinary cleanup without capsule restore', async () => {
  run.status = 'completing';
  asFinishedBlindTrial();
  run.engineState!.evalExperiment!.blind!.executionPolicy = 'normal-slot';
  delete run.engineState!.evalExperiment!.blind!.isolation;
  idleReturnResult = { kind: 'ready' };
  assert.deepEqual(await releaseCompletedRunSlot(run), { released: true });
  assert.deepEqual(blindRestores, []);
  assert.deepEqual(idleReturnRetained, [true]);
});

test('interrupted-release inspection never exits an unrecorded worker', async () => {
  slotRow = { ...slotRow, phase: 'releasing' };
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%3${TMUX_FIELD_SEPARATOR}111${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049\n`;
  runnerProbe = { state: 'present', pid: '222' };
  assert.match(
    (await slotTeardownBlocker(run, { inspectReleaseFence: true })) ?? '',
    /not quiescent/,
  );
  assert.equal(
    commands.some((cmd) => cmd.includes('send-keys') || cmd.includes('kill')),
    false,
  );
  assert.equal(providerCleanups, 0);
});

test('interrupted-release inspection leaves managed daemons and browser sessions untouched', async () => {
  slotRow = { ...slotRow, phase: 'releasing' };
  slotProcesses = leftDiagnosticBrowser();
  assert.match(
    (await slotTeardownBlocker(run, { inspectReleaseFence: true })) ?? '',
    /still uses the slot/,
  );
  assert.deepEqual(alivePids(), [60370, 60371]);
  assert.equal(
    commands.some(
      (cmd) =>
        cmd.startsWith(': farmslot-owned-process-reap') ||
        cmd.startsWith(': farmslot-runner-daemon-census'),
    ),
    false,
  );
  assert.equal(providerCleanups, 0);
});

test('a cancelled capsule before first output is ready only after its recipes are collected', async () => {
  asFinishedBlindTrial();
  delete run.engineState!.evalExperiment!.blind!.firstOutput;
  expectRecipeCollectionBeforeReady = true;
  recipeBucketsPresent = true;
  const cancel = defaultCancelCollaborators();
  await cancel.releaseCapabilities(run);
  await cancel.releaseSlot(run);
  assert.equal(recipeCollections, 1);
  assert.equal(recipeBucketsPresent, false);
  assert.equal(slotRow?.lifecycle, 'ready');
  assert.deepEqual(blindRestores, [RUN_ID]);
  assert.equal(idleReturnCalls, 0, 'collection does not depend on an optional idle recovery');
});

test('failed recipe retention keeps a cancelled capsule fenced away from its successor', async () => {
  asFinishedBlindTrial();
  delete run.engineState!.evalExperiment!.blind!.firstOutput;
  expectRecipeCollectionBeforeReady = true;
  recipeBucketsPresent = true;
  recipeArchiveError = new Error('recipe archive unavailable');
  const cancel = defaultCancelCollaborators();
  await cancel.releaseCapabilities(run);
  await assert.rejects(cancel.releaseSlot(run), /recipe archive unavailable/);
  assert.equal(recipeCollections, 1);
  assert.equal(recipeBucketsPresent, true);
  assert.equal(slotRow?.lifecycle, 'held');
});

function idleShellChild() {
  run.status = 'failed';
  run.agentContexts = [
    {
      id: 'dev',
      role: 'dev',
      label: 'Dev',
      status: 'failed',
      runId: RUN_ID,
      slotId: SLOT_ID,
      runner: 'pi',
      target: { session: 'mmt-1', window: 'dev', pane: '1', paneId: '%254', target: 'mmt-1:dev' },
    },
  ];
  tmuxInventory = `mmt-1${TMUX_FIELD_SEPARATOR}%254${TMUX_FIELD_SEPARATOR}6774${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}/slot${TMUX_FIELD_SEPARATOR}$2${TMUX_FIELD_SEPARATOR}1791363049${TMUX_FIELD_SEPARATOR}dev\n`;
  rawProcessCensus = `6774 1 6774 ${STARTED} /bin/bash\n6864 6774 6864 ${STARTED} /opt/homebrew/bin/zsh\n`;
  cwdProcessCensus = 'p6774\nn/slot\np6864\nn/slot\n';
  shellChildFiles =
    'p6774\nfcwd\ntDIR\nn/slot\nf0\ntCHR\nn/dev/ttys004\np6864\nfcwd\ntDIR\nn/slot\nf0\ntCHR\nn/dev/ttys004\n';
  shellChildIdentity = `6864 6774 6864 ${STARTED} /opt/homebrew/bin/zsh -l\n`;
}

test('a worker-free recorded bash pane with an idle interactive zsh child does not strand cleanup', async () => {
  idleShellChild();
  assert.equal(await slotTeardownBlocker(run), null);
  assert.ok(runnerProbePids.includes('6774'));
});

for (const problem of [
  'runner child',
  'unknown child',
  'noninteractive shell',
  'outside cwd',
  'missing cwd',
  'non-tty stdin',
  'changed identity',
  'changed parent',
  'unreadable probe',
] as const) {
  test(`an idle-shell allowance still refuses ${problem}`, async () => {
    idleShellChild();
    if (problem === 'runner child') runnerProbe = { state: 'present', pid: '6864' };
    if (problem === 'unknown child')
      rawProcessCensus += `7000 6864 6864 ${STARTED} /usr/bin/python3\n`;
    if (problem === 'noninteractive shell')
      shellChildIdentity = `6864 6774 6864 ${STARTED} /bin/zsh -c work\n`;
    if (problem === 'outside cwd')
      shellChildFiles = shellChildFiles.replaceAll('n/slot', 'n/another-checkout');
    if (problem === 'missing cwd') shellChildFiles = 'p6864\nf0\ntCHR\nn/dev/ttys004\n';
    if (problem === 'non-tty stdin') shellChildFiles = shellChildFiles.replaceAll('tCHR', 'tFIFO');
    if (problem === 'changed identity')
      shellChildIdentity = shellChildIdentity.replace('08:48:13', '08:48:14');
    if (problem === 'changed parent')
      shellChildIdentity = shellChildIdentity.replace('6864 6774', '6864 1');
    if (problem === 'unreadable probe') shellChildProbeExit = 1;
    assert.ok(await slotTeardownBlocker(run));
  });
}

test('a run whose node command will not end keeps its slot, then releases it once it closed out', async () => {
  run.status = 'cancelled';
  let left = [{ commandId: 'cmd-1', operation: 'process.exec', state: 'running' as const }];
  const node = connectSettlingNode('teardown-node', () => left);
  try {
    const held = await releaseCompletedRunSlot(run);
    assert.equal(held.released, false);
    assert.match(held.skipped ?? '', /have not closed out: process\.exec cmd-1/);
    assert.equal(slotRow?.lifecycle, 'held');
    assert.equal(slotRow?.cleanup_run_id, RUN_ID, 'the run still owes the cleanup');
    assert.equal(node.asked[0]?.runId, RUN_ID, 'only its own commands are cancelled');
    left = [];
    assert.equal((await releaseCompletedRunSlot(run)).released, true);
    assert.equal(slotRow?.lifecycle, 'ready');
  } finally {
    node.disconnect();
  }
});

test(
  'a command the run left running in its checkout is ended before the checkout is inspected',
  { timeout: 5_000 },
  async (t) => {
    run.status = 'done';
    const root = await mkdtemp(path.join(tmpdir(), 'teardown-node-'));
    const node = await connectNodeAgent('teardown-node', root);
    t.after(async () => {
      await node.disconnect();
      await rm(root, { recursive: true, force: true });
    });
    // A real command of the real node agent; the census reads it for as long as it lives.
    const { pid, ended } = await node.hang(SLOT_ID, RUN_ID);
    let alive = true;
    void ended.then(() => (alive = false));
    slotProcesses = [
      {
        pid,
        ppid: 700,
        pgid: 700,
        args: 'node build.js',
        cwd: '/slot',
        get alive() {
          return alive;
        },
      },
    ];
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    let result: unknown;
    const released = releaseCompletedRunSlot(run).then(
      (value) => (result = value),
      (error: unknown) => (result = error),
    );
    // Only the clock is mocked: every wait here is for real work, so it is bounded in real time.
    const until = async (done: () => boolean, what: string, runClock = false) => {
      const started = performance.now();
      let ticked = 0;
      while (!done()) {
        const elapsed = Math.floor(performance.now() - started);
        assert.ok(elapsed < 3_000, `${what}; the release gave ${inspect(result)}`);
        // At real speed: a fixed step per turn outruns the release's real work on a busy machine
        // and reaches its five-minute deadline within a second.
        if (runClock && elapsed > ticked) {
          t.mock.timers.tick(elapsed - ticked);
          ticked = elapsed;
        }
        await setImmediate();
      }
    };
    await until(() => node.methods.includes('node.link.resource.settle'), 'the node is asked');
    t.mock.timers.tick(9_000);
    for (let turn = 0; turn < 20; turn++) await setImmediate();
    assert.equal(alive, true, 'it may end by itself for ten seconds');
    t.mock.timers.tick(1_000);
    await until(() => !alive, 'the command is cancelled');
    await until(() => result !== undefined, 'the release settles', true);
    await released;
    assert.deepEqual(result, { released: true });
    assert.equal(alive, false);
    assert.equal(slotRow?.lifecycle, 'ready');
  },
);

test('a slot another run is taking over keeps its node commands', async () => {
  run.status = 'done';
  slotRow = { ...slotRow, handoff_run_id: 'successor-run' };
  const node = connectSettlingNode('teardown-node', () => []);
  try {
    assert.equal((await releaseCompletedRunSlot(run)).released, false);
    assert.deepEqual(node.asked, []);
  } finally {
    node.disconnect();
  }
});

test('retrying a PID-held slot skips redundant shutdownSlotResource calls and emits one health alert at N=3', async (t) => {
  run.status = 'done';
  configuredResources = slotRuntimeResources();
  slotProcesses = [
    {
      pid: 13064,
      ppid: 1,
      pgid: 13064,
      args: 'pymobiledevice3 syslog live',
      cwd: '/slot',
      alive: true,
    },
  ];
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  // Initial release tears down slot resources once and puts the slot in held/occupied for PID 13064.
  assert.equal((await releaseCompletedRunSlot(run)).released, false);
  assert.deepEqual(stoppedResources, ['ios-sim', 'browser', 'dev-server']);
  assert.equal(slotRow?.lifecycle, 'held');
  assert.equal(slotRow?.phase, 'occupied');
  assert.equal(slotRow?.cleanup_run_id, RUN_ID);
  assert.match(String(slotRow?.held_reason), /Process 13064 still uses the slot repository/);

  // Retries 2, 3, and 4 while PID 13064 still holds /slot perform ZERO resource shutdowns.
  stoppedResources = [];
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false); // consecutive block #2
  assert.equal(warnings.filter((line) => line.includes('[slot.health-alert]')).length, 0);
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false); // consecutive block #3 -> emits alert
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), false); // consecutive block #4 -> no duplicate
  assert.deepEqual(
    stoppedResources,
    [],
    '0 redundant shutdownSlotResource calls while same PID holds repo',
  );

  const alerts = warnings
    .filter((line) => line.startsWith('[slot.health-alert] '))
    .map(
      (line) => JSON.parse(line.slice('[slot.health-alert] '.length)) as Record<string, unknown>,
    );
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.event, 'slot.occupied-pid-blocked');
  assert.equal(alerts[0]?.slotId, SLOT_ID);
  assert.equal(alerts[0]?.runId, RUN_ID);
  assert.equal(alerts[0]?.pid, '13064');
  assert.equal(alerts[0]?.consecutiveBlocks, 3);

  // Once PID 13064 exits, the next retry proceeds through teardown and releases the slot.
  slotProcesses = [];
  assert.equal(await retryOccupiedRunSlot(SLOT_ID), true);
  assert.equal(slotRow?.lifecycle, 'ready');
});
