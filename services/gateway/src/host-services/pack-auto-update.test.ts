// Real-process zero-mock tests for gateway idle pack auto-update, maintenance guard,
// ESRCH termination wait, restart adoption, status/doctor RPC, layout invariance, and pack schema.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import WebSocket from 'ws';

import * as proto from '@farmslot/protocol';
import { currentFarmPaths, forgetFarmInstanceMarkers } from '@farmslot/protocol/node/farm-paths';
import { packAutoUpdateStatePaths } from '@farmslot/protocol/node/farmslot-home';

// Pin disposable FARMSLOT_HOME (real layout 2 marker) + FARMSLOT_ROOT before importing gateway modules.
const isolatedHome = fs.mkdtempSync(path.join(tmpdir(), 'fs-pack-au-home-'));
const isolatedRoot = path.join(isolatedHome, 'code', 'node');
fs.mkdirSync(path.join(isolatedHome, 'config'), { recursive: true });
fs.mkdirSync(path.join(isolatedHome, 'state'), { recursive: true });
fs.writeFileSync(path.join(isolatedHome, 'config', 'instance.json'), '{"layout":2}\n');
for (const m of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  const f = path.join(isolatedRoot, m);
  (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, ''));
}
process.env.FARMSLOT_HOME = isolatedHome;
process.env.FARMSLOT_ROOT = isolatedRoot;
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(isolatedHome, 'status.json');
test.after(() => fs.rmSync(isolatedHome, { recursive: true, force: true }));

const [cli, dq, fl, rc, sp, mr, sec, srv, capReg, capStore, au] = await Promise.all([
  import('../../../../packages/cli/src/onboarding/pack.js'),
  import('../backlog/dispatch-queue.js'),
  import('../fleet/state.js'),
  import('../methods/run/create.js'),
  import('../methods/slot/prepare.js'),
  import('../methods/slot/manual-reservation.js'),
  import('../security/auth.js'),
  import('../server.js'),
  import('../runtime-capabilities/registry.js'),
  import('../runtime-capabilities/store.js'),
  import('./pack-auto-update.js'),
]);
type PackAutoUpdateOptions = NonNullable<Parameters<typeof au.initPackAutoUpdate>[1]>;

const waitFor = (pred: () => boolean, ms = 4_000) =>
  new Promise<void>((res, rej) => {
    const end = Date.now() + ms;
    const tick = () =>
      pred() ? res() : Date.now() >= end ? rej(new Error('timeout')) : setTimeout(tick, 20);
    tick();
  });

