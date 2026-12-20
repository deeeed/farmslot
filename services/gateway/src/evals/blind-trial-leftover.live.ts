// A blind trial's capsule removes origin, sets protocol.allow=never and marks the slot repo
// with farmslot.blindRun. Git runs for real against a temp repo isolated by the real
// blind-git.py; the slot row and run store live in memory.
// Run from services/gateway: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --experimental-test-module-mocks --test src/evals/blind-trial-leftover.live.ts
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

import type { AgentContext } from '@farmslot/protocol';

import {
  assertRestored,
  config,
  fx,
  git,
  isolatedTrial,
  resetFixture,
  SLOT_ID,
  vars,
} from './blind-trial-leftover.test-support.js';

const { restoreFinishedBlindTrialGit } = await import('./blind-trial.js');
const { restoreLeftoverBlindTrialGit, restoreLeftoverBlindTrialGitBeforeReset } =
  await import('./blind-trial-leftover.js');

beforeEach(resetFixture);

test('a cancelled trial restores origin, protocol.allow and staged work, and clears its marker', async () => {
  const { upstream, candidate } = isolatedTrial('cancel', 'trial-cancel', 'cancelled');
  // A blob staged and then edited again lives only in the store the restore deletes.
  writeFileSync(path.join(fx.repo, 'value.txt'), 'staged\n');
  git('add', 'value.txt');
  const staged = git('rev-parse', ':value.txt');
  writeFileSync(path.join(fx.repo, 'value.txt'), 'edited after staging\n');
  fx.slotRow = {
    ...fx.slotRow,
    lifecycle: 'busy',
    phase: 'releasing',
    current_run_id: 'trial-cancel',
  };
  assert.equal(await restoreFinishedBlindTrialGit(fx.runs.get('trial-cancel')!), null);
  assertRestored(upstream, candidate);
  assert.equal(git('rev-parse', ':value.txt'), staged, 'the index still stages it');
  assert.equal(git('cat-file', 'blob', staged), 'staged');
  // Idempotent: a second terminal cleanup is a no-op on the restored journal.
  assert.equal(await restoreFinishedBlindTrialGit(fx.runs.get('trial-cancel')!), null);
  assertRestored(upstream, candidate);
});

test('a live agent process keeps an ended trial isolated', async () => {
  isolatedTrial('live', 'trial-live', 'cancelled');
  const run = fx.runs.get('trial-live')!;
  const worker: AgentContext = {
    id: 'worker',
    role: 'dev',
    label: 'Worker',
    status: 'complete',
    slotId: SLOT_ID,
    runId: run.id,
    target: { session: 'renamed', window: 'dev', paneId: '%9', target: 'renamed:dev' },
  };
  fx.runs.set(run.id, { ...run, agentContexts: [worker] });
  for (const state of ['present', 'unknown'] as const) {
    fx.liveAgent = state;
    await assert.rejects(
      restoreLeftoverBlindTrialGit(vars(), async () => {}),
      /until its agent process is confirmed stopped/,
    );
    assert.equal(config('farmslot.blindRun'), 'trial-live');
    assert.deepEqual(fx.probedPanes, ['%9'], 'the recorded pane is probed whatever its session');
  }
});

test('a native worker whose stop is unconfirmed keeps an ended trial isolated', async () => {
  const { upstream, candidate } = isolatedTrial('native', 'trial-native', 'cancelled');
  const run = fx.runs.get('trial-native')!;
  const worker = (closedAt?: string): AgentContext => ({
    id: 'worker',
    role: 'dev',
    label: 'Worker',
    status: 'complete',
    slotId: SLOT_ID,
    runId: run.id,
    nativeSession: {
      sessionId: 'session',
      executionNodeId: 'local',
      ownerPrincipalId: 'owner',
      leaseId: 'lease',
      commandId: 'command',
      ...(closedAt ? { closedAt } : {}),
    },
  });
  fx.runs.set(run.id, { ...run, agentContexts: [worker()] });
  await assert.rejects(
    restoreLeftoverBlindTrialGit(vars(), async () => {}),
    /until its native worker is confirmed stopped/,
  );
  assert.equal(config('farmslot.blindRun'), run.id);
  fx.runs.set(run.id, { ...run, agentContexts: [worker('2026-12-20T00:00:00.000Z')] });
  assert.equal(await restoreLeftoverBlindTrialGit(vars(), async () => {}), run.id);
  assertRestored(upstream, candidate);
});

