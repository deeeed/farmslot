import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  type CopilotRuntimeSession,
  DEFAULT_COPILOT_HYGIENE_POLICY,
  Events,
  MAX_COPILOT_HANDOVER_BYTES,
} from '@farmslot/protocol';

import { buildLiveCopilotBootstrapBrief } from './bootstrap-brief.js';
import {
  buildCopilotHandoverMarkdown,
  formatCopilotHandoverForBootstrap,
  readCopilotHandover,
  writeCopilotHandover,
} from './handover.js';
import { CopilotRuntimeStore } from './session-store.js';
import { FakeCopilotNative, testCheckout, testController } from './test-helpers.js';

function withLiveBootstrap(home: string) {
  const store = new CopilotRuntimeStore(home);
  return async ({
    runtime,
    checkout,
    includeHandover,
  }: {
    runtime: { runner: string; model: string; safetyTier: string };
    checkout: ReturnType<typeof testCheckout>;
    includeHandover?: boolean;
  }) =>
    buildLiveCopilotBootstrapBrief({
      runtime,
      checkout,
      store,
      includeHandover,
      loadSavedMemory: async () => '',
      loadProjects: async () => [],
    });
}

test('hygiene policy exposes defaults, allows live configure updates, and rejects invalid thresholds', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-hygiene-config-'));
  const { controller } = testController({ home, checkout: home });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const initial = await controller.status();
  assert.equal(initial.session.autoRollover, DEFAULT_COPILOT_HYGIENE_POLICY.autoRollover);
  assert.equal(
    initial.session.rolloverContextPercent,
    DEFAULT_COPILOT_HYGIENE_POLICY.rolloverContextPercent,
  );
  assert.equal(
    initial.session.hardContextPercent,
    DEFAULT_COPILOT_HYGIENE_POLICY.hardContextPercent,
  );
  assert.equal(
    initial.session.maxSessionAgeHours,
    DEFAULT_COPILOT_HYGIENE_POLICY.maxSessionAgeHours,
  );
  assert.equal(
    initial.session.idleMinutesBeforeRollover,
    DEFAULT_COPILOT_HYGIENE_POLICY.idleMinutesBeforeRollover,
  );

  // Start Co-Pilot and verify hygiene settings can be updated live without stopping.
  await controller.start({ runner: 'cursor', model: 'test-model' });
  const updated = await controller.configure({
    autoRollover: false,
    rolloverContextPercent: 60,
    hardContextPercent: 85,
    maxSessionAgeHours: 12,
    idleMinutesBeforeRollover: 10,
  });
  assert.equal(updated.session.autoRollover, false);
  assert.equal(updated.session.rolloverContextPercent, 60);
  assert.equal(updated.session.hardContextPercent, 85);
  assert.equal(updated.session.maxSessionAgeHours, 12);
  assert.equal(updated.session.idleMinutesBeforeRollover, 10);

  // Validation rejects soft >= hard or out-of-range values.
  await assert.rejects(
    () => controller.configure({ rolloverContextPercent: 85, hardContextPercent: 85 }),
    /must be less than hardContextPercent/,
  );
  await assert.rejects(
    () => controller.configure({ maxSessionAgeHours: 0 }),
    /maxSessionAgeHours must be a finite number/,
  );
  await assert.rejects(
    () => controller.configure({ idleMinutesBeforeRollover: 0 }),
    /idleMinutesBeforeRollover must be a finite number/,
  );

  await controller.stop({ reason: 'config-test-done' });
});