const pidAlive = (pid: number, group = false) => {
  try {
    process.kill(group ? -pid : pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

async function reapPgid(pgid: number | null): Promise<void> {
  if (!pgid || pgid <= 0 || !pidAlive(pgid, true)) return;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
  }
  await waitFor(() => !pidAlive(pgid, true), 2_000);
}

const reapAfter = (
  t: test.TestContext,
  getMgr: () => InstanceType<typeof au.PackAutoUpdateManager> | null,
  cleanup?: () => void,
) =>
  t.after(async () => {
    const m = getMgr();
    const pgid = m?.activePgid() ?? null;
    m?.stop();
    await reapPgid(pgid);
    cleanup?.();
  });

function createFixture(scriptBody: string, extraPacks: string[] = []) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'fs-pack-au-'));
  const p = (rel: string) => path.join(root, rel);
  const packs: Record<string, { source: string }> = {};
  for (const name of ['sample-pack', ...extraPacks]) {
    const dir = p(`packs-src/${name}`);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'scripts/auto-update.sh'),
      `#!/usr/bin/env bash\nset -euo pipefail\n${scriptBody}\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(dir, 'pack.json'),
      `{"name":${JSON.stringify(name)},"projects":[{"dir":"projects/app-farm","platform":"cli","slots":1}],"hooks":{"auto_update":"bash scripts/auto-update.sh run"}}`,
    );
    packs[name] = { source: dir };
  }
  fs.writeFileSync(p('state.json'), JSON.stringify({ schema_version: 1, packs }));
  const [stateFile, configFile, logPath] = [
    p('gw-state/pack-auto-update.json'),
    p('gw-cfg/auto-update.json'),
    p('logs/auto-update.log'),
  ];
  const opts = (o: PackAutoUpdateOptions = {}): PackAutoUpdateOptions => ({
    enableScheduler: false,
    workspaceRoot: root,
    stateFile,
    configFile,
    getRuns: () => [],
    getSlots: () => [],
    hasActivePrepares: () => false,
    hasHeldLeases: async () => false,
    isDraining: () => false,
    ...o,
  });
  return {
    root,
    packDir: packs['sample-pack']!.source,
    packs,
    stateFile,
    configFile,
    logPath,
    opts,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('pack schema validation accepts hooks.auto_update and rejects unknown hook keys', () => {
  const v = (hooks: Record<string, string>) =>
    cli.validatePackJson({
      name: 'ex',
      projects: [{ dir: 'projects/ex', platform: 'cli', slots: 1 }],
      hooks,
    });
  assert.deepEqual(v({ auto_update: 'bash scripts/auto-update.sh run' }), []);
  assert.ok(v({ auto_update: '' }).some((e) => e.includes('hooks.auto_update')));
  assert.ok(
    v({ auto_update: 'true', bogus: 'true' }).some((e) => e.includes('hooks.bogus: unknown hook')),
  );
});

test('hook exit codes 0, 10, 1, 2, shared secret stripping, and opaque-field stripping', async (t) => {
  const fx = createFixture(
    `printf '%s|%s|%s|%s|%s\\n' "$PWD" "$FARMSLOT_WORKSPACE" "\${FARMSLOT_TOKEN:-unset}" "\${FARMSLOT_NODE_TOKEN:-unset}" "$*" > "$FARMSLOT_WORKSPACE/args.txt"\ncat "$FARMSLOT_WORKSPACE/out.json"\nexit "$(cat "$FARMSLOT_WORKSPACE/rc.txt")"`,
  );
  const events: Array<{ event: string; payload: unknown }> = [];
  let now = Date.parse('2026-12-17T10:00:00Z');
  const mgr = new au.PackAutoUpdateManager(
    (event, payload) => events.push({ event, payload }),
    fx.opts({
      env: { ...process.env, FARMSLOT_TOKEN: 'gw-secret', FARMSLOT_NODE_TOKEN: 'node-secret' },
      now: () => now,
    }),
  );
  reapAfter(t, () => mgr, fx.cleanup);
  mgr.start();
  const runCase = async (rc: number, json: string, force = false) => {
    fs.writeFileSync(path.join(fx.root, 'rc.txt'), String(rc));
    fs.writeFileSync(path.join(fx.root, 'out.json'), json ? `${json}\n` : '');
    assert.equal(await mgr.checkNow({ force }), true);
    await waitFor(() => !mgr.isMaintenanceActive());
    now += 13 * 3_600_000;
    return mgr.getStatus().packs[0]!;
  };

  const st0 = await runCase(
    0,
    `{"enabled":true,"lastResult":"updated","reason":null,"exitCode":0,"lastCheck":"2026-12-17T10:00:00Z","lastUpdate":"2026-12-17T10:00:00Z","before":{"pack":"1.0"},"after":{"pack":"1.1"},"log":${JSON.stringify(fx.logPath)},"opaqueSecret":"drop-me"}`,
  );
  assert.deepEqual(
    [st0.lastResult, st0.exitCode, st0.before, st0.after, 'opaqueSecret' in st0],
    ['updated', 0, { pack: '1.0' }, { pack: '1.1' }, false],
  );
  assert.equal(
    fs.readFileSync(path.join(fx.root, 'args.txt'), 'utf-8').trim(),
    `${fs.realpathSync(fx.packDir)}|${fx.root}|unset|unset|run --json --min-hours 12`,
  );
  assert.ok(events.some((e) => e.event === proto.Events.PACKS_AUTO_UPDATE_UPDATED));
  assert.ok(!JSON.stringify(events).includes('drop-me'));
  const st10 = await runCase(
    10,
    '{"enabled":false,"lastResult":"skipped","reason":"off","exitCode":10}',
  );
  assert.deepEqual(
    [st10.lastResult, st10.reason, st10.enabled, st10.exitCode, st10.lastUpdate, st10.lastFailure],
    ['skipped', 'off', false, 10, '2026-12-17T10:00:00Z', null],
  );
  const st1 = await runCase(
    1,
    '{"enabled":true,"lastResult":"failed","reason":"install failed","exitCode":1}',
    true,
  );
  assert.ok(
    st1.lastResult === 'failed' &&
      st1.reason === 'install failed' &&
      st1.exitCode === 1 &&
      st1.lastFailure,
  );
  const st2 = await runCase(2, '', true);
  assert.ok(
    st2.lastResult === 'failed' && st2.exitCode === 2 && /usage error/i.test(st2.reason ?? ''),
  );
});

test('timeout holds admission until SIGTERM-trapping process group exits (ESRCH)', async (t) => {
  const fx = createFixture(
    `trap 'echo sig > "$FARMSLOT_WORKSPACE/got-term"' TERM\n(trap '' TERM; exec sleep 30) &\necho $! > "$FARMSLOT_WORKSPACE/child.pid"\nwhile true; do sleep 1; done`,
  );
  const [pidFile, termFile] = [path.join(fx.root, 'child.pid'), path.join(fx.root, 'got-term')];
  fs.mkdirSync(path.dirname(fx.configFile), { recursive: true });
  fs.writeFileSync(
    fx.configFile,
    '{"auto_update":{"enabled":true,"interval_hours":12,"timeout_minutes":0.002}}',
  );
  let clearedAtAlive: boolean | null = null;
  let bgPid = 0;
  const mgr = new au.PackAutoUpdateManager(
    () => {},
    fx.opts({
      timing: { watchMs: 25, killGraceMs: 300 },
      onGuardCleared: () => (clearedAtAlive = bgPid > 0 ? pidAlive(bgPid) : false),
    }),
  );
  reapAfter(t, () => mgr, fx.cleanup);
  mgr.start();
  assert.equal(await mgr.checkNow(), true);
  await waitFor(() => fs.existsSync(pidFile));
  bgPid = Number(fs.readFileSync(pidFile, 'utf-8').trim());
  assert.ok(bgPid > 0 && pidAlive(bgPid));
  await waitFor(() => fs.existsSync(termFile));
  assert.equal(pidAlive(bgPid), true);
  assert.equal(mgr.isMaintenanceActive(), true);
  assert.throws(() => mgr.assertAdmissionOpen(), /Updating farm/);
  await waitFor(() => !mgr.isMaintenanceActive(), 3_000);
  assert.deepEqual([pidAlive(bgPid), clearedAtAlive], [false, false]);
  const st = mgr.getStatus().packs[0];
  assert.ok(st?.lastResult === 'failed' && st.reason === 'timeout');
});

test('idle gating, single-read capability leases, and non-due / lease-blocked wake', async (t) => {
  const fx = createFixture(`printf '{"enabled":true,"lastResult":"updated","exitCode":0}\\n'`);
  t.after(fx.cleanup);
  const resv = { sessionId: 's1', executionNodeId: 'n1', claimedAt: '2026-12-17T09:00Z' };
  const held = {
    slot: 'test-1',
    lifecycle: 'ready' as const,
    phase: null,
    currentRunId: null,
    manualReservation: resv,
  };
  let leaseWakeCount = 0;
  const blockers: PackAutoUpdateOptions[] = [
    { getRuns: () => [{ id: 'r1', status: 'monitoring' }] },
    { getSlots: () => [held] },
    { hasHeldLeases: async () => true, onGuardCleared: () => (leaseWakeCount += 1) },
    { hasActivePrepares: () => true },
    { isDraining: () => true },
  ];
  for (const b of blockers) {
    const m = new au.PackAutoUpdateManager(() => {}, fx.opts(b));
    (m.start(), assert.equal(await m.checkNow(), false), m.stop());
  }
  assert.equal(leaseWakeCount, 1);

  const reg = new capReg.RuntimeCapabilityRegistry({
    store: new capStore.RuntimeCapabilityStore(path.join(fx.root, 'cap-store.json')),
    catalogForSlot: async () => Promise.reject(new Error('SLOT_NOT_FOUND')),
    runAction: async () => ({ ok: true }),
  });
  assert.equal(await reg.hasHeldLeases(), false);

  const parked = (['human-gating', 'needs-decision', 'paused', 'blocked'] as const).map(
    (status, i) => ({ id: `r${i}`, status }),
  );
  const slot = {
    slot: 'test-1',
    currentRunId: 'r0',
    lifecycle: 'busy' as const,
    phase: 'review-gate' as const,
  };
  let leaseReads = 0;
  const mgr = new au.PackAutoUpdateManager(
    () => {},
    fx.opts({
      getRuns: () => parked,
      getSlots: () => [slot],
      hasHeldLeases: async () => ((leaseReads += 1), false),
    }),
  );
  reapAfter(t, () => mgr);
  mgr.start();
  assert.equal(await mgr.checkNow(), true);
  await waitFor(() => !mgr.isMaintenanceActive());
  assert.equal(mgr.getStatus().packs[0]?.lastResult, 'updated');
  const beforeReads = leaseReads;
  assert.equal(await mgr.checkNow(), false);
  assert.equal(leaseReads, beforeReads);
});

test('single-flight, maintenance guard (run/prepare/claimManual/queue), restart adoption, and interval persistence', async (t) => {
  const fx = createFixture(`
