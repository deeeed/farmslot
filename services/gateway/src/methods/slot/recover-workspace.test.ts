import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import {
  type AgentContext,
  type SlotRefreshParams,
  slotWorkspaceIdentity,
} from '@farmslot/protocol';

import type { RawProjectJson, SlotVars } from '../../core/index.js';

import type { WorkspaceProbe } from './workspace-probe.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'f396-recovery-'));
for (const dir of [
  'pool',
  'projects/example',
  'repo',
  'home',
  'runs',
  'services/gateway',
  'scripts',
])
  await mkdir(path.join(root, dir), { recursive: true });
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
after(() => rm(root, { recursive: true, force: true }));
await writeFile(path.join(root, 'CLAUDE.md'), '# Example fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(
  path.join(root, 'projects/example/project.json'),
  '{"name":"example","default_branch":"main"}',
);
await writeFile(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'example',
    host: 'localhost',
    ssh_user: os.userInfo().username,
    platform: 'cli',
    project: 'example',
    slots: [{ id: 'example-slot', repo: path.join(root, 'repo'), session: 'example-slot' }],
  }),
);
await import('../../runtime/mock-pty.test-support.js');
const core = await import('../../core/index.js');
const { TMUX_FIELD_SEPARATOR } = await import('../../core/tmux-fields.js');
let head = 'a'.repeat(40),
  remote = head,
  branch = 'main',
  dirty = 0;
let fixtures = 'OK',
  probeError: string | undefined;