test('idle rollover triggers at soft context threshold (>=65%) ONLY when idle >= 15m and no turn is active', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-idle-soft-rollover-'));
  let nowMs = Date.parse('2026-12-03T08:00:00.000Z');
  const native = new FakeCopilotNative();
  const emitted: Array<{ event: string; session?: CopilotRuntimeSession }> = [];
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    emit: (event, payload) => {
      emitted.push({
        event,
        session: (payload as { session?: CopilotRuntimeSession } | undefined)?.session,
      });
    },
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  const firstId = started.session.nativeSession!.sessionId;

  // Record user topic, assistant summary, open checklist, touched file, and 68% context fill.
  nowMs += 2 * 60_000;
  const activityIso = new Date(nowMs).toISOString();
  native.appendEvent(firstId, {
    at: activityIso,
    type: 'command.submitted',
    commandId: 'cmd-1',
    text: 'Investigate worker-host slot-2 CI flake with token sk-1234567890abcdef',
  });
  native.appendEvent(firstId, {
    at: activityIso,
    type: 'text.delta',
    commandId: 'cmd-1',
    turnId: 'turn-1',
    text: 'Found stale lockfile on worker-host slot-2; next step is re-running canary verification.',
  });
  native.appendEvent(firstId, {
    at: activityIso,
    type: 'plan.updated',
    plan: {
      kind: 'checklist',
      steps: [
        { text: 'Inspect slot-2 logs', status: 'completed' },
        { text: 'Verify canary build on worker-host', status: 'pending' },
      ],
    },
  });
  native.appendEvent(firstId, {
    at: activityIso,
    type: 'turn.changes',
    changes: {
      files: [{ path: 'services/gateway/src/copilot-runtime/controller.ts', status: 'modified' }],
    },
  });
  native.appendEvent(firstId, {
    at: activityIso,
    type: 'turn.completed',
    commandId: 'cmd-1',
    status: 'completed',
    usage: { context: { used: 136_000, size: 200_000 } }, // 68%
  });

  // 1) Idle only 10 minutes (< 15m) -> must NOT roll over.
  nowMs += 10 * 60_000;
  assert.deepEqual(await controller.checkSessionHygiene(), { action: 'none' });
  assert.equal(controller.currentSession()?.nativeSession?.sessionId, firstId);

  // 2) Idle >= 15 minutes, BUT a turn is active ('running') -> must NEVER interrupt active turn!
  nowMs += 6 * 60_000; // 16m idle
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'running' });
  assert.deepEqual(await controller.checkSessionHygiene(), { action: 'none' });
  assert.equal(controller.currentSession()?.nativeSession?.sessionId, firstId);
  assert.equal(native.sessions.get(firstId)?.state, 'running');

  // 3) Pending operator approval/question -> still active, must NOT roll over!
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'idle' });
  native.pendingRequestsBySession.set(firstId, [
    {
      sessionId: firstId,
      sequence: 99,
      generation: 'process',
      at: activityIso,
      type: 'approval.requested',
      request: { id: 'req-1', title: 'Approve command' },
    },
  ]);
  assert.deepEqual(await controller.checkSessionHygiene(), { action: 'none' });
  assert.equal(controller.currentSession()?.nativeSession?.sessionId, firstId);

  // 4) Idle >= 15 minutes AND no active turn / pending requests -> rolls over cleanly!
  native.pendingRequestsBySession.delete(firstId);
  const rolled = await controller.checkSessionHygiene();
  assert.equal(rolled.action, 'rolled-over');
  assert.match(rolled.reason ?? '', /idle-context-threshold \(68% >= 65%\)/);

  const live = controller.currentSession()!;
  assert.equal(live.status, 'running');
  assert.notEqual(live.nativeSession?.sessionId, firstId);
  assert.equal(live.previousSessionId, firstId);
  assert.ok(live.lastRolledOverAt);
  assert.match(live.rolloverReason ?? '', /idle-context-threshold/);
  assert.equal(native.launches, 2);
  // Old native session was closed cleanly and remains readable in archive.
  assert.equal(native.sessions.get(firstId)?.state, 'closed');
  assert.ok((native.eventsBySession.get(firstId)?.length ?? 0) >= 5);

  // Ephemeral HANDOVER.md was written (0600, redacted, bounded) and injected into bootstrap.md.
  const store = new CopilotRuntimeStore(home);
  const handover = await readCopilotHandover(store);
  assert.match(handover, new RegExp(firstId));
  assert.match(handover, /Investigate worker-host slot-2 CI flake/);
  assert.match(handover, /Found stale lockfile on worker-host slot-2/);
  assert.match(handover, /Verify canary build on worker-host/);
  assert.match(handover, /modified: services\/gateway\/src\/copilot-runtime\/controller\.ts/);
  assert.doesNotMatch(handover, /sk-1234567890abcdef/);
  assert.ok(Buffer.byteLength(handover, 'utf8') <= MAX_COPILOT_HANDOVER_BYTES);
  assert.equal((await stat(store.handoverPath)).mode & 0o777, 0o600);

  const bootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.match(
    bootstrap,
    /## Previous session handover \(active continuity — verify against live RPCs\)/,
  );
  assert.match(bootstrap, /Found stale lockfile on worker-host slot-2/);

  // Runtime updated event was emitted with rollover metadata.
  assert.ok(
    emitted.some(
      (entry) =>
        entry.event === Events.COPILOT_RUNTIME_UPDATED &&
        entry.session?.previousSessionId === firstId &&
        entry.session?.nativeSession?.sessionId === live.nativeSession?.sessionId,
    ),
  );
});

