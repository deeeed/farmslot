// A blind trial restore interrupted at each point of its Git swap, or whose node outcome is
// unknown, keeps the slot marked or fenced until a replay finishes it. Real Git and blind-git.py.
// Run from services/gateway: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --experimental-test-module-mocks --test src/evals/blind-trial-interrupted-restore.live.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
} from './blind-trial-leftover.test-support.js';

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
  method: 'rename' | 'replace',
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
def interrupt(source, target):
    if source.name == sys.argv[4] and sys.argv[5] != 'after':
        raise RuntimeError('fixture interrupted restore')
    result = original(source, target)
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
  // Stop after the temporary marker is written, before it takes the marker's name.
  interruptRestore(spec, 'replace', 'restore-marker.pending', false);
  assert.ok(existsSync(`${swapMarker()}.pending`), 'the partial write stays under its temp name');
  assert.equal(existsSync(swapMarker()), false);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), 'trial-publish', 'the config marker reads');
  // A marker that names no run is a refusal: the runless ready guard keeps the slot held.
  writeFileSync(swapMarker(), '');
  await assert.rejects(readSlotBlindTrialMarker(SLOT_ID), /Cannot read the blind trial Git marker/);
  const owned = () => true;
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), false);
  assert.equal(config('farmslot.blindRun'), 'trial-publish', 'nothing moved');
  rmSync(swapMarker());
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), true);
  assertRestored(upstream, candidate);
});

test('workspace recovery replays a restore stopped between its Git renames before inspecting', async () => {
  const { upstream, candidate, spec } = isolatedTrial('replay', 'trial-replay', 'done');
  interruptRestoreAfterRename(spec, '.git');
  const inspection = new Error('not a git repository');
  // A competing fence or claim owns the row: no replay, the inspection error stands.
  fx.slotRow = {
    ...fx.slotRow,
    lifecycle: 'busy',
    phase: 'releasing',
    current_run_id: 'trial-replay',
  };
  await assert.rejects(replayInterruptedBlindRestore(SLOT_ID, inspection), /not admitted/);
  assert.equal(existsSync(path.join(fx.repo, '.git')), false, 'nothing replayed under a fence');
  // A live agent keeps the restore from running; the row returns as it was.
  fx.slotRow = { ...fx.slotRow, lifecycle: 'held', phase: 'occupied' };
  fx.liveAgent = 'present';
  await assert.rejects(replayInterruptedBlindRestore(SLOT_ID, inspection), /did not finish/);
  assert.equal(fx.slotRow.phase, 'occupied');
  assert.equal(fx.slotRow.cleanup_release_token, null);
  fx.liveAgent = 'absent';
  await replayInterruptedBlindRestore(SLOT_ID, inspection);
  assert.deepEqual(
    [fx.slotRow.lifecycle, fx.slotRow.phase],
    ['held', 'occupied'],
    'row handed back',
  );
  assert.equal(fx.slotRow.cleanup_release_token, null);
  assertRestored(upstream, candidate);
  // Nothing marked: the inspection error is the answer.
  await assert.rejects(
    replayInterruptedBlindRestore(SLOT_ID, inspection),
    (error) => error === inspection,
  );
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
    fx.slotExec = async (vars, command) => {
      if (command.includes('"action": "restore"') || command.includes('"action":"restore"'))
        throw error;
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
  // The marker, not a caller's released list, names the replay.
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), true);
  assertRestored(upstream, candidate);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), null, 'the finished restore clears it');
  assert.equal(moduleGitDir(), restoredModule, 'submodule Git relinked');
  assert.equal(existsSync(retained), false, 'the replay finished the journal');
});