let fetchExitCode = 0;
let ownedSupport = false;
let ownedCleanupFailure = false;
let onFixtures = async () => {};
let onRelease = async () => {};
let releaseRefusal: string | undefined;
let beforeMark = async () => {};
let moves = 0;
let remoteReads = 0;
// What the slot's tmux pane runs: a runner process, or an idle shell.
let paneRunner: 'present' | 'absent' = 'absent';
// The session holding the slot's pane; an operator may rename it.
let paneSession = 'example-slot';
// tmux's answers: list-panes exits 1 with no server; has-session exits 1 for a missing session.
let paneListExit = 0;
let sessionExit = 1;
let sessionStderr = 'no server running on /tmp/tmux-501/default';
// The node user's process command lines that `pgrep -f` matches against.
let processLines: string[] = [];
const calls: string[] = [];
// Blind-trial leftover restores and fetches, in the order recovery ran them.
const gitOrder: string[] = [];
let restoreLeftover = async (_assertOwnership: () => Promise<void>): Promise<string | null> => null;
// A restore stopped between its Git renames: no marked restore by default.
let replayInterrupted = async (): Promise<boolean> => false;
mock.module('../../evals/blind-trial-leftover.js', {
  namedExports: {
    restoreLeftoverBlindTrialGit: (_vars: SlotVars, assertOwnership: () => Promise<void>) =>
      restoreLeftover(assertOwnership),
    replayInterruptedBlindRestore: () => replayInterrupted(),
  },
});
// Whether the prepare guard was still held at each moment the slot was published ready.
const guardedAtReady: boolean[] = [];
let afterReady = async () => {};
const { activePrepareSlots } = await import('./shared.js');
mock.module('../../core/index.js', {
  namedExports: {
    ...core,
    markSlotStatusIf: async (...args: Parameters<typeof core.markSlotStatusIf>) => {
      await beforeMark();
      return core.markSlotStatusIf(...args);
    },
    resetSlotIf: async (...args: Parameters<typeof core.resetSlotIf>) => {
      guardedAtReady.push(activePrepareSlots.has(args[0]));
      const applied = await core.resetSlotIf(...args);
      await afterReady();
      return applied;
    },
    loadProjectVars: async (name: string) => {
      const project = await core.loadProjectVars(name);
      return ownedSupport
        ? {
            ...project,
            projectJson: {
              ...project.projectJson,
              fixtures: { owned_paths: [{ path: 'CLAUDE.local.md', state: 'retired' as const }] },
            },
          }
        : project;
    },
    execOnSlot: async (_vars: SlotVars, command: string) => {
      if (command.includes('list-panes -a'))
        return paneListExit === 0
          ? {
              exitCode: 0,
              stdout: [paneSession, '%7', '4242'].join(TMUX_FIELD_SEPARATOR),
              stderr: '',
            }
          : { exitCode: paneListExit, stdout: '', stderr: '' };
      if (command.includes('has-session'))
        return { exitCode: sessionExit, stdout: '', stderr: sessionStderr };
      if (command.includes('pgrep ')) {
        const pattern = new RegExp(/-f '([^']+)'/.exec(command)![1]!);
        return {
          exitCode: processLines.some((line) => pattern.test(line)) ? 0 : 1,
          stdout: '',
          stderr: '',
        };
      }
      if (command.includes('FARMSLOT_RUNNER_PATTERN'))
        return { exitCode: 0, stdout: paneRunner === 'present' ? '0 0 4343' : '0 1 ', stderr: '' };
      if (command.includes('FARMSLOT_OWNED_PATH_CLEANUP')) {
        calls.push('owned-support');
        return ownedCleanupFailure
          ? { exitCode: 1, stdout: '', stderr: 'support cleanup refused' }
          : { exitCode: 0, stdout: JSON.stringify({ removed: ['CLAUDE.local.md'] }), stderr: '' };
      }
      if (command.includes('FARMSLOT_SUBMODULE_POINTERS'))
        return { exitCode: 0, stdout: '[]', stderr: '' };
      if (command.includes(' fetch --no-tags ')) {
        gitOrder.push('fetch');
        return { exitCode: fetchExitCode, stdout: '', stderr: '' };
      }
      if (command.includes('refs/heads/main^{commit}'))
        return { exitCode: 3, stdout: '', stderr: '' };
      if (command.includes('update-ref')) {
        calls.push('park');
        return {
          exitCode: 0,
          stdout: `__farmslot_park__ ${head} ${branch} refs/farmslot/parked/manual-example/${head}\ncommit-1\ncommit-2\ncommit-3\n`,
          stderr: '',
        };
      }
      if (command.includes('merge-base'))
        return { exitCode: branch === 'main' ? 0 : 1, stdout: '', stderr: '' };
      if (command.includes('rev-parse'))
        return {
          exitCode: 0,
          stdout: command.includes('refs/heads/main') ? remote : head,
          stderr: '',
        };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  },
});
// Recovery uses this same simulated transport for ancestry reads in the background owner.
const simulatedCore = await import('../../core/index.js');
const readCommands = await import('../../host-services/read-command.js');
mock.module('../../host-services/read-command.js', {
  namedExports: {
    ...readCommands,
    readSlotCommand: (...args: Parameters<typeof core.execOnSlot>) =>
      simulatedCore.execOnSlot(...args),
  },
});
mock.module('../../core/read-probes.js', {
  namedExports: {
    readSlotProbe: async () => {
      remoteReads++;
      return { exitCode: 0, stdout: `${remote}\trefs/heads/main\n`, stderr: '' };
    },
  },
});
mock.module('./workspace-probe.js', {
  namedExports: {
    probeWorkspace: async (
      _vars: SlotVars,
      _project: RawProjectJson,
      _branch: string,
      timeout: number,
    ): Promise<WorkspaceProbe> => {
      assert.equal(timeout, 120_000);
      if (probeError) throw new Error(probeError);
      return {
        branch,
        headSha: head,
        dirtyFingerprint: `dirty-${dirty}`,
        dirtyCount: dirty,
        localDefaultSha: remote,
        behind: 0,
        defaultFetchedAt: null,
        originKey: 'example',
        publicationRemoteKey: 'example',
        publicationRemote: 'origin',
        publicationRef: `refs/heads/${branch}`,
      };
    },
  },
});
const parking = await import('../../host-services/parked-work.js');
let savedReceipts: import('@farmslot/protocol').ParkedRunCommits[] = [];
mock.module('../../host-services/parked-work.js', {
  namedExports: {
    ...parking,
    parkGitWork: async (
      _vars: SlotVars,
      options: import('../../host-services/parked-work.js').ParkedCaptureOptions,
    ) => {
      savedReceipts = [];
      if (dirty || head !== remote) {
        calls.push('park');
        savedReceipts = [
          {
            slotId: 'example-slot',
            ref: 'refs/farmslot/parked/example-slot/proof/snapshot',
            branch,
            baseSha: remote,
            headSha: head,
            commits: ['commit-1', 'commit-2', 'commit-3'],
            parkedAt: options.at,
            purpose: 'prior-work',
            kind: dirty ? 'worktree' : 'commits',
          },
        ];
      }
      return {
        receipts: savedReceipts,
        fingerprint: 'captured',
        repoKey: 'example',
        namespace: 'refs/farmslot/parked/example-slot/',
      };
    },
    readParkedGitWork: async () => ({
      receipts: savedReceipts,
      legacy: [],
      repoKey: 'example',
      namespace: 'refs/farmslot/parked/example-slot/',
    }),
  },
});
const tracking = await import('./slot-tracking.js');
mock.module('./slot-tracking.js', {
  namedExports: {
    ...tracking,
    assertSlotNotOperatorRoot: async () => {},
    detectLinkedWorktree: async () => false,
    resetSlotRepoToIdle: async (...args: Parameters<typeof tracking.resetSlotRepoToIdle>) => {
      await args[4]?.verifyWork?.();
      assert.equal(
        (await core.readSlotRow('example-slot'))?.phase,
        'releasing',
        'every reset owns the fence',
      );
      calls.push('reset');
      head = remote;
      branch = 'main';
    },
  },
});
const scaffolding = await import('../../fleet/slot-scaffolding.js');
mock.module('../../fleet/slot-scaffolding.js', {
  namedExports: { ...scaffolding, excludeSlotScaffolding: async () => {} },
});
const realFixtures = await import('./fixtures.js');
mock.module('./fixtures.js', {
  namedExports: {
    ...realFixtures,
    slotFixtureRefresh: async () => {
      await onFixtures();
      if (moves > 0) {
        remote = 'b'.repeat(40);
        moves--;
      }
    },
  },
});
mock.module('./release.js', {
  namedExports: {
    assertReleaseRunGuards: () => {},
    slotRelease: async () => {
      calls.push('release');
      await onRelease();
      if (releaseRefusal) return { released: false, reason: releaseRefusal };
      head = remote;
      branch = 'main';
      return { released: true };
    },
  },
});
mock.module('../../run-engine/gate-held-lifecycle.js', {
  namedExports: {
    blocksGateHeldSlotRelease: () => false,
    findActiveGateHeldRunForSlot: () => undefined,
    findGateParkedRunForSlot: () => undefined,
  },
});
const fleet = await import('../fleet.js');
mock.module('../fleet.js', {
  namedExports: { ...fleet, checkFixtures: async () => fixtures },
});
const { inspectSlotWorkspace } = await import('./workspace.js');
const { recoverSlotWorkspace } = await import('./recover-workspace.js');
const { slotRefresh } = await import('./refresh.js');
const { probeSlotLiveAgent } = await import('./recovery-admission.js');
const { loadFleetStatus } = await import('../../fleet/state.js');
const store = await import('../../runs/store.js');
const recovery = {
  id: 'recovery-1',
  identity: {
    epoch: 4,
    currentRunId: null,
    cleanupRunId: null,
    handoffRunId: null,
    branch: 'main',
    headSha: head,
    dirtyFingerprint: 'dirty-0',
    recoveryId: 'recovery-1',
  },
  completed: [],
  phase: 'inspect',
};
const seed = async (fields: Record<string, unknown> = {}) =>
  writeFile(
    path.join(root, 'status.json'),
    JSON.stringify({
      slots: [
        {
          slot: 'example-slot',
          machine: 'example',
          platform: 'cli',
          project: 'example',
          ssh: 'LOCAL',
          branch: 'main',
          enabled: true,
          agent: 'idle',
          lifecycle: 'held',
          phase: 'occupied',
          slot_epoch: 4,
          current_run_id: null,
          workspace_recovery: recovery,
          held_reason: 'Recovery interrupted',
          ...fields,
        },
      ],
    }),
  );
