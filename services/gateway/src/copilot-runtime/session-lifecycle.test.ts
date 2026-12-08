import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { GatewayMethodError } from '../core/index.js';

import { CopilotRuntimeController } from './controller.js';
import { COPILOT_TMUX_SESSION } from './launcher.js';
import { CopilotRuntimeStore } from './session-store.js';
import {
  FakeCopilotNative,
  FakeCopilotTmux,
  testCheckout,
  testController,
  testWorkload,
} from './test-helpers.js';

test('first start creates one canonical runner and later starts reuse it across conversations', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-lifecycle-'));
  const { controller, native } = testController({ home, checkout: process.cwd() });
  const first = await controller.start({ runner: 'cursor', model: 'test-model' });
  const second = await controller.start({ mode: 'reconnect' });
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.session.runtimeId, first.session.runtimeId);
  assert.equal(second.session.nativeSession?.sessionId, first.session.nativeSession?.sessionId);
  assert.equal(native.launches, 1);
  assert.equal(native.sends.size, 1, 'Reopening does not replay the bootstrap');
  await controller.stop({ reason: 'test-complete' });
});

test('restart reconciliation reattaches the exact persisted canonical target', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-reconcile-'));
  const native = new FakeCopilotNative();
  const first = testController({ home, checkout: process.cwd(), native }).controller;
  const started = await first.start({ runner: 'cursor', model: 'test-model' });
  await first.dispose();
  const restarted = testController({ home, checkout: process.cwd(), native }).controller;
  await restarted.initialize();
  const status = await restarted.status();
  assert.equal(status.session.status, 'running');
  assert.equal(status.session.runtimeId, started.session.runtimeId);
  assert.equal(status.session.nativeSession?.sessionId, started.session.nativeSession?.sessionId);
  assert.equal(native.launches, 1);
  await restarted.stop({ reason: 'restart-test-complete' });
});

test('ambiguous restart reconciliation fails closed', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-ambiguous-'));
  const tmux = new FakeCopilotTmux();
  tmux.sessions.add(COPILOT_TMUX_SESSION);
  tmux.sessions.add(`${COPILOT_TMUX_SESSION}-orphan`);
  const controller = new CopilotRuntimeController({
    store: new CopilotRuntimeStore(home),
    observeCheckout: async () => async () => {},
    tmux,
    checkout: process.cwd(),
    inspectCheckout: async () => ({
      path: process.cwd(),
      branch: 'feat/test',
      head: 'abc',
      dirtyFileCount: 0,
      dirtyPaths: [],
    }),
    workload: testWorkload,
  });
  await controller.initialize();
  assert.equal((await controller.status()).session.status, 'ambiguous');
  await assert.rejects(() => controller.start(), /legacy Co-Pilot terminal/);
  assert.equal(tmux.killCount, 0);
});

test('stop records an explicit terminal reason', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-stop-'));
  const { controller } = testController({ home, checkout: process.cwd() });
  await controller.start({ runner: 'cursor', model: 'test-model' });
  const stopped = await controller.stop({ reason: 'operator-requested' });
  assert.equal(stopped.session.status, 'stopped');
  assert.equal(stopped.session.terminalReason, 'operator-requested');
});

test('status throttles passive native metadata reads', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-status-throttle-'));
  let nowMs = Date.parse('2026-08-14T00:00:00Z');
  const { controller, native } = testController({
    home,
    checkout: process.cwd(),
    now: () => new Date(nowMs),
  });
  await controller.start({ runner: 'cursor', model: 'test-model' });
  const afterStart = native.inspections;
  await controller.status();
  await controller.status();
  assert.equal(native.inspections, afterStart);
  nowMs += 5_001;
  await controller.status();
  assert.equal(native.inspections, afterStart + 1);
  await controller.stop({ reason: 'status-throttle-test' });
});

test('native launch stays starting until its structured bootstrap acceptance is confirmed', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-bootstrap-state-'));
  const native = new FakeCopilotNative();
  let release!: () => void;
  const delivery = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sending!: () => void;
  const entered = new Promise<void>((resolve) => {
    sending = resolve;
  });
  native.beforeSend = async () => {
    sending();
    await delivery;
  };
  const { controller } = testController({ home, checkout: process.cwd(), native });
  const start = controller.start({ runner: 'claude', model: 'opus' });
  await entered;
  assert.equal(controller.currentSession()?.status, 'starting');
  release();
  assert.equal((await start).session.status, 'running');
  await controller.stop();
});