while [ ! -f "$FARMSLOT_WORKSPACE/gate" ]; do sleep 0.05; done
printf '{"enabled":true,"lastResult":"updated","exitCode":0,"lastCheck":"2026-12-17T10:01:00Z","lastUpdate":"2026-12-17T10:01:00Z","before":{"pack":"1.0"},"after":{"pack":"2.0"},"log":"%s/logs/auto-update.log"}\\n' "$FARMSLOT_WORKSPACE"`);
  const gate = path.join(fx.root, 'gate');
  let activeMgr: InstanceType<typeof au.PackAutoUpdateManager> | null = null;
  reapAfter(
    t,
    () => activeMgr,
    () => (au.stopPackAutoUpdate(), fx.cleanup()),
  );

  const farmPaths = currentFarmPaths('gateway');
  assert.equal(farmPaths.layout, 2);
  assert.equal(
    farmPaths.state.dispatchQueue,
    path.join(isolatedHome, 'state', 'dispatch-queue.json'),
  );

  let now = Date.parse('2026-12-17T10:00:00Z');
  const opts = fx.opts({ timing: { watchMs: 30, killGraceMs: 100 }, now: () => now });
  const mgr1 = (activeMgr = au.initPackAutoUpdate(() => {}, opts));
  const principal: proto.Principal = {
    id: 'local',
    subject: { type: 'person', displayName: 'test' },
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
  let releaseVars!: () => void;
  const inFlightClaim = mr.slotClaimManual({ slotId: 'test-1' }, principal, () => {}, {
    loadSlotVars: async () => {
      await new Promise<void>((r) => (releaseVars = r));
      return JSON.parse(JSON.stringify({ repo: fx.root, host: 'local', machine: 'test-host' }));
    },
  });

  assert.equal(await mgr1.checkNow(), true);
  releaseVars();
  await assert.rejects(
    () => inFlightClaim,
    (e: unknown) => (e as { code?: string }).code === 'FARM_UPDATING',
  );
  assert.equal(au.isPackAutoUpdateMaintenanceActive(), true);
  assert.equal(await mgr1.checkNow({ force: true }), false);
  assert.equal(mgr1.getDoctorChecks()[0]?.detail, 'Updating farm');
  const req = { project: 'app-farm', ticketOrPr: 'T-1', flowType: 'dev' as const };
  await assert.rejects(() => rc.runCreate(req, () => {}), /Updating farm/);
  await assert.rejects(() => sp.slotPrepare({ slotId: 'test-1' }, () => {}), /Updating farm/);
  await assert.rejects(
    () => mr.slotClaimManual({ slotId: 'test-1' }, principal),
    (e: unknown) => (e as { code?: string }).code === 'FARM_UPDATING',
  );

  let queueAttempts = 0;
  const readySlot = JSON.parse(
    '{"slot":"test-1","machine":"test-host","platform":"cli","project":"app-farm","health":{"ssh":"LOCAL","device":"-","devserver":"OK","cdp":"-","fixtures":"OK"},"branch":"main","agent":"idle","enabled":true,"dispatchable":true,"lifecycle":"ready","phase":null,"warm":false,"taskId":null,"taskFile":null,"dispatchedAt":null,"completedAt":null,"runner":null,"model":null,"deviceName":null,"taskPhase":null,"taskStepProgress":null,"currentRunId":null}',
  ) as proto.SlotStatus;
  const summary = JSON.parse(
    '{"total":1,"ready":1,"busy":0,"held":0,"manual":0,"disabled":0,"blocked":0,"warmCount":0}',
  ) as proto.FleetStatus['summary'];
  fl.setCachedFleetForTests({ checkedAt: '2026-12-17T10:00:00Z', slots: [readySlot], summary });
  t.after(() => fl.setCachedFleetForTests(null));
  dq.initDispatchQueue(
    () => {},
    async () => void (queueAttempts += 1),
  );
  const q = dq.addItem({ ...req, ticketOrPr: 'T-2' }, { kind: 'system' });
  t.after(() => dq.getQueueSnapshot().some((i) => i.id === q.id) && dq.removeItem(q.id));
  await waitFor(() => fs.existsSync(farmPaths.state.dispatchQueue));
  await dq.tryDispatchNext();
  assert.equal(queueAttempts, 0);
  assert.equal(dq.getQueueSnapshot().find((i) => i.id === q.id)?.status, 'queued');

  mgr1.stop();
  let guardCleared = false;
  const mgr2 = (activeMgr = au.initPackAutoUpdate(() => {}, {
    ...opts,
    onGuardCleared: () => ((guardCleared = true), void dq.tryDispatchNext()),
  }));
  assert.equal(mgr2.isMaintenanceActive(), true);
  fs.writeFileSync(gate, 'done');
  await waitFor(() => !mgr2.isMaintenanceActive() && queueAttempts === 1, 3_000);
  assert.deepEqual([guardCleared, mgr2.getStatus().packs[0]?.after], [true, { pack: '2.0' }]);

  now += 2 * 3_600_000;
  const mgr3 = (activeMgr = au.initPackAutoUpdate(() => {}, opts));
  assert.equal(await mgr3.checkNow(), false);
  now += 11 * 3_600_000;
  assert.equal(await mgr3.checkNow(), true);
  await waitFor(() => !mgr3.isMaintenanceActive(), 3_000);

  const saved = JSON.parse(fs.readFileSync(fx.stateFile, 'utf-8')) as { active: unknown };
  const out = path.join(path.dirname(fx.stateFile), 'pre-exited.stdout');
  fs.writeFileSync(
    out,
    `{"lastResult":"updated","exitCode":0,"after":{"pack":"3.0"},"log":${JSON.stringify(fx.logPath)}}\n`,
  );
  saved.active = JSON.parse(
    `{"pack":"sample-pack","pgid":999999,"startedAt":"2026-12-18T01:59:00Z","timeoutAt":"2026-12-18T02:44:00Z","stdoutFile":${JSON.stringify(out)},"statusFile":${JSON.stringify(fx.logPath.replace(/\.log$/, '.json'))}}`,
  );
  fs.writeFileSync(fx.stateFile, JSON.stringify(saved));
  const mgr4 = (activeMgr = au.initPackAutoUpdate(() => {}, opts));
  assert.equal(mgr4.isMaintenanceActive(), false);
  assert.deepEqual(mgr4.getStatus().packs[0]?.after, { pack: '3.0' });
});

test('layout-invariant state path, 2-pack isolation, WS RPCs (status + gateway.doctor), and CLI config', async (t) => {
  const fx = createFixture(
    `mkdir -p "$FARMSLOT_WORKSPACE/logs"\nif [ "$(basename "$PWD")" = "sample-pack" ]; then\n  line=$(printf '{"enabled":true,"lastResult":"updated","exitCode":0,"lastCheck":"2026-12-17T10:00:00Z","lastUpdate":"2026-12-17T10:00:00Z","log":"%s/logs/auto-update.log"}' "$FARMSLOT_WORKSPACE")\n  printf '%s\\n' "$line" | tee "$FARMSLOT_WORKSPACE/logs/auto-update.json"\nelse\n  line=$(printf '{"enabled":true,"lastResult":"failed","reason":"dependency install failed","exitCode":1,"lastCheck":"2026-12-17T10:05:00Z","lastFailure":"2026-12-17T10:05:00Z","log":"%s/logs/auto-update.log"}' "$FARMSLOT_WORKSPACE")\n  printf '%s\\n' "$line" | tee "$FARMSLOT_WORKSPACE/logs/auto-update.json"\n  exit 1\nfi`,
    ['second-pack'],
  );
  t.after(fx.cleanup);
  const migHome = path.join(fx.root, 'mig-home');
  const migEnv = { FARMSLOT_HOME: migHome, FARMSLOT_ROOT: isolatedRoot };
  const [legFarm, l1] = [currentFarmPaths('gateway', migEnv), packAutoUpdateStatePaths(migEnv)];
  fs.mkdirSync(path.join(migHome, 'config'), { recursive: true });
  fs.writeFileSync(path.join(migHome, 'config', 'instance.json'), '{"layout":2}\n');
  forgetFarmInstanceMarkers();
  const [homeFarm, l2] = [currentFarmPaths('gateway', migEnv), packAutoUpdateStatePaths(migEnv)];
  assert.deepEqual([legFarm.layout, homeFarm.layout], ['legacy', 2]);
  assert.deepEqual([l1.stateFile, l1.stdoutDir], [l2.stateFile, l2.stdoutDir]);

  const now = Date.parse('2026-12-17T12:00:00Z');
  const mgr = au.initPackAutoUpdate(() => {}, fx.opts({ now: () => now }));
  t.after(() => au.stopPackAutoUpdate());
  assert.equal(await mgr.checkNow({ pack: 'sample-pack' }), true);
  await waitFor(() => !mgr.isMaintenanceActive());
  assert.equal(await mgr.checkNow({ pack: 'second-pack' }), true);
  await waitFor(() => !mgr.isMaintenanceActive());

  const two = mgr.getStatus().packs;
  assert.equal(two.find((p) => p.pack === 'sample-pack')?.lastResult, 'updated');
  assert.equal(two.find((p) => p.pack === 'second-pack')?.reason, 'dependency install failed');

  const authHome = path.join(fx.root, 'auth');
  fs.mkdirSync(authHome, { recursive: true });
  const env = { ...process.env, FARMSLOT_HOME: authHome, GATEWAY_HOST: '127.0.0.1' };
  const auth = sec.createGatewayAuthRuntime(env);
  sec.initializeGatewayIdentity(auth, { host: '127.0.0.1', log: () => {} });
  const server = createServer();
  const wss = srv.createWebSocketServer(server, auth);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`);
  await new Promise<void>((res, rej) => (ws.once('open', () => res()), ws.once('error', rej)));
  t.after(async () => {
    ws.close();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((res) => wss.close(() => server.close(() => res())));
  });
  const rpc = (method: string, params: unknown = {}, timeoutMs = 3_000) =>
    new Promise<proto.ResponseFrame>((resolve, reject) => {
      const id = `r-${Math.random()}`;
      const timer = setTimeout(
        () => (ws.off('message', onMsg), reject(new Error(`WS ${method} timeout`))),
        timeoutMs,
      );
      const onMsg = (raw: WebSocket.RawData) => {
        const f = JSON.parse(raw.toString()) as proto.ResponseFrame;
        if (f.type === 'res' && f.id === id)
          (clearTimeout(timer), ws.off('message', onMsg), resolve(f));
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });

  await rpc(proto.Methods.AUTH_CONNECT, { clientKind: 'cli' });
  const statusRes = await rpc(proto.Methods.PACKS_AUTO_UPDATE_STATUS, {});
  const spay = statusRes.payload as proto.PackAutoUpdateStatusResult;
  assert.ok(
    statusRes.ok &&
      !spay.updating &&
      spay.packs.find((x) => x.pack === 'sample-pack')?.lastResult === 'updated' &&
      spay.packs.find((x) => x.pack === 'second-pack')?.reason === 'dependency install failed',
  );

  const docRes = await rpc(proto.Methods.GATEWAY_DOCTOR, { sectionId: 'gateway' }, 5_000);
  const gwChecks =
    (docRes.payload as proto.GatewayDoctorResult).sections.find((s) => s.id === 'gateway')
      ?.checks ?? [];
  assert.ok(
    docRes.ok &&
      gwChecks.some((c) => c.id === 'pack-auto-update-sample-pack' && c.ok && !c.warn) &&
      gwChecks.some((c) => c.id === 'pack-auto-update-second-pack' && c.warn),
  );

  const docOpts = { stateFile: fx.stateFile, configFile: fx.configFile };
  const cliChecks = cli.packAutoUpdateDoctorChecks(fx.root, fx.packs, {
    ...docOpts,
    nowMs: Date.parse('2026-12-18T10:00:00Z'),
  });
  const c1 = cliChecks.find((c) => c.name === 'sample-pack auto-update');
  const c2 = cliChecks.find((c) => c.name === 'second-pack auto-update');
  assert.ok(c1?.ok && c1.warn === undefined && /updated/.test(c1.detail ?? ''));
  assert.ok(c2?.warn === true && (c2.detail ?? '').includes('dependency install failed'));

  fs.mkdirSync(path.dirname(fx.configFile), { recursive: true });
  fs.writeFileSync(fx.configFile, '{"auto_update":{"enabled":false}}');
  const offChecks = cli.packAutoUpdateDoctorChecks(fx.root, fx.packs, { ...docOpts, nowMs: now });
  assert.ok(
    offChecks.every((c) => c.ok && c.warn === undefined && (c.detail ?? '').startsWith('off')),
  );
});