test('idle rollover triggers at max session age (>=24h) only when idle >= 15m and respects autoRollover opt-out', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-idle-age-rollover-'));
  let nowMs = Date.parse('2026-12-03T00:00:00.000Z');
  const native = new FakeCopilotNative();
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  const firstId = started.session.nativeSession!.sessionId;

  // 23 hours later -> not past 24h max age yet.
  nowMs += 23 * 3_600_000;
  assert.deepEqual(await controller.checkSessionHygiene(), { action: 'none' });

  // 25 hours later, with recent activity 5 minutes ago -> must wait for 15m idle.
  nowMs += 2 * 3_600_000;
  native.appendEvent(firstId, {
    at: new Date(nowMs - 5 * 60_000).toISOString(),
    type: 'turn.completed',
    status: 'completed',
    usage: { context: { used: 20_000, size: 200_000 } }, // only 10%
  });
  assert.deepEqual(await controller.checkSessionHygiene(), { action: 'none' });

  // Opt-out via autoRollover: false prevents automatic rollover even when idle >= 15m.
  nowMs += 15 * 60_000;
  await controller.configure({ autoRollover: false });
  assert.deepEqual(await controller.checkSessionHygiene(), { action: 'none' });
  assert.equal(controller.currentSession()?.nativeSession?.sessionId, firstId);

  // Re-enable autoRollover -> immediately rolls over due to max-session-age.
  await controller.configure({ autoRollover: true });
  const result = await controller.checkSessionHygiene();
  assert.equal(result.action, 'rolled-over');
  assert.match(result.reason ?? '', /max-session-age/);
  assert.equal(controller.currentSession()?.previousSessionId, firstId);
  assert.notEqual(controller.currentSession()?.nativeSession?.sessionId, firstId);
});