const recover = (extra: Partial<SlotRefreshParams> = {}) =>
  recoverSlotWorkspace(
    {
      slotId: 'example-slot',
      requestId: 'example-request',
      release: true,
      recover: true,
      mode: 'safe',
      ...extra,
    },
    () => {},
    undefined,
    {},
  );
beforeEach(async () => {
  remoteReads = 0;
  paneRunner = 'absent';
  paneSession = 'example-slot';
  paneListExit = 0;
  sessionExit = 1;
  sessionStderr = 'no server running on /tmp/tmux-501/default';
  processLines = ['vim /home/example/.tmux.conf'];
  head = 'a'.repeat(40);
  remote = head;
  branch = 'main';
  dirty = 0;
  fixtures = 'OK';
  probeError = undefined;
  fetchExitCode = 0;
  ownedSupport = false;
  ownedCleanupFailure = false;
  moves = 0;
  calls.length = 0;
  gitOrder.length = 0;
  restoreLeftover = async () => null;
  replayInterrupted = async () => false;
  onFixtures = async () => {};
  onRelease = async () => {};
  releaseRefusal = undefined;
  beforeMark = async () => {};
  await seed();
});

test('recovery inspects without a fleet identity using its own timeout', async () => {
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.equal((await core.readSlotRow('example-slot'))?.lifecycle, 'ready');
});
test('recovery cleans declared support before fixture refresh and final verification', async () => {
  ownedSupport = true;
  onFixtures = async () => {
    assert.ok(calls.includes('owned-support'));
  };
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.equal(calls.filter((call) => call === 'owned-support').length, 1);
});

test('late working observation cannot suppress the final recovery remote lookup', async () => {
  let readsBeforeVerify = -1;
  onFixtures = async () => {
    const row = await core.readSlotRow('example-slot');
    assert.ok(row);
    assert.equal(row.phase, 'releasing');
    assert.equal(row.agent, 'idle');
    const refreshed = fleet.buildFleetRefreshSnapshot(
      [row],
      [
        {
          slot: 'example-slot',
          machine: 'example',
          platform: 'cli',
          project: 'example',
          ssh: 'LOCAL',
          dev: '-',
          devserver: '-',
          device: '-',
          cdp: '-',
          fixtures: 'OK',
          branch: 'main',
          agent: 'working',
          enabled: true,
          mode: 'dispatch',
          dispatchable: false,
        },
      ],
      [],
      new Date().toISOString(),
    );
    await writeFile(path.join(root, 'status.json'), JSON.stringify(refreshed));
    readsBeforeVerify = remoteReads;
  };
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.equal(remoteReads, readsBeforeVerify + 1, 'final verify must read the remote');
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.lifecycle, 'ready');
  assert.equal(row?.agent, 'idle');
  assert.equal(row?.workspace_recovery, null);
  assert.equal(branch, 'main');
});