test('Copilot effort persists without relabelling or replacing a live conversation', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-effort-config-'));
  const { controller, native } = testController({ home, checkout: process.cwd() });
  const fresh = await controller.status();
  assert.equal(fresh.session.runner, 'codex');
  assert.equal(fresh.session.model, 'gpt-6.2-sol');
  assert.equal(fresh.session.effort, 'low');
  await controller.configure({ runner: 'codex', model: 'gpt-5.6-sol', effort: 'medium' });
  const started = await controller.start();
  assert.equal(started.session.model, 'gpt-5.6-sol');
  assert.equal(started.session.effort, 'medium');
  await assert.rejects(controller.configure({ effort: 'low' }), /Stop the Co-Pilot runtime/);
  const reused = await controller.start({ runner: 'codex', model: 'gpt-6-astra', effort: 'low' });
  assert.equal(reused.reused, true);
  assert.equal(reused.session.model, 'gpt-5.6-sol');
  assert.equal(reused.session.effort, 'medium');
  assert.equal(native.launches, 1);
  await controller.dispose();
  const restored = testController({ home, checkout: process.cwd(), native }).controller;
  await restored.initialize();
  assert.equal((await restored.status()).session.effort, 'medium');
  await restored.stop();
  await restored.configure({ model: 'gpt-6-astra', effort: 'low' });
  assert.equal((await restored.start()).session.effort, 'low');
  await restored.stop();
});

test('stopped legacy configuration resolves next-start effort before confirmation', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-legacy-effort-'));
  const first = testController({ home, checkout: process.cwd() }).controller;
  await first.status();
  const store = new CopilotRuntimeStore(home);
  const legacy = (await store.load())!;
  delete legacy.session.effort;
  delete legacy.session.dangerousLaunch.effort;
  legacy.session.model = 'gpt-5.6-sol';
  await store.save(legacy);
  const restored = testController({ home, checkout: process.cwd() }).controller;
  const status = await restored.status();
  assert.equal(status.session.model, 'gpt-5.6-sol');
  assert.equal(status.session.effort, 'low');
  assert.equal(status.session.dangerousLaunch.effort, 'low');
});