test('hard context threshold (>=80%) triggers /compact when supported, never interrupts active turn, and rolls over if still high', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-hard-compact-'));
  let nowMs = Date.parse('2026-12-03T12:00:00.000Z');
  const native = new FakeCopilotNative();
  native.supportsContextCompaction = true;
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const started = await controller.start({ runner: 'claude', model: 'sonnet' });
  const firstId = started.session.nativeSession!.sessionId;

  // Turn is active and hits 84% context fill -> deferred, NEVER interrupted!
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'running' });
  native.appendEvent(firstId, {
    at: new Date(nowMs).toISOString(),
    type: 'turn.usage',
    usage: { context: { used: 168_000, size: 200_000 } }, // 84%
  });
  const whileRunning = await controller.checkSessionHygiene();
  assert.equal(whileRunning.action, 'deferred-active-turn');
  assert.equal(native.sentCommands.filter((c) => c.text.startsWith('/compact')).length, 0);
  assert.equal(native.launches, 1);

  // Turn settles to idle (even with 0 minutes idle!) -> triggers /compact once.
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'idle' });
  const afterSettle = await controller.checkSessionHygiene();
  assert.equal(afterSettle.action, 'compacted');
  const compactCommands = native.sentCommands.filter((c) => c.text.startsWith('/compact '));
  assert.equal(compactCommands.length, 1);
  assert.equal(controller.currentSession()?.nativeSession?.sessionId, firstId);
  assert.equal(native.launches, 1, 'compaction keeps the same native session');

  // If context stays >= 80% after compaction was already tried, next check falls back to rollover!
  const fallbackRollover = await controller.checkSessionHygiene();
  assert.equal(fallbackRollover.action, 'rolled-over');
  assert.match(fallbackRollover.reason ?? '', /hard-context-after-compaction/);
  assert.equal(controller.currentSession()?.previousSessionId, firstId);
  assert.equal(native.launches, 2);
});

test('hard context threshold (>=80%) queues post-turn rollover when runner lacks contextCompaction and reacts when turn settles', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-hard-post-turn-'));
  let nowMs = Date.parse('2026-12-03T13:00:00.000Z');
  const native = new FakeCopilotNative();
  native.supportsContextCompaction = false;
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  const firstId = started.session.nativeSession!.sessionId;

  // Active turn reaches 85% -> queued without interrupting.
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'running' });
  native.appendEvent(firstId, {
    at: new Date(nowMs).toISOString(),
    type: 'turn.usage',
    usage: { context: { used: 170_000, size: 200_000 } }, // 85%
  });
  assert.equal((await controller.checkSessionHygiene()).action, 'deferred-active-turn');
  assert.equal(native.launches, 1);

  // Turn completes and watchNative publishes -> reactive post-turn rollover fires immediately (no 15m wait)!
  nowMs += 5_000;
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'idle' });
  native.publish();

  const deadline = Date.now() + 2_000;
  while (
    controller.currentSession()?.nativeSession?.sessionId === firstId ||
    controller.currentSession()?.status !== 'running'
  ) {
    assert(Date.now() < deadline, 'post-turn rollover did not trigger after active turn settled');
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(controller.currentSession()?.previousSessionId, firstId);
  assert.match(controller.currentSession()?.rolloverReason ?? '', /hard-context-threshold/);
  assert.equal(native.launches, 2);
});

test('manual copilot.start({ mode: "rotate" }) blocks active turns, preserves live session on probe failure, and rotates cleanly when idle', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-manual-rotate-'));
  let nowMs = Date.parse('2026-12-03T14:00:00.000Z');
  let providerReachable = true;
  const native = new FakeCopilotNative();
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    probeProvider: async () =>
      providerReachable ? { reachable: true } : { reachable: false, reason: 'Sparks offline' },
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  // Disable automatic rollover to prove manual rotate always works explicitly.
  await controller.configure({ autoRollover: false });
  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  const firstId = started.session.nativeSession!.sessionId;

  // Refuses rotation while a turn is active.
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'running' });
  await assert.rejects(
    () => controller.start({ mode: 'rotate', reason: 'fresh-context' }),
    /Cannot rotate Co-Pilot while a turn is active/,
  );
  assert.equal(native.sessions.get(firstId)?.state, 'running');

  // Refuses rotation without killing running session when provider probe fails.
  native.sessions.set(firstId, { ...native.sessions.get(firstId)!, state: 'idle' });
  providerReachable = false;
  await assert.rejects(
    () => controller.start({ mode: 'rotate', reason: 'fresh-context' }),
    /provider unavailable/,
  );
  assert.equal(native.sessions.get(firstId)?.state, 'idle');
  assert.equal(controller.currentSession()?.status, 'running');

  // Succeeds when idle and provider reachable.
  providerReachable = true;
  nowMs += 60_000;
  const rotated = await controller.start({ mode: 'rotate', reason: 'operator-fresh-context' });
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.reused, false);
  assert.equal(rotated.session.status, 'running');
  assert.equal(rotated.session.previousSessionId, firstId);
  assert.equal(rotated.session.rolloverReason, 'operator-fresh-context');
  assert.notEqual(rotated.session.nativeSession?.sessionId, firstId);
  assert.equal(native.sessions.get(firstId)?.state, 'closed');
});

