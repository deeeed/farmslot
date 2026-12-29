// A blind trial restore interrupted at each point of its Git swap, or whose node outcome is
// unknown, keeps the slot marked or fenced until a replay finishes it. Real Git and blind-git.py.
// Run from services/gateway: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --experimental-test-module-mocks --test src/evals/blind-trial-interrupted-restore.live.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { isNodeLinkCommand, PROTOCOL_VERSION } from '@farmslot/protocol';

import type { BlindGitSpec } from './blind-git.js';
import {
  assertRestored,
  config,
  fx,
  git,
  gitEnv,
  isolatedTrial,
  resetFixture,
  SLOT_ID,
  vars,
} from './blind-trial-leftover.test-support.js';

const core = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: {
    ...core,
    execOnSlot: async (...args: Parameters<typeof core.execOnSlot>) => {
      const [slot, command] = args;
      if (command.includes('list-panes')) return { exitCode: 1, stdout: '', stderr: '' };
      if (command.startsWith('ps '))
        return { exitCode: 0, stdout: '1 0 1 Mon Jan 1 00:00:00 2026 init\n', stderr: '' };
      if (command.startsWith('lsof ')) return { exitCode: 0, stdout: 'p1\nn/\n', stderr: '' };
      return core.execOnSlot(slot, command, args[2]);
    },
    resetSlotIf: (_id: string, predicate: (row: Readonly<Record<string, unknown>>) => boolean) =>
      core.updateSlotStatusIf(SLOT_ID, predicate, {
        lifecycle: 'ready',
        phase: null,
        current_run_id: null,
      }),
  },
});
const slotIo = await import('../core/slot-io.js');
mock.module('../core/slot-io.js', {
  namedExports: {
    ...slotIo,
    slotRealpath: async (_vars: unknown, file: string) => realpathSync(file),
  },
});
const { reclaimRunlessHold } = await import('../run-lifecycle/slot-teardown.js');
const { recoverSlotWorkspace } = await import('../methods/slot/recover-workspace.js');
const { slotClaimBlockedByRelease } = await import('../dispatch/slot-scoring/claims.js');
const { resetOrphanedSlot, orphanedSlotRestoresSettled } =
  await import('../run-engine/orphan-slot-reset.js');
const {
  readSlotBlindTrialMarker,
  replayInterruptedBlindRestore,
  restoreLeftoverBlindTrialGitBeforeReset,
} = await import('./blind-trial-leftover.js');

beforeEach(resetFixture);

/** Run the real restore of `spec` and stop it right after the rename of `stopAfter`. */
function interruptRestoreAfterRename(spec: BlindGitSpec, stopAfter: string): void {
  interruptRestore(spec, 'rename', stopAfter, true);
}

/** Run the real restore of `spec` and stop it at the first `method` call on `name`. */
function interruptRestore(
  spec: BlindGitSpec,
  method: 'rename' | 'write_text',
  name: string,
  after: boolean,
): void {
  const interrupted = spawnSync(
    'python3',
    [
      '-c',
      `
import json, runpy, sys
from pathlib import Path
module = runpy.run_path(sys.argv[1], run_name='fixture')
original = getattr(Path, sys.argv[3])
def interrupt(source, *args, **kwargs):
    if source.name == sys.argv[4] and sys.argv[5] != 'after':
        source.touch()
        raise RuntimeError('fixture interrupted restore')
    result = original(source, *args, **kwargs)
    if source.name == sys.argv[4]:
        raise RuntimeError('fixture interrupted restore')
    return result
setattr(Path, sys.argv[3], interrupt)
module['restore'](json.loads(sys.argv[2]))
`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      JSON.stringify(spec),
      method,
      name,
      after ? 'after' : 'before',
    ],
    { env: gitEnv, encoding: 'utf8' },
  );
  assert.match(interrupted.stderr, /fixture interrupted restore/);
}