test('explicit stop retires a failed pre-ensure reservation before a fresh start', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-unmaterialized-stop-'));
  let fail = true;
  const { controller, native } = testController({
    home,
    checkout: process.cwd(),
    buildBootstrap: async () => {
      if (fail) throw new Error('Bootstrap source unavailable');
      return '# ready';
    },
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await assert.rejects(controller.start(), /Bootstrap source unavailable/);
  const reservation = controller.currentSession()?.nativeSession?.sessionId;
  assert(reservation);
  assert.equal(native.launches, 0);
  assert.equal((await controller.stop()).session.status, 'stopped');
  fail = false;
  const next = await controller.start();
  assert.notEqual(next.session.nativeSession?.sessionId, reservation);
  assert.equal(native.launches, 1);
  await controller.stop();
});

test('stop fences a launch still building its bootstrap and sends no delayed command', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-delayed-stop-'));
  let release!: () => void, entered!: () => void, stopEntered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const building = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const stoppingReached = new Promise<void>((resolve) => {
    stopEntered = resolve;
  });
  const { controller, native } = testController({
    home,
    checkout: process.cwd(),
    buildBootstrap: async () => {
      entered();
      await gate;
      return '# ready';
    },
  });
  t.after(async () => {
    release();
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const start = controller.start();
  await building;
  const stop = controller.stop({}, stopEntered);
  const settled = Promise.allSettled([start, stop]);
  void stop.then(stopEntered, stopEntered);
  await stoppingReached;
  release();
  const result = await settled;
  assert.equal(result[0].status, 'rejected');
  assert.equal(result[1].status, 'fulfilled');
  assert.equal(controller.currentSession()?.status, 'stopped');
  assert.equal(native.launches, 0);
  assert.equal(native.sends.size, 0);
});

test('the durable unacknowledged bootstrap intent remains starting while its launch is in flight', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-intent-starting-'));
  const native = new FakeCopilotNative();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const submitting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  native.beforeSend = async () => {
    const id = native.requests[0].params.sessionId;
    const commandId = 'copilot-bootstrap:' + id;
    native.sends.set(commandId, { commandId, state: 'unknown', submitted: true, accepted: false });
    native.publish();
    entered();
    await gate;
    native.sends.set(commandId, { commandId, state: 'accepted', submitted: true, accepted: true });
  };
  const { controller } = testController({ home, checkout: process.cwd(), native });
  const starting = controller.start();
  const done = Promise.allSettled([starting]);
  t.after(async () => {
    release();
    await done;
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await submitting;
  const deadline = Date.now() + 2000;
  while (controller.currentSession()?.lastDelivery.state !== 'deferred') {
    assert(Date.now() < deadline, 'The metadata observer did not commit the intent');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(controller.currentSession()?.status, 'starting');
  release();
  assert.equal((await starting).session.status, 'running');
  await controller.stop();
});

test('a generic resume of the stopped session cannot create a second co-pilot', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-generic-resume-'));
  const { controller, native } = testController({ home, checkout: process.cwd() });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const started = await controller.start();
  const id = started.session.nativeSession!.sessionId;
  await controller.stop();
  const closed = native.sessions.get(id);
  assert(closed);
  native.sessions.set(id, {
    ...closed,
    state: 'idle',
    generation: 'generic-resume',
    processStopped: false,
  });
  native.publish();
  await assert.rejects(controller.start(), /resumed.*Stop|stop.*resumed/i);
  assert.equal([...native.sessions.values()].filter((info) => info.state !== 'closed').length, 1);
  await controller.stop();
  assert.equal(native.sessions.get(id)?.state, 'closed');
  const fresh = await controller.start();
  assert.notEqual(fresh.session.nativeSession?.sessionId, id);
  await controller.stop();
});

test('a restored stopped singleton with an unavailable host cannot reject gateway initialization', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-stopped-unavailable-'));
  const first = testController({ home, checkout: process.cwd() });
  await first.controller.start();
  await first.controller.stop();
  await first.controller.dispose();
  class UnavailableNative extends FakeCopilotNative {
    override async inspect(): Promise<never> {
      throw Object.assign(new Error('Native host unavailable'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    }
  }
  const native = new UnavailableNative();
  const { controller } = testController({ home, checkout: process.cwd(), native });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await controller.initialize();
  assert.equal(controller.currentSession()?.status, 'failed');
  assert.match(controller.currentSession()?.terminalReason ?? '', /Native host unavailable/);
  await assert.rejects(() => controller.start(), /Native host unavailable/);
  assert.equal(native.launches, 0);
  assert.equal(native.sends.size, 0);
});

test('start and stop take a new checkout snapshot when a checkout write supersedes one', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-superseded-'));
  let superseded = 0;
  const { controller, native } = testController({
    home,
    checkout: process.cwd(),
    // Each superseding write is a commit, so the snapshot really changed and the action retries.
    inspectCheckout: async (checkout) => ({
      ...testCheckout(checkout),
      head: String(superseded).padStart(40, '0'),
    }),
    // Each action's first snapshot is superseded by a write; the next one is current.
    observeCheckout: async () => async () => {
      if (superseded++ % 2 === 0)
        throw new GatewayMethodError(
          'RESOURCE_OBSERVATION_CHANGED',
          'Workspace contents changed during the read',
        );
    },
  });
  const started = await controller.start({ runner: 'cursor', model: 'test-model' });
  assert.equal(started.session.status, 'running');
  assert.equal(native.launches, 1);
  assert.equal((await controller.stop({ reason: 'superseded-test' })).session.status, 'stopped');
  await rm(home, { recursive: true, force: true });
});

test('a write that leaves the checkout snapshot as it was does not fail a status read', async () => {
  // .pr-rules.archive.jsonl, .runs/ and .omx/logs/ are written under the gateway checkout all
  // the time; each write fires the checkout watch without changing branch, head or dirty paths.
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-churn-'));
  const { controller } = testController({
    home,
    checkout: process.cwd(),
    observeCheckout: async () => async () => {
      throw new GatewayMethodError(
        'RESOURCE_OBSERVATION_CHANGED',
        'Workspace contents changed during the read',
      );
    },
  });
  assert.equal((await controller.status()).session.checkout.path, process.cwd());
  await rm(home, { recursive: true, force: true });
});

test('a status read still fails when the dirty paths changed during it', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-churn-new-file-'));
  let reads = 0;
  const { controller } = testController({
    home,
    checkout: process.cwd(),
    // A new untracked file appears between the read and its confirmation.
    inspectCheckout: async (checkout) => {
      const identity = testCheckout(checkout);
      const dirtyPaths = ++reads > 1 ? [...identity.dirtyPaths, 'new.txt'] : identity.dirtyPaths;
      return { ...identity, dirtyPaths, dirtyFileCount: dirtyPaths.length };
    },
    observeCheckout: async () => async () => {
      throw new GatewayMethodError(
        'RESOURCE_OBSERVATION_CHANGED',
        'Workspace contents changed during the read',
      );
    },
  });
  await assert.rejects(() => controller.status(), /changed during the read/);
  await rm(home, { recursive: true, force: true });
});

test('a status read still fails when the branch changed during it, and keeps the new snapshot', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-churn-branch-'));
  let reads = 0;
  const { controller } = testController({
    home,
    checkout: process.cwd(),
    inspectCheckout: async (checkout) => ({
      ...testCheckout(checkout),
      branch: ++reads > 1 ? 'feat/switched' : 'feat/copilot-test',
    }),
    observeCheckout: async () => async () => {
      throw new GatewayMethodError(
        'RESOURCE_OBSERVATION_CHANGED',
        'Workspace contents changed during the read',
      );
    },
  });
  await assert.rejects(() => controller.status(), /changed during the read/);
  assert.equal(controller.currentSession()?.checkout.branch, 'feat/switched');
  const audit = await readFile(path.join(home, 'copilot-runtime', 'audit.jsonl'), 'utf8');
  assert.equal(audit.match(/"checkout-transition"/g)?.length, 1, audit);
  assert.match(audit, /"to":\{"branch":"feat\/switched"/);
  assert.equal(controller.currentSession()?.dangerousLaunch.branch, 'feat/switched');
  await rm(home, { recursive: true, force: true });
});

test('a status read whose watch failed for another reason is not re-inspected', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-churn-unavailable-'));
  let reads = 0;
  const { controller } = testController({
    home,
    checkout: process.cwd(),
    inspectCheckout: async (checkout) => {
      reads += 1;
      return testCheckout(checkout);
    },
    observeCheckout: async () => async () => {
      throw new GatewayMethodError('RESOURCE_OBSERVATION_UNAVAILABLE', 'Workspace source replaced');
    },
  });
  await assert.rejects(() => controller.status(), /Workspace source replaced/);
  assert.equal(reads, 1);
  await rm(home, { recursive: true, force: true });
});

test('an action still fails when every checkout snapshot is superseded', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-superseded-always-'));
  let commits = 0;
  const { controller, native } = testController({
    home,
    checkout: process.cwd(),
    // A commit lands during every read.
    inspectCheckout: async (checkout) => ({
      ...testCheckout(checkout),
      head: String(++commits).padStart(40, '0'),
    }),
    observeCheckout: async () => async () => {
      throw new GatewayMethodError(
        'RESOURCE_OBSERVATION_CHANGED',
        'Workspace contents changed during the read',
      );
    },
  });
  await assert.rejects(
    () => controller.start({ runner: 'cursor', model: 'test-model' }),
    /changed during the read/,
  );
  assert.equal(native.launches, 0);
  await rm(home, { recursive: true, force: true });
});