test('HANDOVER.md overwrites (never appends), bounds to 4096 bytes, redacts secrets, and rejects symlinks', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-handover-store-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  assert.equal(await readCopilotHandover(store), '');

  await writeCopilotHandover(store, '# Handover 1\n- Old topic A\n');
  assert.match(await readCopilotHandover(store), /Old topic A/);

  // Second write overwrites completely rather than appending.
  await writeCopilotHandover(store, '# Handover 2\n- Fresh topic B with ghp_abcdef1234567890\n');
  const second = await readCopilotHandover(store);
  assert.doesNotMatch(second, /Old topic A/);
  assert.match(second, /Fresh topic B/);
  assert.doesNotMatch(second, /ghp_abcdef1234567890/);
  assert.match(second, /\[REDACTED\]/);

  // Strictly bounded to 4096 UTF-8 bytes even with multi-byte text.
  const huge = formatCopilotHandoverForBootstrap('é'.repeat(MAX_COPILOT_HANDOVER_BYTES));
  assert.ok(Buffer.byteLength(huge, 'utf8') <= MAX_COPILOT_HANDOVER_BYTES);

  const built = buildCopilotHandoverMarkdown({
    previousSessionId: 'sess-prev',
    rolledOverAt: '2026-12-03T15:00:00.000Z',
    rolloverReason: 'idle-context-threshold',
    events: [
      {
        sessionId: 'sess-prev',
        sequence: 1,
        generation: 'p1',
        at: '2026-12-03T14:00:00.000Z',
        type: 'command.submitted',
        commandId: 'copilot-bootstrap:sess-prev',
        text: 'Read bootstrap.md (should be skipped)',
      },
      {
        sessionId: 'sess-prev',
        sequence: 2,
        generation: 'p1',
        at: '2026-12-03T14:01:00.000Z',
        type: 'command.submitted',
        commandId: 'cmd-1',
        text: 'Check release gate status',
      },
    ],
  });
  assert.doesNotMatch(built, /Read bootstrap\.md/);
  assert.match(built, /Check release gate status/);

  // Symlinked HANDOVER.md is rejected on read/write and ignored safely during live bootstrap.
  const outside = path.join(home, 'outside.txt');
  await writeFile(outside, 'outside', 'utf8');
  await rm(store.handoverPath, { force: true });
  await symlink(outside, store.handoverPath);
  await assert.rejects(() => readCopilotHandover(store), /symlinked Co-Pilot handover file/);
  await assert.rejects(
    () => writeCopilotHandover(store, '# blocked'),
    /symlinked Co-Pilot handover file/,
  );

  const resilientBrief = await buildLiveCopilotBootstrapBrief({
    runtime: { runner: 'cursor', model: 'test-model', safetyTier: 'sandboxed' },
    checkout: testCheckout(home),
    store,
    loadSavedMemory: async () => '',
    loadProjects: async () => [],
  });
  assert.match(resilientBrief, /## Co-Pilot Soul \(SOUL\.md\)/);
  assert.doesNotMatch(resilientBrief, /## Previous session handover/);
});

test('automatic rollover revalidates dangerous approval against fresh checkout and never escalates stale approval', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-rollover-tier-revalidate-'));
  let nowMs = Date.parse('2026-12-03T16:00:00.000Z');
  let checkoutState = testCheckout(home);
  const native = new FakeCopilotNative();
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    inspectCheckout: async () => ({ ...checkoutState }),
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  // Start manually in dangerous mode while autostartSafetyTier remains sandboxed.
  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'sandboxed',
  });
  const started = await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  assert.equal(started.session.safetyTier, 'dangerous');
  const firstId = started.session.nativeSession!.sessionId;

  // Checkout HEAD moves before idle rollover -> stale dangerous approval must NOT be reused!
  checkoutState = {
    ...checkoutState,
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  };
  native.appendEvent(firstId, {
    at: new Date(nowMs).toISOString(),
    type: 'turn.completed',
    status: 'completed',
    usage: { context: { used: 180_000, size: 200_000 } }, // 90%
  });
  nowMs += 20 * 60_000;
  const rolled = await controller.checkSessionHygiene();
  assert.equal(rolled.action, 'rolled-over');
  assert.equal(controller.currentSession()?.safetyTier, 'sandboxed');
  assert.equal(native.requests[1]?.params.approvalMode, 'ask');
});