test('a live agent process at recovery entry still refuses an ownerless slot', async () => {
  await seed({ agent: 'working' });
  paneRunner = 'present';
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.match(
    result.detail ?? '',
    /stop it, then run `farmslot slot refresh example-slot --recover`/,
    'the refusal names one next action',
  );
  assert.deepEqual(calls, []);
  assert.equal(remoteReads, 0);
  assert.equal((await core.readSlotRow('example-slot'))?.agent, 'working');
});

test("a finished run's working state with no live agent process is cleared and recovered", async () => {
  await seed({ agent: 'working' });
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.agent, 'idle');
  assert.equal(row?.lifecycle, 'ready');
});

for (const [probe, setup] of [
  ['live', () => (paneRunner = 'present')],
  ['unreadable', () => (paneListExit = 255)],
] as const)
  test(`an agent process that is ${probe} refuses a terminal owner's pending journal`, async (t) => {
    const run = store.createRun({
      project: 'example',
      flowType: 'dev',
      ticketOrPr: `EXAMPLE-LIVE-${probe}`,
      slotId: 'example-slot',
    });
    store.updateRun(run.id, { status: 'failed' });
    t.after(() => store.deleteRun(run.id));
    await seed({ current_run_id: run.id, lifecycle: 'busy', phase: 'working', agent: 'working' });
    setup();
    const result = await recover();
    assert.equal(result.refreshed, false);
    assert.match(result.detail ?? '', /farmslot slot refresh example-slot --recover/);
    assert.deepEqual(calls, []);
    assert.equal((await core.readSlotRow('example-slot'))?.agent, 'working');
  });

test('with no tmux server on a healthy node, a stale working state is cleared', async () => {
  await seed({ agent: 'working' });
  paneListExit = 1;
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.equal((await core.readSlotRow('example-slot'))?.agent, 'idle');
});

test('a tmux socket that cannot be opened keeps a working state and refuses recovery', async () => {
  await seed({ agent: 'working' });
  paneListExit = 1;
  sessionStderr = 'error connecting to /tmp/tmux-501/default (Permission denied)';
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.match(
    result.detail ?? '',
    /could not be read \(tmux has-session: error connecting to \S+ \(Permission denied\)\); restore tmux access on its node, then run `farmslot slot refresh example-slot --recover`$/,
  );
  assert.deepEqual(calls, []);
  assert.equal((await core.readSlotRow('example-slot'))?.agent, 'working');
});

for (const process of [
  'tmux new-session -d -s example-slot',
  'tmux: server',
  '/usr/bin/tmux -L farm new-session -d',
])
  test(`a missing tmux socket with \`${process}\` still running keeps a working state`, async () => {
    await seed({ agent: 'working' });
    paneListExit = 1;
    processLines = ['vim /home/example/.tmux.conf', process];
    const result = await recover();
    assert.equal(result.refreshed, false);
    assert.match(result.detail ?? '', /the tmux socket is missing but a tmux process still runs/);
    assert.deepEqual(calls, []);
    assert.equal((await core.readSlotRow('example-slot'))?.agent, 'working');
  });

test('a recorded worker pane in a renamed session is still probed', async () => {
  await seed({});
  paneSession = 'renamed-by-operator';
  paneRunner = 'present';
  assert.equal((await probeSlotLiveAgent('example-slot')).live, 'absent', 'names alone miss it');
  assert.equal((await probeSlotLiveAgent('example-slot', ['%7'])).live, 'present');
});

test('a failed pane listing with the session still present stays unknown', async () => {
  await seed({ agent: 'working' });
  paneListExit = 1;
  sessionExit = 0;
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.match(result.detail ?? '', /could not be read/);
  assert.equal((await core.readSlotRow('example-slot'))?.agent, 'working');
});

test('without a pending journal the refusal names the plain refresh', async () => {
  await seed({ agent: 'working', lifecycle: 'ready', phase: null, workspace_recovery: null });
  paneRunner = 'present';
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const result = await recover({ recover: false, expectedWorkspace });
  assert.equal(result.refreshed, false);
  assert.match(result.detail ?? '', /then run `farmslot slot refresh example-slot`$/);
  assert.deepEqual(calls, []);
});

test('unconfirmed support cleanup leaves recovery held', async () => {
  ownedSupport = true;
  ownedCleanupFailure = true;
  let refreshed = false;
  onFixtures = async () => {
    refreshed = true;
  };
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.match(result.detail ?? '', /support cleanup refused/);
  assert.equal(refreshed, false);
  assert.equal((await core.readSlotRow('example-slot'))?.lifecycle, 'held');
});