test('recovery heals a leftover marker of an ended trial on a free slot', async () => {
  const { upstream, candidate } = isolatedTrial('leftover', 'trial-ended', 'cancelled');
  let fenceChecks = 0;
  const fence = async () => {
    fenceChecks++;
  };
  assert.equal(await restoreLeftoverBlindTrialGit(vars(), fence), 'trial-ended');
  assert.ok(fenceChecks > 0, 'the restore ran under the caller fence');
  assertRestored(upstream, candidate);
  assert.equal(await restoreLeftoverBlindTrialGit(vars(), fence), null, 'nothing left');
});

test('an active trial is never touched, and its marker is no clean slot', async () => {
  isolatedTrial('active', 'trial-active', 'monitoring');
  await assert.rejects(
    restoreLeftoverBlindTrialGit(vars(), async () => {
      throw new Error('must not restore');
    }),
    /isolated for blind trial trial-active, which has not ended \(monitoring\)/,
  );
  assert.equal(config('farmslot.blindRun'), 'trial-active');
  assert.equal(config('protocol.allow'), 'never');
  assert.equal(config('remote.origin.url'), null);
});

test('a marker without a run record is refused, not guessed', async () => {
  isolatedTrial('orphan', 'trial-orphan', 'cancelled');
  fx.runs.clear();
  await assert.rejects(
    restoreLeftoverBlindTrialGit(vars(), async () => {}),
    /isolated for blind trial trial-orphan, which has no restorable run record/,
  );
  assert.equal(config('farmslot.blindRun'), 'trial-orphan');
});

test("a done trial's terminal cleanup restores its Git like a cancel", async () => {
  const { upstream, candidate } = isolatedTrial('done', 'trial-done', 'done');
  fx.slotRow = { ...fx.slotRow, lifecycle: 'busy', phase: 'working', current_run_id: 'trial-done' };
  assert.equal(await restoreFinishedBlindTrialGit(fx.runs.get('trial-done')!), null);
  assertRestored(upstream, candidate);
});

test("a reset that skipped a done trial's release restores its Git first", async () => {
  const { upstream, candidate } = isolatedTrial('reset', 'trial-reset', 'done');
  fx.slotRow = {
    ...fx.slotRow,
    lifecycle: 'busy',
    phase: 'working',
    current_run_id: 'trial-reset',
  };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-reset';
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-reset']),
    true,
  );
  assertRestored(upstream, candidate);
  // A slot whose owner changed is refused, and a run-less marker is never guessed.
  isolatedTrial('reset-moved', 'trial-moved', 'done');
  fx.slotRow = { ...fx.slotRow, current_run_id: 'successor' };
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-reset']),
    false,
  );
  assert.equal(config('farmslot.blindRun'), 'trial-moved');
  fx.runs.clear();
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, () => true, []), false);
  assert.equal(config('farmslot.blindRun'), 'trial-moved');
});

test("a blocked worker's reset restores its trial Git only when the reset releases it", async () => {
  const { upstream, candidate } = isolatedTrial('blocked', 'trial-blocked', 'blocked');
  fx.slotRow = {
    ...fx.slotRow,
    lifecycle: 'busy',
    phase: 'releasing',
    current_run_id: 'trial-blocked',
  };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-blocked';
  // Not ended and not released by this caller: the slot stays out of dispatch.
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), false);
  assert.equal(config('farmslot.blindRun'), 'trial-blocked');
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-blocked']),
    true,
  );
  assertRestored(upstream, candidate);
});