/** The slot-owned restore marker, outside the checkout. */
function swapMarker(): string {
  return path.join(
    path.dirname(realpathSync(fx.repo)),
    '.farmslot-blind-evals',
    SLOT_ID,
    'restore-marker',
  );
}

async function assertRecoveryInspectsRestoredGit(candidate: string): Promise<void> {
  const exec = fx.slotExec;
  const commands: string[] = [];
  fx.slotExec = (slot, command, options) => {
    commands.push(command);
    return exec(slot, command, options);
  };
  try {
    const result = await recoverSlotWorkspace(
      {
        slotId: SLOT_ID,
        release: true,
        mode: 'safe',
        expectedWorkspace: {
          epoch: 5,
          currentRunId: null,
          cleanupRunId: null,
          handoffRunId: null,
          recoveryId: null,
          branch: 'eval/trial',
          headSha: '0'.repeat(40),
          dirtyFingerprint: '',
        },
      },
      () => {},
      undefined,
      { exactWorkspace: true },
    );
    // The stale confirmation must refuse after the real recovery has replayed and inspected Git.
    assert.equal(result.detail, 'Checkout changed since inspection');
    assert.equal(git('rev-parse', 'HEAD'), candidate);
    const restore = commands.findIndex((command) => command.includes('"action":"restore"'));
    assert.ok(restore >= 0);
    assert.ok(commands.slice(0, restore).every((command) => !command.includes('symbolic-ref')));
    assert.equal(await readSlotBlindTrialMarker(SLOT_ID), null);
  } finally {
    fx.slotExec = exec;
  }
}

test('a restore stopped between its two Git renames still names the trial', async () => {
  const { upstream, candidate, spec } = isolatedTrial('gap', 'trial-gap', 'done', true);
  // The trial's Git has moved away and the original has not returned: no Git directory at all.
  interruptRestoreAfterRename(spec, '.git');
  assert.equal(spawnSync('test', ['-e', path.join(fx.repo, '.git')]).status, 1, 'no .git in place');
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), 'trial-gap');
  assert.ok(existsSync(swapMarker()), 'the slot metadata, not the checkout, names it');
  fx.slotRow = { ...fx.slotRow, lifecycle: 'held', phase: 'occupied', current_run_id: 'trial-gap' };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-gap';
  // A runless hold reclaim gates its ready write on this: with no record it stays held.
  const record = fx.runs.get('trial-gap');
  assert.ok(record);
  fx.runs.delete('trial-gap');
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-gap']), false);
  fx.runs.set('trial-gap', record);
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), true);
  assertRestored(upstream, candidate);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), null, 'the finished restore clears it');
  assert.equal(git('status', '--porcelain'), '', 'no marker file left in the checkout');
  assert.equal(existsSync(swapMarker()), false, 'the slot marker is cleared too');
});

test('an interrupted marker publication never shadows the isolated Git marker', async () => {
  const { upstream, candidate, spec } = isolatedTrial('publish', 'trial-publish', 'done');
  // Stop after opening the empty temporary file, before writing the run ID.
  interruptRestore(spec, 'write_text', 'restore-marker.pending', false);
  assert.equal(statSync(`${swapMarker()}.pending`).size, 0);
  assert.equal(existsSync(swapMarker()), false);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), 'trial-publish', 'the config marker reads');
  const hold = { ...fx.slotRow, lifecycle: 'held', phase: 'occupied', current_run_id: 'gone' };
  fx.slotRow = hold;
  const record = fx.runs.get('trial-publish');
  assert.ok(record);
  fx.runs.delete('trial-publish');
  assert.equal(await reclaimRunlessHold(SLOT_ID, hold, 'gone'), false);
  assert.equal(fx.slotRow.lifecycle, 'held');
  fx.runs.set('trial-publish', record);
  writeFileSync(swapMarker(), '');
  await assert.rejects(readSlotBlindTrialMarker(SLOT_ID), /Cannot read the blind trial Git marker/);
  assert.equal(await reclaimRunlessHold(SLOT_ID, hold, 'gone'), false);
  assert.equal(config('farmslot.blindRun'), 'trial-publish', 'nothing moved');
  rmSync(swapMarker());
  symlinkSync('missing-marker', swapMarker());
  assert.equal(await reclaimRunlessHold(SLOT_ID, hold, 'gone'), false);
  rmSync(swapMarker());
  assert.equal(await reclaimRunlessHold(SLOT_ID, hold, 'gone'), true);
  assert.equal(fx.slotRow.lifecycle, 'ready');
  assertRestored(upstream, candidate);
});