test('malformed recovery is replaced after inspection instead of trapping a held slot', async () => {
  await seed({ workspace_recovery: { id: 'broken' } });
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
});
test('malformed recovery also resumes with an explicit observed identity', async () => {
  await seed({ workspace_recovery: { id: 'broken' } });
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const result = await recoverSlotWorkspace(
    { slotId: 'example-slot', release: true, expectedWorkspace, mode: 'safe' },
    () => {},
    undefined,
    {},
  );
  assert.equal(result.refreshed, true, result.detail);
});
test('failed server inspection reports the actual probe error', async () => {
  probeError = 'Read probe did not complete (exit 124)';
  assert.equal((await recover()).detail, probeError);
  assert.deepEqual(calls, []);
});
test('a failed fetch reports its exit code and leaves recovery held', async () => {
  fetchExitCode = 130;
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const result = await recover({ expectedWorkspace });
  assert.equal(result.detail, 'Cannot fetch the default branch (exit 130)');
  assert.equal((await core.readSlotRow('example-slot'))?.lifecycle, 'held');
  assert.deepEqual(calls, []);
});
test('a strict return refuses a checkout that changed after its inspection, before any mark', async () => {
  branch = 'example-feature';
  remote = 'b'.repeat(40);
  const strict = (expectedWorkspace: SlotRefreshParams['expectedWorkspace']) =>
    recoverSlotWorkspace(
      { slotId: 'example-slot', release: true, mode: 'safe', expectedWorkspace },
      () => {},
      undefined,
      { exactWorkspace: true },
    );
  const inspected = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const before = await core.readSlotRow('example-slot');
  dirty = 1;
  const refused = await strict(inspected);
  assert.equal(refused.refreshed, false);
  assert.equal(refused.reason, 'identity-changed');
  assert.equal(refused.detail, 'Checkout changed since inspection');
  assert.deepEqual(calls, [], 'nothing parked, stopped or reset');
  assert.equal((await core.readSlotRow('example-slot'))?.lifecycle, before?.lifecycle);
  dirty = 0;
  const unchanged = await strict(
    slotWorkspaceIdentity(await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 })),
  );
  assert.equal(unchanged.refreshed, true, unchanged.detail);
});
test('inspection without identity requires an existing recovery marker', async () => {
  await seed({ workspace_recovery: null });
  assert.equal((await recover()).detail, 'Slot has no pending workspace recovery');
  assert.deepEqual(calls, []);
});
for (const field of ['cleanup_run_id', 'handoff_run_id']) {
  test(`inspection without identity preserves ${field}`, async () => {
    await seed({ [field]: 'other-run' });
    assert.equal((await recover()).detail, 'Slot has a cleanup or handoff owner');
    assert.deepEqual(calls, []);
  });
}
test('dirty work is parked before reset without discard confirmation', async () => {
  dirty = 1;
  onFixtures = async () => {
    dirty = 0;
  };
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(calls, ['park', 'reset']);
});
test('force recovery uses the same parking rule without extra authority', async () => {
  dirty = 1;
  onFixtures = async () => {
    dirty = 0;
  };
  const result = await recover({ mode: 'force' });
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(calls, ['park', 'reset']);
});
test('three unpushed commits on a non-default branch are parked before any reset', async () => {
  branch = 'example-feature';
  remote = 'b'.repeat(40);
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.equal(result.parked?.[0]?.commits, 3);
  assert.deepEqual(calls, ['park', 'release']);
});
test('three unpushed commits retained by a terminal owner are parked before reset', async (t) => {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-3',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'done' });
  t.after(() => store.deleteRun(run.id));
  await seed({ current_run_id: run.id });
  branch = 'example-feature';
  remote = 'b'.repeat(40);
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const result = await recover({ expectedWorkspace });
  assert.equal(result.refreshed, true, result.detail);
  assert.equal(result.parked?.[0]?.commits, 3);
  assert.deepEqual(calls, ['park', 'release']);
});
test('a terminal run pointer and stale working agent do not block recovery', async (t) => {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-1',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'failed' });
  t.after(() => store.deleteRun(run.id));
  await seed({
    current_run_id: run.id,
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    held_reason: null,
  });
  const fleet = await loadFleetStatus(true);
  assert.equal(
    fleet.slots[0].agent,
    'working',
    'fleet copies raw agent, so recovery must check the terminal owner',
  );
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
});
test('an interrupted recovery can resume from a stale busy row with a failed owner', async (t) => {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-STALE-BUSY',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'failed' });
  t.after(() => store.deleteRun(run.id));
  const parked = {
    ref: 'refs/farmslot/parked/example-slot/prior/preserved',
    branch: 'example-feature',
    commits: 3,
    kind: 'worktree' as const,
  };
  await seed({
    current_run_id: run.id,
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    held_reason: 'Recovery cleanup: parked checkout retained',
    workspace_recovery: { ...recovery, completed: ['inspect'], phase: 'cleanup', parked: [parked] },
  });
  branch = 'example-feature';
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(result.parked, [parked]);
  assert.deepEqual(calls, ['release']);
  assert.equal(branch, 'main');
  const ready = await core.readSlotRow('example-slot');
  assert.equal(ready?.lifecycle, 'ready');
  assert.equal(ready?.current_run_id, null);
  assert.equal(ready?.workspace_recovery, null);
});

