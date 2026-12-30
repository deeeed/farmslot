import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

import { cancelledRunHoldReason, type Run } from '@farmslot/protocol';

import * as farm from './slot-upkeep.test-support.js';

const store = await import('../runs/store.js');
const { cancelledSlotReplayRefusal } = await import('./cancelled-slot-reclaim.js');
const { HELD_RECLAIM_MIN_MS, reclaimHeldSlots, resetHeldSlotReclaimState } =
  await import('./held-slot-reclaim.js');
const { retryOccupiedRunSlot } = await import('./slot-teardown.js');
await store.loadAllRuns();

const HOUR = 3_600_000;
const present = async () => null;
beforeEach(() => resetHeldSlotReclaimState());

/** See every hold once, then run the pass in which its first attempt is due. */
async function attempt(absent: (slotId: string) => Promise<string | null> = present) {
  const now = Date.now();
  await reclaimHeldSlots(absent, () => now);
  await reclaimHeldSlots(absent, () => now + HELD_RECLAIM_MIN_MS);
}

const lifecycle = async (slotId: string) => (await farm.statusRow(slotId)).lifecycle;
const head = (slotId: string) => farm.git(farm.repoOf(slotId), 'rev-parse', 'HEAD');
const status = (slotId: string) => farm.git(farm.repoOf(slotId), 'status', '--porcelain');

function cancelledRun(slotId: string, hoursAgo: number, fields: Partial<Run> = {}): Run {
  const created = store.createRun({ flowType: 'dev', project: 'proof', ticketOrPr: slotId });
  store.updateRun(created.id, { status: 'cancelled', slotId, ...fields });
  const at = new Date(Date.now() - hoursAgo * HOUR).toISOString();
  return store.updateRun(created.id, { statusChangedAt: at });
}
const replayHold = (run: Run) => ({
  lifecycle: 'held',
  phase: 'occupied',
  current_run_id: run.id,
  held_reason: cancelledRunHoldReason(run.id),
});

test('a recovery held for a Watchman cookie is finished, and the first try waits', async () => {
  const repo = farm.addCheckout('cookie');
  await writeFile(path.join(repo, '.watchman-cookie-host-123-4'), '');
  const main = await farm.advanceMain('after-cookie.txt');
  await farm.writeFleet({ cookie: farm.failedRecovery('dirtyCount=1') });
  await reclaimHeldSlots(present);
  assert.equal(await lifecycle('cookie'), 'held', 'seen, not yet due');
  await attempt();
  assert.equal(await lifecycle('cookie'), 'ready');
  assert.equal((await farm.statusRow('cookie')).workspace_recovery ?? null, null);
  assert.equal(head('cookie'), main);
  assert.equal(farm.parkedRefs(repo), '', 'a cookie is not work to park');
});

test('a clean submodule left at an older commit is synced; its local work is never touched', async () => {
  const clean = farm.addCheckout('module-clean');
  const edited = farm.addCheckout('module-edited');
  const committed = farm.addCheckout('module-committed');
  const wanted = await farm.advanceSubmodule('two.txt');
  for (const repo of [clean, edited, committed]) farm.git(repo, 'pull', '-q', 'origin', 'main');
  await writeFile(path.join(edited, 'sdk/note.txt'), 'untracked work\n');
  const unpushed = await farm.commitFile(path.join(committed, 'sdk'), 'own.txt', 'local commit\n');
  for (const slotId of ['module-clean', 'module-edited', 'module-committed'])
    assert.match(status(slotId), /sdk/, `${slotId} starts changed`);
  const hold = farm.failedRecovery('dirtyCount=1');
  await farm.writeFleet({
    'module-clean': hold,
    'module-edited': hold,
    'module-committed': hold,
  });
  await attempt();
  assert.equal(await lifecycle('module-clean'), 'ready');
  assert.equal(farm.git(path.join(clean, 'sdk'), 'rev-parse', 'HEAD'), wanted);
  assert.equal(status('module-clean'), '');
  assert.equal(await lifecycle('module-edited'), 'held');
  assert.ok(existsSync(path.join(edited, 'sdk/note.txt')));
  assert.equal(await lifecycle('module-committed'), 'held');
  assert.equal(farm.git(path.join(committed, 'sdk'), 'rev-parse', 'HEAD'), unpushed);
});