test('autostart preserves explicit safetyTier separately from manual starts and supports Sparks preset', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-autostart-tier-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  const first = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: async () => ({ reachable: true }),
  }).controller;

  // Bare autostart stays sandboxed until safetyTier is explicitly opted into dangerous.
  const bare = await first.configure({ autostart: true });
  assert.equal(bare.session.autostart, true);
  assert.equal(bare.session.autostartSafetyTier, 'sandboxed');

  // Explicit dangerous opt-in with Sparks preset persists cleanly across restart.
  const configured = await first.configure({
    preset: 'local-sparks-deepseek',
    autostart: true,
    safetyTier: 'dangerous',
  });
  assert.equal(configured.session.autostart, true);
  assert.equal(configured.session.autostartSafetyTier, 'dangerous');
  assert.equal(configured.session.runner, 'pi');
  assert.equal(configured.session.model, 'localsparks/DeepSeek-V4.1-Flash-1017-s1234');
  await first.dispose();

  const restarted = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: async () => ({ reachable: true }),
  }).controller;
  await restarted.initialize();
  for (let i = 0; i < 20 && (await restarted.status()).session.status !== 'running'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const live = await restarted.status();
  assert.equal(live.session.status, 'running');
  assert.equal(live.session.safetyTier, 'dangerous');
  assert.equal(live.session.runner, 'pi');
  assert.equal(live.session.model, 'localsparks/DeepSeek-V4.1-Flash-1017-s1234');
  assert.equal(native.launches, 1);
  await restarted.stop({ reason: 'test-done' });

  // Downgrading autostartSafetyTier to sandboxed prevents subsequent unattended dangerous starts.
  const downgraded = await restarted.configure({ safetyTier: 'sandboxed' });
  assert.equal(downgraded.session.autostartSafetyTier, 'sandboxed');
});