test('a slot that becomes occupied before stale busy recovery remains untouched', async (t) => {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-OCCUPIED-RACE',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'failed' });
  t.after(() => store.deleteRun(run.id));
  await seed({ current_run_id: run.id, lifecycle: 'busy', phase: 'working', agent: 'working' });
  beforeMark = async () => {
    await core.updateSlotStatus('example-slot', { phase: 'occupied' });
  };
  const result = await recover();
  assert.equal(result.reason, 'identity-changed');
  assert.deepEqual(calls, []);
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.phase, 'occupied');
  assert.equal(row?.current_run_id, run.id);
  assert.deepEqual(row?.workspace_recovery, recovery);
});

test('a stale busy row with a hold reason requires a matching recovery journal', async (t) => {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-NO-JOURNAL',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'failed' });
  t.after(() => store.deleteRun(run.id));
  await seed({
    current_run_id: run.id,
    lifecycle: 'busy',
    phase: 'working',
    agent: 'idle',
    workspace_recovery: null,
    held_reason: 'Operator hold',
  });
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const result = await recover({ recover: false, expectedWorkspace });
  assert.equal(result.reason, 'identity-changed');
  assert.deepEqual(calls, []);
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.lifecycle, 'busy');
  assert.equal(row?.current_run_id, run.id);
  assert.equal(row?.held_reason, 'Operator hold');
});

test('a live run remains protected', async (t) => {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-2',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'monitoring' });
  t.after(() => {
    store.updateRun(run.id, { status: 'cancelled' });
    return store.deleteRun(run.id);
  });
  await seed({ current_run_id: run.id });
  assert.equal((await recover()).detail, `Run ${run.id.slice(0, 8)} still needs this checkout`);
  assert.deepEqual(calls, []);
});
test('verification names the failed condition and its value', async () => {
  fixtures = 'FAIL';
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  assert.equal(
    (await recover({ expectedWorkspace })).detail,
    'Recovery verification failed: fixtures=FAIL',
  );
});
test('verification retries when only the default head moved', async () => {
  moves = 1;
  const expectedWorkspace = slotWorkspaceIdentity(
    await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 }),
  );
  const result = await recover({ expectedWorkspace });
  assert.equal(result.refreshed, true, result.detail);
  assert.equal(head, remote);
  assert.equal(calls.filter((call) => call === 'reset').length, 2);
});
test('a default branch that keeps moving stops after two safe retries', async () => {
  let advances = 0;
  onFixtures = async () => {
    advances++;
    if (advances > 3) throw new Error('Recovery retried beyond its bound');
    remote = ['b', 'c', 'd'][advances - 1].repeat(40);
  };
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.equal(
    result.detail,
    `Recovery verification failed: headSha=${'c'.repeat(40)}, remoteDefaultSha=${'d'.repeat(40)}`,
  );
  assert.equal(calls.filter((call) => call === 'reset').length, 3);
  assert.equal((await core.readSlotRow('example-slot'))?.lifecycle, 'held');
});
test('dirty work appearing during verification prevents the head-movement retry', async () => {
  onFixtures = async () => {
    remote = 'b'.repeat(40);
    dirty = 1;
  };
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.equal(
    result.detail,
    `Recovery verification failed: headSha=${'a'.repeat(40)}, remoteDefaultSha=${'b'.repeat(40)}; dirtyCount=1`,
  );
  assert.equal(calls.filter((call) => call === 'reset').length, 1);
});
test('a rival owner arriving during recovery is left untouched', async (t) => {
  let rivalId = '';
  onFixtures = async () => {
    const rival = store.createRun({
      project: 'example',
      flowType: 'dev',
      ticketOrPr: 'EXAMPLE-4',
      slotId: 'example-slot',
    });
    rivalId = rival.id;
    store.updateRun(rival.id, { status: 'monitoring' });
    t.after(() => {
      store.updateRun(rival.id, { status: 'cancelled' });
      return store.deleteRun(rival.id);
    });
    await core.updateSlotStatus('example-slot', {
      slot_epoch: 5,
      current_run_id: rival.id,
      workspace_recovery: null,
      lifecycle: 'busy',
      phase: 'working',
      held_reason: null,
    });
  };
  const result = await recover();
  assert.equal(result.detail, 'Recovery ownership changed during phase');
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.current_run_id, rivalId);
  assert.equal(row?.lifecycle, 'busy');
  assert.equal(row?.phase, 'working');
});

// 1b542e2f on macpro-mmt-4, 11-23 16:28Z: a run that claimed the slot as soon as it read ready was
// refused 'already preparing', because the finished recovery still held the prepare guard.
test('a recovery frees the prepare guard before the slot reads ready', async () => {
  guardedAtReady.length = 0;
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(guardedAtReady, [false]);
  assert.equal(activePrepareSlots.has('example-slot'), false);
});