test('workspace recovery replays a restore stopped between its Git renames before inspecting', async () => {
  const { upstream, candidate, spec } = isolatedTrial('replay', 'trial-replay', 'done');
  interruptRestoreAfterRename(spec, '.git');
  // A competing fence or claim owns the row: no replay, the inspection error stands.
  fx.slotRow = {
    ...fx.slotRow,
    lifecycle: 'busy',
    phase: 'releasing',
    current_run_id: 'trial-replay',
  };
  await assert.rejects(replayInterruptedBlindRestore(SLOT_ID), /not admitted/);
  assert.equal(existsSync(path.join(fx.repo, '.git')), false, 'nothing replayed under a fence');
  // A live agent keeps the restore from running; the row returns as it was.
  fx.slotRow = { ...fx.slotRow, lifecycle: 'held', phase: 'occupied' };
  fx.liveAgent = 'present';
  await assert.rejects(replayInterruptedBlindRestore(SLOT_ID), /did not finish/);
  assert.equal(fx.slotRow.phase, 'occupied');
  assert.equal(fx.slotRow.cleanup_release_token, null);
  fx.liveAgent = 'absent';
  fx.slotRow = { ...fx.slotRow, lifecycle: 'ready', phase: null, current_run_id: null };
  await assertRecoveryInspectsRestoredGit(candidate);
  assert.deepEqual([fx.slotRow.lifecycle, fx.slotRow.phase], ['ready', null], 'row handed back');
  assert.equal(fx.slotRow.cleanup_release_token, null);
  assertRestored(upstream, candidate);
  await replayInterruptedBlindRestore(SLOT_ID);
});

test('an unknown restore outcome is a refusal only for callers that do not ask to see it', async () => {
  const { NodeLinkFailure } = await import('@farmslot/protocol');
  const { NodeExecUnconfirmedError, NodeRpcTimeoutError } = await import('../fleet/node-rpc.js');
  const { BlindRestoreOutcomeUnknownError } = await import('./blind-restore-state.js');
  isolatedTrial('unconfirmed', 'trial-unconfirmed', 'done');
  fx.slotRow = { ...fx.slotRow, current_run_id: 'trial-unconfirmed' };
  const exec = fx.slotExec;
  const owned = () => true;
  const rethrow = { rethrowUnconfirmed: true };
  const failRestore = (error: Error) => {
    fx.slotExec = async (vars, command, options) => {
      if (command.includes('"action":"restore"')) {
        assert.ok(options?.signal, 'legacy exec must use request-scoped closeout');
        throw error;
      }
      return exec(vars, command);
    };
  };
  try {
    for (const error of [
      new NodeLinkFailure('OUTCOME_UNKNOWN', 'daemon restarted'),
      new NodeLinkFailure('EXECUTION_FAILED', 'receipt failed'),
      new NodeRpcTimeoutError('node', 1),
      new NodeExecUnconfirmedError('node', 'restore', 'disconnected'),
    ]) {
      failRestore(error);
      assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), false);
      await assert.rejects(
        restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, [], rethrow),
        BlindRestoreOutcomeUnknownError,
        error.message,
      );
    }
    // Refused before admission: nothing ran, so the slot may reopen.
    failRestore(new NodeLinkFailure('CAPACITY', 'busy', { admitted: false }));
    assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, [], rethrow), false);
    // A read-only probe that lost its reply moved nothing: the slot may reopen too.
    fx.slotExec = async () => {
      throw new NodeExecUnconfirmedError('node', 'marker', 'disconnected');
    };
    assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, [], rethrow), false);
  } finally {
    fx.slotExec = exec;
  }
});