test('stop fences an in-flight provider probe so no native session launches afterward', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-probe-stop-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  let releaseProbe!: () => void;
  let probeStarted!: () => void;
  const entered = new Promise<void>((resolve) => {
    probeStarted = resolve;
  });
  const { controller } = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: async () => {
      probeStarted();
      await new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      return { reachable: true };
    },
  });
  const startPromise = controller.start({ runner: 'cursor', model: 'test-model' });
  await entered;
  await controller.stop({ reason: 'cancelled-during-probe' });
  releaseProbe();
  await assert.rejects(startPromise, /Co-Pilot start was stopped/);
  assert.equal(native.launches, 0);
});

test('autostart with unavailablePolicy=skip stays cleanly stopped when Sparks is offline', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-autostart-skip-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  const first = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: async () => ({ reachable: false, reason: 'Sparks switched to studio' }),
  }).controller;
  await first.configure({
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    autostart: true,
    unavailablePolicy: 'skip',
  });
  await first.dispose();

  const restarted = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: async () => ({ reachable: false, reason: 'Sparks switched to studio' }),
  }).controller;
  await restarted.initialize();
  await new Promise((r) => setTimeout(r, 30));
  const after = await restarted.status();
  assert.equal(after.session.status, 'stopped');
  assert.match(
    after.session.terminalReason ?? '',
    /provider-unavailable: Sparks switched to studio/,
  );
  assert.equal(after.session.providerStatus?.reachable, false);
  assert.equal(native.launches, 0);
});

test('autostart with unavailablePolicy=fallback starts the first reachable fallback and keeps primary configured', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-autostart-fallback-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  const probe = async ({ runner, model }: { runner: string; model: string }) =>
    runner === 'pi' && model.startsWith('localsparks/')
      ? { reachable: false, reason: 'Sparks offline' }
      : { reachable: true };

  const first = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: probe,
  }).controller;
  await first.configure({
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    effort: 'medium',
    autostart: true,
    unavailablePolicy: 'fallback',
    fallbacks: [{ runner: 'codex', model: 'gpt-6-astra', effort: 'low' }],
  });
  await first.dispose();

  const restarted = testController({
    home,
    checkout: process.cwd(),
    native,
    probeProvider: probe,
  }).controller;
  await restarted.initialize();
  for (let i = 0; i < 20 && (await restarted.status()).session.status !== 'running'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const live = await restarted.status();
  assert.equal(live.session.status, 'running');
  assert.equal(live.session.runner, 'pi', 'primary runner remains configured');
  assert.equal(live.session.model, 'localsparks/DeepSeek-V4.1-Flash-1017-s1234');
  assert.equal(live.session.activeFallback?.runner, 'codex');
  assert.equal(live.session.activeFallback?.model, 'gpt-6-astra');
  assert.equal(native.launches, 1);
  const launchedSession = [...native.sessions.values()][0];
  assert.equal(launchedSession?.runner, 'codex');
  assert.equal(launchedSession?.model, 'gpt-6-astra');
  await restarted.stop({ reason: 'fallback-test-done' });
});