test('atomic ifIdle close aborts rollover when input arrives mid-handover and rotating a stopped session reads archived continuity', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-rollover-busy-and-archive-'));
  let nowMs = Date.parse('2026-12-03T17:00:00.000Z');
  const native = new FakeCopilotNative();
  const { controller } = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs),
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  const firstId = started.session.nativeSession!.sessionId;
  native.appendEvent(firstId, {
    at: new Date(nowMs).toISOString(),
    type: 'command.submitted',
    commandId: 'cmd-archive-1',
    text: 'Track release readiness on PR 2700',
  });

  // Simulate a prompt arriving right at native close (atomic ifIdle guard returns NATIVE_SESSION_BUSY).
  const realClose = native.close.bind(native);
  let injectBusyOnce = true;
  native.close = async (owner, id, options) => {
    if (injectBusyOnce && options?.ifIdle) {
      injectBusyOnce = false;
      throw Object.assign(
        new Error('Cannot close native session while a turn, request, or queued input is active'),
        { code: 'NATIVE_SESSION_BUSY' },
      );
    }
    return realClose(owner, id, options);
  };

  await assert.rejects(
    () => controller.start({ mode: 'rotate', reason: 'raced-rotate' }),
    /Cannot rotate Co-Pilot while a turn is active/,
  );
  assert.equal(native.sessions.get(firstId)?.state, 'idle');
  assert.equal(controller.currentSession()?.nativeSession?.sessionId, firstId);
  assert.equal((await new CopilotRuntimeStore(home).load())?.pendingRollover, undefined);

  // Stop, dispose, recreate controller (empty in-memory cache), and manually rotate the stopped session.
  await controller.stop({ reason: 'before-restart' });
  await controller.dispose();

  const restarted = testController({
    home,
    checkout: home,
    native,
    now: () => new Date(nowMs + 60_000),
    buildBootstrap: withLiveBootstrap(home),
  }).controller;
  t.after(async () => {
    await restarted.dispose();
  });
  const rotated = await restarted.start({ mode: 'rotate', reason: 'post-stop-rotate' });
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.session.previousSessionId, firstId);
  const handover = await readCopilotHandover(new CopilotRuntimeStore(home));
  assert.match(handover, /Track release readiness on PR 2700/);
});