test('orphan reset refuses competing claims after an admitted restore loses closeout', async (t) => {
  const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
  const { execThroughNodeLink } = await import('../fleet/node-link-process.js');
  const { handleNodeResponse, nodeExec, NodeExecUnconfirmedError } =
    await import('../fleet/node-rpc.js');
  const { statusFile } = await import('../core/state.js');
  isolatedTrial('orphan', 'trial-orphan', 'done');
  const { machine } = vars();
  const pool = process.env.FARMSLOT_POOL_DIR!;
  mkdirSync(pool, { recursive: true });
  writeFileSync(
    path.join(pool, `${machine}.json`),
    JSON.stringify({
      machine,
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
    }),
  );
  const socket = Object.create(WebSocket.prototype) as WebSocket;
  Object.defineProperty(socket, 'readyState', { value: WebSocket.OPEN });
  registerNode(
    machine,
    process.pid,
    socket,
    PROTOCOL_VERSION,
    PROTOCOL_VERSION,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    () => true,
    true,
    true,
    {
      node: { protocolVersion: PROTOCOL_VERSION },
      nodeLink: { commands: 1, operations: ['process.run'] },
      nodePrincipal: { principalId: 'node-fixture', generation: 1 },
    },
  );
  t.after(() => unregisterByWs(socket));
  const sent: string[] = [];
  t.mock.method(
    socket,
    'send',
    (raw: string, _options: unknown, callback?: (error?: Error) => void) => {
      const { id, method, params }: { id: string; method: string; params: unknown } =
        JSON.parse(raw);
      sent.push(method);
      callback?.();
      if (method === 'exec') {
        assert.ok(
          params && typeof params === 'object' && 'requestScoped' in params && params.requestScoped,
        );
        socket.emit('close');
        return;
      }
      let payload: unknown = { ready: true };
      if (method === 'node.link.command') {
        assert.ok(isNodeLinkCommand(params));
        payload = {
          ...params,
          digest: 'b'.repeat(64),
          admittedAt: Date.now(),
          state: 'failed',
          closeoutConfirmed: false,
          error: { code: 'OUTCOME_UNKNOWN', message: 'daemon restarted with an admitted restore' },
        };
      }
      handleNodeResponse(id, true, payload, undefined, undefined, socket);
    },
  );
  const row = {
    ...fx.slotRow,
    current_run_id: 'trial-orphan',
    lifecycle: 'busy',
    phase: 'working',
  };
  const slot = { slot: SLOT_ID, lifecycle: row.lifecycle, phase: row.phase };
  const deps: Parameters<typeof resetOrphanedSlot>[0] = {
    getRun: (id) => fx.runs.get(id),
    isTerminalTeardownInFlight: () => false,
    listRuns: () => ({ runs: [] }),
    resetSlotIf: () => assert.fail('an unconfirmed restore must never reset the slot'),
    restoreLeftoverBlindTrialGit: (id, owns, released) =>
      restoreLeftoverBlindTrialGitBeforeReset(id, owns, released, { rethrowUnconfirmed: true }),
    updateSlotStatusIf: core.updateSlotStatusIf,
  };
  const exec = fx.slotExec;
  for (const transport of ['node-link', 'legacy']) {
    fx.slotRow = row;
    fx.slotExec = async (slotVars, command, options) => {
      if (!command.includes('"action":"restore"')) return exec(slotVars, command);
      try {
        return await (transport === 'legacy'
          ? nodeExec(machine, command, fx.repo, options)
          : execThroughNodeLink(slotVars, ['/bin/bash', '-c', command], options ?? {}, 'login'));
      } catch (error) {
        if (transport === 'legacy') assert.ok(error instanceof NodeExecUnconfirmedError);
        else assert.match(String(error), /daemon restarted with an admitted restore/);
        throw error;
      }
    };
    assert.equal(await resetOrphanedSlot(deps, slot, row.current_run_id), 'restoring');
    await orphanedSlotRestoresSettled();
    assert.equal(slotClaimBlockedByRelease(fx.slotRow), 'releasing');
    writeFileSync(statusFile, JSON.stringify({ slots: [{ slot: SLOT_ID, ...fx.slotRow }] }));
    const claim = await core.claimSlotStatusIf(
      SLOT_ID,
      (current) => slotClaimBlockedByRelease(current) === null,
      { lifecycle: 'busy', phase: 'working', current_run_id: 'successor' },
    );
    assert.equal(claim.claimed, false);
  }
  assert.ok(sent.includes('node.link.command'), 'the interrupted receipt came over NodeLink');
  assert.ok(sent.includes('exec'), 'the lost reply came from request-scoped legacy exec');
  fx.slotRow = row;
  fx.slotExec = async () => {
    throw new NodeExecUnconfirmedError(vars().machine, 'marker', 'disconnected');
  };
  assert.equal(await resetOrphanedSlot(deps, slot, row.current_run_id), 'restoring');
  await orphanedSlotRestoresSettled();
  assert.equal(fx.slotRow.phase, 'working');
  assert.equal(fx.slotRow.cleanup_release_token, null);
});