test('reconnecting -> stopped host-restart disconnect triggers bounded autostart recovery once and never restarts after explicit stop', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-reconnect-autostart-'));
  let nowMs = Date.parse('2026-12-03T10:00:00.000Z');
  const native = new FakeCopilotNative();
  let hostRestarting = false;
  const baseInspect = native.inspect.bind(native);
  native.inspect = async (owner, id) => {
    if (hostRestarting) {
      throw Object.assign(new Error('Native host unavailable; restarting'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    }
    return baseInspect(owner, id);
  };

  const first = testController({
    home,
    checkout: process.cwd(),
    native,
    now: () => new Date(nowMs),
    autoRecoveryBackoffMs: [0, 0],
  }).controller;
  await first.configure({ autostart: true });
  const initial = await first.start({ runner: 'cursor', model: 'test-model' });
  const firstSessionId = initial.session.nativeSession!.sessionId;
  await first.dispose();

  // Simulate gateway boot while native host is momentarily restarting -> reconcile sees 'reconnecting'.
  hostRestarting = true;
  const restarted = testController({
    home,
    checkout: process.cwd(),
    native,
    now: () => new Date(nowMs),
    autoRecoveryBackoffMs: [0, 0],
  }).controller;
  t.after(async () => {
    await restarted.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await restarted.initialize();
  assert.equal(restarted.currentSession()?.status, 'reconnecting');
  assert.equal(native.launches, 1, 'boot does not launch while host is reconnecting');

  // Seconds later, native host finishes restart and reports old session closed ('Native host stopped').
  nowMs += 3_000;
  hostRestarting = false;
  const oldInfo = native.sessions.get(firstSessionId)!;
  native.sessions.set(firstSessionId, {
    ...oldInfo,
    state: 'closed',
    processStopped: true,
    recovery: 'Native host stopped',
  });
  native.publish();

  const deadline = Date.now() + 2_000;
  while (
    restarted.currentSession()?.status !== 'running' ||
    restarted.currentSession()?.nativeSession?.sessionId === firstSessionId
  ) {
    assert(Date.now() < deadline, 'reconnecting -> stopped did not trigger autostart recovery');
    await new Promise((r) => setTimeout(r, 10));
  }
  const recoveredId = restarted.currentSession()!.nativeSession!.sessionId;
  assert.notEqual(recoveredId, firstSessionId);
  assert.equal(native.launches, 2, 'exactly one replacement session launched');

  // Explicit operator copilot.stop() MUST NEVER auto-restart even when watchNative fires later.
  await restarted.stop({ reason: 'operator-requested' });
  assert.equal(restarted.currentSession()?.status, 'stopped');
  native.publish();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(restarted.currentSession()?.status, 'stopped');
  assert.equal(native.launches, 2, 'explicit stop never triggers auto-recovery');
});

test('reconnecting -> stopped auto-recovery is loop-safe and stops retrying after max recoveries in window', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-reconnect-loop-guard-'));
  let nowMs = Date.parse('2026-12-03T11:00:00.000Z');
  const native = new FakeCopilotNative();
  let hostDown = false;
  const baseInspect = native.inspect.bind(native);
  native.inspect = async (owner, id) => {
    if (hostDown) {
      throw Object.assign(new Error('Native host restarting'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    }
    return baseInspect(owner, id);
  };

  const { controller } = testController({
    home,
    checkout: process.cwd(),
    native,
    now: () => new Date(nowMs),
    autoRecoveryBackoffMs: [0, 0],
  });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await controller.configure({ autostart: true });
  await controller.start({ runner: 'cursor', model: 'test-model' });
  assert.equal(native.launches, 1);

  const simulateDisconnect = async () => {
    const activeId = controller.currentSession()!.nativeSession!.sessionId;
    // Step 1: host temporarily unreachable -> reconnecting
    hostDown = true;
    native.publish();
    const waitReconnecting = Date.now() + 2_000;
    while (controller.currentSession()?.status !== 'reconnecting') {
      assert(Date.now() < waitReconnecting, 'expected reconnecting status');
      await new Promise((r) => setTimeout(r, 5));
    }
    // Step 2: host returns with session closed -> reconnecting -> stopped
    hostDown = false;
    const info = native.sessions.get(activeId)!;
    native.sessions.set(activeId, {
      ...info,
      state: 'closed',
      processStopped: true,
      recovery: 'Native host stopped',
    });
    native.publish();
  };

  // Recovery #1 succeeds.
  nowMs += 10_000;
  await simulateDisconnect();
  const wait1 = Date.now() + 2_000;
  while (
    native.launches < 2 ||
    controller.currentSession()?.status !== 'running' ||
    controller.currentSession()?.workload.totals.copilot !== 1
  ) {
    assert(Date.now() < wait1, 'first auto-recovery should succeed');
    await new Promise((r) => setTimeout(r, 10));
  }

  // Recovery #2 succeeds within the 5-minute window.
  nowMs += 10_000;
  await simulateDisconnect();
  const wait2 = Date.now() + 2_000;
  while (
    native.launches < 3 ||
    controller.currentSession()?.status !== 'running' ||
    controller.currentSession()?.workload.totals.copilot !== 1
  ) {
    assert(Date.now() < wait2, 'second auto-recovery should succeed');
    await new Promise((r) => setTimeout(r, 10));
  }

  // Recovery #3 within the same 5-minute window is refused to prevent infinite restart loops.
  nowMs += 10_000;
  await simulateDisconnect();
  const wait3 = Date.now() + 2_000;
  while (controller.currentSession()?.status !== 'stopped') {
    assert(Date.now() < wait3, 'third disconnect should settle at stopped');
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(native.launches, 3, 'loop guard caps recoveries at 2 within 5 minutes');
  assert.equal(controller.currentSession()?.status, 'stopped');

  const audit = await readFile(path.join(home, 'copilot-runtime', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"action":"auto-recovery".*"skipped":true/);
});

test('copilot.start({ mode: "resume" }) resumes a host-refreshed closed Co-Pilot in place preserving its UUID and history', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-mode-resume-'));
  const { controller, native } = testController({ home, checkout: process.cwd() });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const started = await controller.start();
  const id = started.session.nativeSession!.sessionId;
  const sendsBefore = native.sentCommands.length;

  // Simulate a stale native host refresh that closed the idle Co-Pilot session.
  const current = native.sessions.get(id)!;
  native.sessions.set(id, {
    ...current,
    state: 'closed',
    processStopped: true,
    recovery: 'Native host refreshed while idle. Resume to continue this session.',
  });
  native.publish();
  const deadline = Date.now() + 2_000;
  while (controller.currentSession()?.status !== 'stopped') {
    assert(Date.now() < deadline, 'controller did not settle stopped after host refresh');
    await new Promise((r) => setTimeout(r, 5));
  }

  // Operator explicitly resumes Co-Pilot -> keeps same UUID, does not replay bootstrap, clears stoppedNativeSessionId.
  const resumed = await controller.start({ mode: 'resume' });
  assert.equal(resumed.session.status, 'running');
  assert.equal(resumed.session.nativeSession?.sessionId, id);
  assert.equal(resumed.nativeSession?.id, id);
  assert.equal(resumed.nativeSession?.state, 'idle');
  assert.equal(resumed.reused, true);
  assert.equal(resumed.reconnected, true);
  assert.equal(native.sentCommands.length, sendsBefore, 'resume must not replay bootstrap prompt');

  // Subsequent status/reconcile keeps Co-Pilot running (never trips retiredNativeResumed).
  const status = await controller.status();
  assert.equal(status.session.status, 'running');
  assert.equal(status.session.terminalReason, undefined);
  assert.equal(status.session.nativeSession?.sessionId, id);
  await controller.stop();
});

test('onNativeSessionRehydrated adopts a host-refresh re-hydrated Co-Pilot session and ignores operator-stopped sessions', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-rehydrated-'));
  const { controller, native } = testController({ home, checkout: process.cwd() });
  t.after(async () => {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const started = await controller.start();
  const id = started.session.nativeSession!.sessionId;

  // Simulate reconcile observing the brief closed state during gateway startup refresh.
  const current = native.sessions.get(id)!;
  native.sessions.set(id, {
    ...current,
    state: 'closed',
    processStopped: true,
    recovery: 'Native host refreshed while idle. Resume to continue this session.',
  });
  native.publish();
  const waitStopped = Date.now() + 2_000;
  while (controller.currentSession()?.status !== 'stopped') {
    assert(Date.now() < waitStopped, 'controller did not observe closed state');
    await new Promise((r) => setTimeout(r, 5));
  }

  // Startup refresh finishes re-hydrating the session and notifies the controller.
  const rehydrated = await native.create(current.ownerPrincipalId, {
    runner: current.runner,
    cwd: current.cwd,
    resumeSessionId: current.nativeSessionId,
  });
  await controller.onNativeSessionRehydrated(rehydrated);
  assert.equal(controller.currentSession()?.status, 'running');
  assert.equal(controller.currentSession()?.terminalReason, undefined);
  assert.equal((await controller.status()).session.status, 'running');

  // Explicit operator stop must NOT be overridden by a rehydration callback.
  await controller.stop();
  assert.equal(controller.currentSession()?.status, 'stopped');
  await controller.onNativeSessionRehydrated(rehydrated);
  assert.equal(controller.currentSession()?.status, 'stopped');
});