test('crash-recoverable pendingRollover finishes admitted rollover on startup even with autostart disabled', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-rollover-crash-resume-'));
  const native = new FakeCopilotNative();
  const { controller } = testController({
    home,
    checkout: home,
    native,
    buildBootstrap: withLiveBootstrap(home),
  });
  await controller.configure({ autostart: false });
  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  const firstId = started.session.nativeSession!.sessionId;
  await controller.dispose();

  // Simulate crash right after closing old session with pendingRollover persisted.
  const oldInfo = native.sessions.get(firstId)!;
  native.sessions.set(firstId, { ...oldInfo, state: 'closed', processStopped: true });
  const store = new CopilotRuntimeStore(home);
  const persisted = (await store.load())!;
  persisted.stoppedNativeSessionId = firstId;
  persisted.pendingRollover = {
    fromSessionId: firstId,
    successorSessionId: '11111111-1111-4111-8111-111111111111',
    reason: 'idle-context-threshold',
    rolledOverAt: '2026-12-03T18:00:00.000Z',
    safetyTier: 'sandboxed',
    automatic: true,
  };
  persisted.session.status = 'stopped';
  await store.save(persisted);

  const resumed = testController({
    home,
    checkout: home,
    native,
    buildBootstrap: withLiveBootstrap(home),
  }).controller;
  t.after(async () => {
    await resumed.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await resumed.initialize();

  const deadline = Date.now() + 2_000;
  while (
    resumed.currentSession()?.status !== 'running' ||
    resumed.currentSession()?.nativeSession?.sessionId !== '11111111-1111-4111-8111-111111111111' ||
    resumed.currentSession()?.workload.totals.copilot !== 1
  ) {
    assert(Date.now() < deadline, 'interrupted pendingRollover did not finish on startup');
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(resumed.currentSession()?.previousSessionId, firstId);
  assert.equal(resumed.currentSession()?.rolloverReason, 'idle-context-threshold');
  assert.equal((await store.load())?.pendingRollover, undefined);
});

test('buildCopilotHandoverMarkdown redacts secrets before truncating long excerpts', () => {
  const longPrefix = 'A'.repeat(155);
  const built = buildCopilotHandoverMarkdown({
    previousSessionId: 'sess-redact',
    rolledOverAt: '2026-12-03T18:30:00.000Z',
    rolloverReason: 'operator-requested',
    events: [
      {
        sessionId: 'sess-redact',
        sequence: 1,
        generation: 'p1',
        at: '2026-12-03T18:20:00.000Z',
        type: 'command.submitted',
        commandId: 'cmd-1',
        text: `${longPrefix} API_TOKEN="supersecretvalue9876543210"`,
      },
    ],
  });
  assert.doesNotMatch(built, /supersecretvalue/);
  assert.match(built, /\[REDACTED\]/);

  // Partial reply tails whose start was evicted from the ring buffer are excluded cleanly.
  const truncatedReply = buildCopilotHandoverMarkdown({
    previousSessionId: 'sess-trunc',
    rolledOverAt: '2026-12-03T18:35:00.000Z',
    rolloverReason: 'operator-requested',
    eventsTruncated: true,
    events: [
      {
        sessionId: 'sess-trunc',
        sequence: 201,
        generation: 'p1',
        at: '2026-12-03T18:31:00.000Z',
        type: 'text.delta',
        turnId: 'evicted-turn',
        text: 'MIIEowIBAAKCAQEATruncatedKeyTailWithoutHeader',
      },
    ],
  });
  assert.doesNotMatch(truncatedReply, /TruncatedKeyTailWithoutHeader/);
});

test('HANDOVER.md is bound to the admitted rotation successor and never leaks into ordinary starts after stop', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-handover-binding-'));
  const native = new FakeCopilotNative();
  const store = new CopilotRuntimeStore(home);
  const { controller } = testController({
    home,
    checkout: home,
    native,
    buildBootstrap: withLiveBootstrap(home),
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  // Pre-seed a stale HANDOVER.md on disk (e.g. from an earlier aborted rotation or prior owner).
  await writeCopilotHandover(store, '# Previous Session Handover\n- Stale secret-free topic Z\n');

  // Ordinary start (not a committed rotation) MUST NOT inject the unbound HANDOVER.md.
  await controller.start({ runner: 'cursor', model: 'test-model' });
  const ordinaryBootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.doesNotMatch(ordinaryBootstrap, /Stale secret-free topic Z/);
  assert.doesNotMatch(ordinaryBootstrap, /## Previous session handover/);
  await controller.stop({ reason: 'binding-test-done' });
});