test('a recovery never clears a guard a run took after the slot read ready', async (t) => {
  // A run claims the ready slot and starts preparing before recovery returns.
  afterReady = async () => {
    activePrepareSlots.add('example-slot');
  };
  t.after(() => {
    afterReady = async () => {};
    activePrepareSlots.delete('example-slot');
  });
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.equal(activePrepareSlots.has('example-slot'), true, 'the new prepare keeps its guard');
});

test('ordinary refresh parks dirty local work under the recovery fence and keeps runtime posture', async () => {
  await seed({
    lifecycle: 'ready',
    phase: null,
    workspace_recovery: null,
    held_reason: null,
    warm: true,
  });
  branch = 'local-feature';
  dirty = 1;
  onFixtures = async () => {
    dirty = 0;
  };
  const result = await slotRefresh({ slotId: 'example-slot' }, () => {});
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(calls, ['park', 'reset']);
  assert.equal((await core.readSlotRow('example-slot'))?.warm, true);
});

test("an ended blind trial's leftover Git is restored under the recovery fence before the fetch", async () => {
  restoreLeftover = async (assertOwnership) => {
    await assertOwnership();
    gitOrder.push('restore');
    return 'trial-ended';
  };
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(gitOrder.slice(0, 2), ['restore', 'fetch']);
});

test('a leftover restore that loses the recovery fence leaves the slot held without fetching', async () => {
  restoreLeftover = async (assertOwnership) => {
    await core.updateSlotStatusIf('example-slot', () => true, { slot_epoch: 9 });
    await assertOwnership();
    gitOrder.push('restore');
    return 'trial-ended';
  };
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.match(result.detail ?? '', /Recovery ownership changed/);
  assert.deepEqual(gitOrder, []);
});
/** A claimant that failed at find-slot, left as owner and cleanup owner of a pending journal. */
async function seedEndedCleanupOwner(
  t: { after: (fn: () => unknown) => void },
  status: 'failed' | 'monitoring',
) {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: `EXAMPLE-CLEANUP-OWNER-${status}`,
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status });
  t.after(() => {
    store.updateRun(run.id, { status: 'failed' });
    return store.deleteRun(run.id);
  });
  await seed({
    current_run_id: run.id,
    cleanup_run_id: run.id,
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    held_reason: 'Recovery cleanup: parked checkout retained',
    workspace_recovery: { ...recovery, completed: ['inspect'], phase: 'cleanup' },
  });
  return run;
}

test("an ended run's cleanup owner no longer blocks resuming the slot recovery", async (t) => {
  await seedEndedCleanupOwner(t, 'failed');
  // The CLI's `--recover` sends the identity it observed, owner fields included.
  const observed = await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 });
  assert.equal(observed.terminalCleanupOwner, true);
  const result = await recover({
    recover: false,
    expectedWorkspace: slotWorkspaceIdentity(observed),
  });
  assert.equal(result.refreshed, true, result.detail);
  const ready = await core.readSlotRow('example-slot');
  assert.equal(ready?.lifecycle, 'ready');
  assert.equal(ready?.cleanup_run_id, null);
  assert.equal(ready?.workspace_recovery, null);
});

test('a live cleanup owner still refuses the slot recovery and keeps its row', async (t) => {
  const run = await seedEndedCleanupOwner(t, 'monitoring');
  const observed = await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 });
  assert.equal(observed.terminalCleanupOwner, false);
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.equal(result.detail, 'Slot has a cleanup or handoff owner');
  assert.deepEqual(calls, []);
  assert.equal((await core.readSlotRow('example-slot'))?.cleanup_run_id, run.id);
});

/** A failed run whose shutdown hook timed out: no current owner, its cleanup and stop unconfirmed. */
async function seedUnconfirmedCleanup(t: { after: (fn: () => unknown) => void }) {
  const run = store.createRun({
    project: 'example',
    flowType: 'dev',
    ticketOrPr: 'EXAMPLE-STOP-UNCONFIRMED',
    slotId: 'example-slot',
  });
  store.updateRun(run.id, { status: 'failed' });
  t.after(() => store.deleteRun(run.id));
  await seed({
    cleanup_run_id: run.id,
    cleanup_stop_unconfirmed: true,
    held_reason: 'Shutdown hook timed out',
    workspace_recovery: { ...recovery, completed: ['inspect', 'cleanup'], phase: 'reset' },
  });
  return run;
}