test('a restore stopped after the Git swap finishes submodule links before the reset', async () => {
  const { upstream, candidate, spec } = isolatedTrial('swap', 'trial-swap', 'done', true);
  // Stop the moment the original Git returns: the config marker left with the trial's Git,
  // with the submodules already relinked, the trial's store retained and the journal unfinished.
  interruptRestoreAfterRename(spec, 'original.entry');
  // Recovery inspects the checkout before it replays the restore: that must still work.
  assert.equal(
    spawnSync('git', ['-C', fx.repo, 'status', '--porcelain'], { env: gitEnv }).status,
    0,
    'the checkout is inspectable before the replay',
  );
  assert.equal(git('status', '--porcelain'), '', 'no restore marker reads as checkout dirt');
  assert.equal(config('farmslot.blindRun'), null, 'the config marker left with the trial Git');
  assert.equal(
    await readSlotBlindTrialMarker(SLOT_ID),
    'trial-swap',
    'the restore marker names it',
  );
  const moduleGitDir = () =>
    spawnSync('git', ['-C', path.join(fx.repo, 'sdk'), 'rev-parse', '--absolute-git-dir'], {
      env: gitEnv,
      encoding: 'utf8',
    }).stdout.trim();
  const restoredModule = path.join(realpathSync(fx.repo), 'sdk/.git');
  assert.equal(moduleGitDir(), restoredModule, 'submodules relink before the swap');
  const retained = path.join(spec.capsule, 'candidate.git');
  fx.slotRow = { ...fx.slotRow, lifecycle: 'busy', phase: 'working', current_run_id: 'trial-swap' };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-swap';
  // A runless hold reclaim has no record to replay from: the slot stays held, not ready.
  const record = fx.runs.get('trial-swap');
  assert.ok(record);
  fx.runs.delete('trial-swap');
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-swap']),
    false,
  );
  assert.ok(existsSync(retained), 'nothing replayed without the record');
  fx.runs.set('trial-swap', record);
  fx.slotRow = { ...fx.slotRow, lifecycle: 'ready', phase: null, current_run_id: null };
  await assertRecoveryInspectsRestoredGit(candidate);
  assertRestored(upstream, candidate);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), null, 'the finished restore clears it');
  assert.equal(moduleGitDir(), restoredModule, 'submodule Git relinked');
  assert.equal(existsSync(retained), false, 'the replay finished the journal');
});