test('a hook that failed once and warns on stderr does not keep the slot', async () => {
  const repo = farm.addCheckout('hook');
  // A real hook on the checkout the recovery performs: it succeeds and only warns.
  farm.git(repo, 'checkout', '-qb', 'finished');
  const hook = path.join(repo, '.git/hooks/reference-transaction');
  await writeFile(hook, '#!/bin/sh\necho "warning: deprecated option" >&2\n', { mode: 0o755 });
  const source = path.join(farm.root, 'projects/proof/fixtures/fixture.txt');
  await farm.writeFleet({ hook: farm.failedRecovery('Dev server bundle timed out') });
  await rename(source, `${source}.gone`);
  const start = Date.now();
  await reclaimHeldSlots(present, () => start);
  await reclaimHeldSlots(present, () => start + HELD_RECLAIM_MIN_MS);
  assert.equal(await lifecycle('hook'), 'held', 'the cause is still there');
  await rename(`${source}.gone`, source);
  await reclaimHeldSlots(present, () => start + HELD_RECLAIM_MIN_MS + 1000);
  assert.equal(await lifecycle('hook'), 'held', 'backs off after a failed try');
  await reclaimHeldSlots(present, () => start + 3 * HELD_RECLAIM_MIN_MS);
  assert.equal(await lifecycle('hook'), 'ready');
});

test('unmerged commits, local changes and parked work keep a failed recovery held', async () => {
  const unpushed = farm.addCheckout('unpushed');
  const pushed = farm.addCheckout('pushed');
  const dirty = farm.addCheckout('dirty');
  for (const [repo, branch] of [
    [unpushed, 'wip-unpushed'],
    [pushed, 'wip-pushed'],
  ] as const) {
    farm.git(repo, 'checkout', '-qb', branch);
    await farm.commitFile(repo, `${branch}.txt`, 'unmerged\n');
    farm.git(repo, 'update-ref', 'refs/farmslot/parked/proof/key/one', 'HEAD');
  }
  farm.git(pushed, 'push', '-q', '-u', 'origin', 'wip-pushed');
  await writeFile(path.join(dirty, 'file.txt'), 'operator edit\n');
  const before = Object.fromEntries(
    ['unpushed', 'pushed', 'dirty'].map((slotId) => [
      slotId,
      [head(slotId), status(slotId), farm.parkedRefs(farm.repoOf(slotId))],
    ]),
  );
  const hold = farm.failedRecovery('transient');
  await farm.writeFleet({ unpushed: hold, pushed: hold, dirty: hold });
  await attempt();
  for (const slotId of ['unpushed', 'pushed', 'dirty']) {
    assert.equal(await lifecycle(slotId), 'held', slotId);
    assert.deepEqual(
      [head(slotId), status(slotId), farm.parkedRefs(farm.repoOf(slotId))],
      before[slotId],
      `${slotId} is untouched`,
    );
  }
});

test('reclaiming a slot keeps its parked snapshots', async () => {
  const repo = farm.addCheckout('parked');
  farm.git(repo, 'checkout', '-qb', 'side');
  await farm.commitFile(repo, 'side.txt', 'parked earlier\n');
  farm.git(repo, 'update-ref', 'refs/farmslot/parked/parked/key/one', 'HEAD');
  farm.git(repo, 'checkout', '-q', 'main');
  farm.git(repo, 'branch', '-qD', 'side');
  const refs = farm.parkedRefs(repo);
  await farm.writeFleet({ parked: farm.failedRecovery('transient') });
  await attempt();
  assert.equal(await lifecycle('parked'), 'ready');
  assert.equal(farm.parkedRefs(repo), refs);
});

test('a merged pull request ends a cancelled hold at once, an unmerged one does not', async () => {
  const merged = farm.addCheckout('pr-merged');
  const open = farm.addCheckout('pr-open');
  for (const [repo, branch] of [
    [merged, 'feature-merged'],
    [open, 'feature-open'],
  ] as const) {
    farm.git(repo, 'checkout', '-qb', branch);
    await farm.commitFile(repo, `${branch}.txt`, 'feature\n');
    farm.git(repo, 'push', '-q', '-u', 'origin', branch);
  }
  await farm.advanceMain('before-merge.txt');
  farm.git(farm.seed, 'pull', '-q', '--no-rebase', 'origin', 'feature-merged');
  farm.git(farm.seed, 'push', '-q', 'origin', 'main');
  const mergedRun = cancelledRun('pr-merged', 1, { prNumber: 11 });
  const openRun = cancelledRun('pr-open', 1000, { prNumber: 12 });
  const openHead = head('pr-open');
  await farm.writeFleet({ 'pr-merged': replayHold(mergedRun), 'pr-open': replayHold(openRun) });
  await attempt();
  assert.equal(await lifecycle('pr-merged'), 'ready');
  assert.equal(store.getRun(mergedRun.id)?.slotReclaimed?.reason, 'merged');
  assert.match(cancelledSlotReplayRefusal(store.getRun(mergedRun.id)!) ?? '', /its work merged/);
  assert.equal(await lifecycle('pr-open'), 'held', 'unmerged work outlives its expiry');
  assert.equal(head('pr-open'), openHead);
  assert.equal(store.getRun(openRun.id)?.slotReclaimed, undefined);
});