test('an unconfirmed cleanup stop refuses recovery, names it and keeps the hold', async (t) => {
  const run = await seedUnconfirmedCleanup(t);
  const observed = await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 });
  assert.equal(observed.terminalCleanupOwner, false, 'recovery cannot prove the earlier stop');
  const named = `Run ${run.id.slice(0, 8)}'s cleanup stop on slot example-slot is unconfirmed; recovery cannot prove its resources stopped, so the slot needs manual intervention`;
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.equal(result.detail, named);
  const viaIdentity = await recover({
    recover: false,
    expectedWorkspace: slotWorkspaceIdentity(observed),
  });
  assert.equal(viaIdentity.refreshed, false);
  assert.equal(viaIdentity.detail, named, 'both request shapes get the same refusal');
  assert.deepEqual(calls, [], 'neither release nor reset ran');
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.cleanup_run_id, run.id);
  assert.equal(row?.cleanup_stop_unconfirmed, true);
  assert.deepEqual(row?.workspace_recovery, {
    ...recovery,
    completed: ['inspect', 'cleanup'],
    phase: 'reset',
  });
});

test("a failed release keeps an adopted owner's hold", async (t) => {
  const run = await seedEndedCleanupOwner(t, 'failed');
  releaseRefusal = 'Slot example-slot stays held: runner still running';
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.equal(result.reason, 'failed-phase');
  assert.deepEqual(calls, ['release']);
  assert.equal((await core.readSlotRow('example-slot'))?.cleanup_run_id, run.id);
});

for (const [probe, setup] of [
  ['live', () => (paneRunner = 'present')],
  ['unreadable', () => (paneListExit = 255)],
] as const)
  test(`an agent process that is ${probe} refuses an adopted cleanup owner's recovery`, async (t) => {
    const run = await seedEndedCleanupOwner(t, 'failed');
    setup();
    const result = await recover();
    assert.equal(result.refreshed, false);
    assert.match(result.detail ?? '', /farmslot slot refresh example-slot --recover/);
    assert.deepEqual(calls, []);
    const row = await core.readSlotRow('example-slot');
    assert.equal(row?.agent, 'working');
    assert.equal(row?.cleanup_run_id, run.id);
  });

test("an adopted owner's worker is probed on an idle row and in its recorded pane", async (t) => {
  const run = await seedEndedCleanupOwner(t, 'failed');
  // Teardown marked the row idle; the worker still runs in a session renamed off the slot name.
  await seed({ ...(await core.readSlotRow('example-slot')), agent: 'idle' });
  const worker: AgentContext = {
    id: 'worker',
    role: 'dev',
    label: 'Worker',
    status: 'complete',
    slotId: 'example-slot',
    runId: run.id,
    target: { session: 'renamed', window: 'dev', paneId: '%7', target: 'renamed:dev' },
  };
  store.updateRun(run.id, { agentContexts: [worker] });
  paneSession = 'renamed-by-operator';
  paneRunner = 'present';
  const result = await recover();
  assert.equal(result.refreshed, false);
  assert.match(result.detail ?? '', /An agent process still runs/);
  assert.deepEqual(calls, []);
  assert.equal((await core.readSlotRow('example-slot'))?.cleanup_run_id, run.id);
});

test('a recovery refused before its fence leaves the cleanup owner in place', async (t) => {
  const run = await seedUnconfirmedCleanup(t);
  const observed = await inspectSlotWorkspace('example-slot', { timeoutMs: 120_000 });
  const stale = { ...slotWorkspaceIdentity(observed), epoch: observed.epoch - 1 };
  const result = await recover({ recover: false, expectedWorkspace: stale });
  assert.equal(result.reason, 'protected', 'the unconfirmed stop outranks a stale identity');
  assert.match(result.detail ?? '', /needs manual intervention/);
  assert.deepEqual(calls, []);
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.cleanup_run_id, run.id);
  assert.equal(row?.cleanup_stop_unconfirmed, true);
  assert.deepEqual(row?.workspace_recovery, {
    ...recovery,
    completed: ['inspect', 'cleanup'],
    phase: 'reset',
  });
});

test('a restore stopped between its Git renames replays before inspection', async () => {
  await seed({ lifecycle: 'ready', phase: null, held_reason: null, workspace_recovery: null });
  probeError = 'not a git repository';
  replayInterrupted = async () => {
    gitOrder.push('replay');
    probeError = undefined;
    return true;
  };
  const result = await recover();
  assert.equal(result.refreshed, true, result.detail);
  assert.deepEqual(gitOrder.slice(0, 2), ['replay', 'fetch']);
});

test('workspace recovery keeps its hold when a later restore loses closeout', async () => {
  const { BlindRestoreOutcomeUnknownError } = await import('../../evals/blind-restore-state.js');
  restoreLeftover = async (assertOwnership) => {
    await assertOwnership();
    throw new BlindRestoreOutcomeUnknownError(new Error('node disconnected'));
  };
  assert.match((await recover()).detail ?? '', /outcome is unknown/);
  const row = await core.readSlotRow('example-slot');
  assert.equal(row?.lifecycle, 'held');
  assert.equal(row?.cleanup_stop_unconfirmed, true);
  assert.match((await recover()).detail ?? '', /unconfirmed Git restore/);
  assert.deepEqual(gitOrder, []);
});