test('an expired cancelled hold is released; a recent or never-expiring one is kept', async () => {
  farm.addCheckout('expired');
  farm.addCheckout('recent');
  const expired = cancelledRun('expired', 25);
  const recent = cancelledRun('recent', 23);
  const rows = { expired: replayHold(expired), recent: replayHold(recent) };
  await farm.configureProject({ cancelled_hold_hours: 0 });
  await farm.writeFleet(rows);
  await attempt();
  assert.equal(await lifecycle('expired'), 'held', '0 never expires');
  await farm.configureProject();
  resetHeldSlotReclaimState();
  await attempt();
  assert.equal(await lifecycle('expired'), 'ready');
  assert.equal(store.getRun(expired.id)?.slotReclaimed?.reason, 'expired');
  assert.equal(await lifecycle('recent'), 'held');
});

test('work that appears during the inspection keeps a cancelled hold and its replay', async () => {
  const repo = farm.addCheckout('raced');
  const run = cancelledRun('raced', 25);
  // The inspection asks the remote twice: the fetch, then ls-remote after the local probe. This
  // remote edits the checkout on the second, so only the check before the release can see it.
  const wrapper = path.join(farm.root, 'upload-pack.sh');
  const script = `#!/bin/sh
if [ -f "$0.fetched" ]; then echo raced > "${repo}/file.txt"; fi
touch "$0.fetched"
exec git-upload-pack "$@"
`;
  await writeFile(wrapper, script, { mode: 0o755 });
  farm.git(repo, 'config', 'remote.origin.uploadpack', wrapper);
  await farm.writeFleet({ raced: replayHold(run) });
  await attempt();
  assert.equal(status('raced'), 'M file.txt');
  assert.equal(await lifecycle('raced'), 'held');
  assert.equal(store.getRun(run.id)?.slotReclaimed, undefined);
});

test('active runs, other holds and absent nodes are left alone', async () => {
  farm.addCheckout('active');
  farm.addCheckout('absent');
  const created = store.createRun({ flowType: 'dev', project: 'proof', ticketOrPr: 'active' });
  const active = store.updateRun(created.id, { status: 'monitoring', slotId: 'active' });
  const recovery = farm.failedRecovery('transient');
  await farm.writeFleet({ active: { ...recovery, current_run_id: active.id }, absent: recovery });
  const before = await farm.statusRow('active');
  await attempt(async (slotId) => (slotId === 'absent' ? 'node' : null));
  assert.deepEqual(await farm.statusRow('active'), before);
  assert.equal(await lifecycle('absent'), 'held');
});

test('a cancelled run whose teardown failed gets its dirty checkout reset by the cleanup retry', async () => {
  const repo = farm.addCheckout('cancelled-cleanup');
  const baseline = head('cancelled-cleanup');
  farm.git(repo, 'checkout', '-qb', 'feat/eval-trial');
  await farm.commitFile(repo, 'trial.txt', 'trial work\n');
  await writeFile(path.join(repo, 'leftover.txt'), 'dirty eval file\n');
  const run = cancelledRun('cancelled-cleanup', 0, {
    completionPolicy: 'artifact-only',
    worktreeHeadAtDispatch: baseline,
    branch: 'feat/eval-trial',
  });
  // What a cancel leaves when its resource shutdown could not run on the node.
  await farm.writeFleet({
    'cancelled-cleanup': {
      lifecycle: 'held',
      phase: 'occupied',
      held_reason: 'dev-server: node support bundle still being delivered after 5000ms',
      cleanup_run_id: run.id,
    },
  });
  // The first return cannot fetch: the hold stays instead of a ready slot with a dirty checkout.
  const origin = farm.git(repo, 'remote', 'get-url', 'origin');
  farm.git(repo, 'remote', 'set-url', 'origin', path.join(farm.root, 'absent.git'));
  assert.equal(await retryOccupiedRunSlot('cancelled-cleanup'), false);
  const kept = await farm.statusRow('cancelled-cleanup');
  assert.equal(kept.lifecycle, 'held');
  assert.equal(kept.cleanup_run_id, run.id);
  assert.ok(existsSync(path.join(repo, 'leftover.txt')));
  farm.git(repo, 'remote', 'set-url', 'origin', origin);
  assert.equal(await retryOccupiedRunSlot('cancelled-cleanup'), true);
  const row = await farm.statusRow('cancelled-cleanup');
  assert.equal(row.lifecycle, 'ready');
  assert.equal(row.cleanup_run_id ?? null, null);
  assert.equal(row.current_run_id ?? null, null);
  assert.equal(farm.git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(status('cancelled-cleanup'), '');
  assert.equal(existsSync(path.join(repo, 'leftover.txt')), false);
  assert.notEqual(farm.parkedRefs(repo), '', 'the trial work was saved before the reset');
  assert.equal(store.getRun(run.id)?.slotTeardownSkipped, undefined);
});
