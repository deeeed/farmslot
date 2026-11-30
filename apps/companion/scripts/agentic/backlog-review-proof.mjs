#!/usr/bin/env node
// Native proof for Companion backlog review rounds (ADR-058): a private fixture gateway holds a
// pre-migration backlog item whose review round still asks for full-live. The recipe drives the
// Companion UI; these phases only own the fixture gateway and read its persisted state.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { testGatewayIdentity } from '../../../../scripts/lib/test-gateway-identity.mjs';

import { openSimulatorDevClient } from './simulator-dev-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const proofDir = path.join(root, 'temp/companion-backlog-review-proof');
const statePath = path.join(proofDir, 'state.json');
const seededId = 'saved-review-sequence-item';
const createdTitle = 'Companion static review round';
const phase = process.argv[2];

const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
};
const evidence = (name, value) =>
  writeJson(
    path.join(process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir, `${name}.json`),
    value,
  );

async function rpc(method, params = {}) {
  const state = readState();
  process.env.FARMSLOT_GATEWAY = `ws://127.0.0.1:${state.port}`;
  process.env.FARMSLOT_HOME = path.join(state.fixture, 'home');
  process.env.FARMSLOT_GATEWAY_PROFILE = 'proof';
  const { rpc: call } = await import(
    path.join(root, 'scripts/runner-validation/scenarios/native-worker-lifecycle.mjs')
  );
  return call(method, params);
}
const backlogItems = async () => (await rpc('backlog.list', {})).items;
const openUrl = (route) => {
  assert(process.env.IOS_SIMULATOR, 'Set IOS_SIMULATOR to the leased simulator');
  execFileSync('xcrun', [
    'simctl',
    'openurl',
    process.env.IOS_SIMULATOR,
    `farmslot-development://${route}`,
  ]);
};

if (phase === 'setup') {
  assert(!fs.existsSync(statePath), `Run cleanup first; ${statePath} exists`);
  const fixture = path.join(proofDir, 'farm');
  const port = Number(process.env.COMPANION_PROOF_GATEWAY_PORT ?? 18791);
  execFileSync('git', ['clone', '--shared', '--no-checkout', root, fixture], { stdio: 'pipe' });
  for (const name of ['scripts', 'services', 'packages'])
    fs.symlinkSync(path.join(root, name), path.join(fixture, name));
  fs.writeFileSync(path.join(fixture, 'CLAUDE.md'), '# Companion backlog proof fixture\n');
  const token = testGatewayIdentity(path.join(fixture, 'home'), `ws://127.0.0.1:${port}`);
  const project = path.join(fixture, 'projects/companion-proof');
  for (const flow of ['dev', 'fix-bug']) {
    fs.mkdirSync(path.join(project, 'shared', flow), { recursive: true });
    fs.writeFileSync(
      path.join(project, 'shared', flow, 'shared.md'),
      `---\nplatforms: [cli]\n---\n\n# ${flow}\n\n- [ ] Perform the task.\n`,
    );
  }
  writeJson(path.join(project, 'project.json'), {
    name: 'companion-proof',
    default_branch: 'main',
    paths: { runtime_dir: '.agent', artifact_dir: '.task' },
    execution_templates: {
      sources: [{ id: 'workspace:shared', kind: 'workspace', root: { projectPath: 'shared' } }],
    },
  });
  fs.mkdirSync(path.join(fixture, 'pool'));
  const seededAt = new Date().toISOString();
  writeJson(path.join(fixture, '.backlog.json'), [
    {
      id: seededId,
      project: 'companion-proof',
      title: 'Saved review sequence',
      sourceKind: 'manual',
      sourceRef: 'MANUAL-901',
      flowType: 'fix-bug',
      status: 'ready',
      priority: 10,
      reviewSequence: [{ runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'cold' }],
      reviewSequenceContext: {
        reviewLineages: [
          { repository: 'validation/companion-proof', prNumber: 901, reviewId: 'proof-review-901' },
        ],
      },
      createdAt: seededAt,
      updatedAt: seededAt,
    },
  ]);
  const log = fs.openSync(path.join(proofDir, 'gateway.log'), 'a', 0o600);
  const gateway = spawn('yarn', ['workspace', '@farmslot/gateway', 'start'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      FARMSLOT_ROOT: fixture,
      FARMSLOT_HOME: path.join(fixture, 'home'),
      FARMSLOT_PROJECTS_DIR: path.join(fixture, 'projects'),
      FARMSLOT_POOL_DIR: path.join(fixture, 'pool'),
      FARMSLOT_RUNS_DIR: path.join(fixture, 'runs'),
      FARMSLOT_DISPATCH_QUEUE_FILE: path.join(fixture, 'queue.json'),
      FARMSLOT_BACKLOG_FILE: path.join(fixture, '.backlog.json'),
      GATEWAY_HOST: '127.0.0.1',
      GATEWAY_PORT: String(port),
      FARMSLOT_GATEWAY_PROFILE: 'proof',
      FARMSLOT_DISABLE_ORCHESTRATION: '1',
      FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    },
  });
  gateway.unref();
  writeJson(statePath, { fixture, port, token, pid: gateway.pid });
  const deadline = Date.now() + 60000;
  let seeded;
  while (!seeded && Date.now() < deadline) {
    try {
      seeded = (await backlogItems()).find((item) => item.id === seededId);
    } catch (error) {
      // The owned gateway is still booting; any other failure repeats until the deadline.
      if (Date.now() + 1000 >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  assert.equal(seeded?.reviewSequence?.[0]?.mode, 'cold');
  fs.writeFileSync(path.join(proofDir, 'token'), token, { mode: 0o600 });
  evidence('backlog-before', { seeded });
  console.log(JSON.stringify({ gateway: `ws://127.0.0.1:${port}`, seededId }));
} else if (phase === 'relaunch' || phase === 'relaunch-connect') {
  // Start from a fresh app process so screens from an earlier step or attempt (an open manual
  // form, a still-mounted create sheet sharing test ids) cannot receive the next step's input.
  // The recipe waits for the tab bar before deep-linking. Relaunching reuses the installed dev client.
  if (phase === 'relaunch-connect') {
    fs.rmSync(path.join(proofDir, 'connect-baseline.json'), { force: true });
  }
  assert(process.env.IOS_SIMULATOR, 'Set IOS_SIMULATOR to the leased simulator');
  const bundleId = process.env.BUNDLE_ID ?? 'net.siteed.farmslot.development';
  execFileSync('xcrun', ['simctl', 'terminate', process.env.IOS_SIMULATOR, bundleId]);
  await openSimulatorDevClient(process.env.IOS_SIMULATOR, {
    waitForBridge: phase !== 'relaunch-connect',
  });
} else if (phase === 'open-connection') {
  openUrl('/connection');
} else if (phase === 'fill-token') {
  const state = readState();
  const portFlagIdx = process.argv.indexOf('--port');
  const requestedPort = portFlagIdx >= 0 ? Number(process.argv[portFlagIdx + 1]) : NaN;
  assert.equal(
    requestedPort,
    state.port,
    `Refusing to submit fixture token to port ${String(requestedPort)}; fixture gateway is bound to port ${state.port}.`,
  );
  const tokenPath = path.join(proofDir, 'token');
  assert(fs.existsSync(tokenPath), `Missing ${tokenPath}; run setup first`);
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  assert(token.length > 0, `Empty token in ${tokenPath}`);
  const deviceId =
    process.env.IOS_SIMULATOR || process.env.ADB_SERIAL || process.env.ANDROID_SERIAL;
  const platform = process.env.PLATFORM || (process.env.IOS_SIMULATOR ? 'ios' : 'android');
  assert(deviceId, 'fill-token requires IOS_SIMULATOR (or ADB_SERIAL/ANDROID_SERIAL).');
  const deviceKey = deviceId.replace(/[^a-zA-Z0-9._-]/gu, '-');
  const stateDir =
    process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR ??
    path.join(os.tmpdir(), 'farmslot-agent-device', deviceKey);
  const slot = process.env.FARMSLOT_SLOT_ID ?? path.basename(process.env.RUNTIME_DIR ?? 'local');
  const expectedPrefix = `farmslot-${slot}-`.replace(/[^a-zA-Z0-9._-]/gu, '-');
  const explicitSession = process.env.FARMSLOT_AGENT_DEVICE_SESSION?.trim();
  const { createAgentDeviceClient } = await import('agent-device');
  const device = createAgentDeviceClient({ stateDir });
  const allSessions = await device.sessions.list();
  const matching = allSessions.filter((session) => {
    const deviceMatches =
      session.device?.id === deviceId ||
      session.device?.ios?.udid === deviceId ||
      session.device?.name === deviceId;
    if (!deviceMatches) return false;
    if (explicitSession) return session.name === explicitSession;
    return session.name.startsWith(expectedPrefix);
  });
  assert.equal(
    matching.length,
    1,
    `Expected one runner-owned agent-device session matching ${deviceId} (${explicitSession ?? `${expectedPrefix}*`}) in ${stateDir}, found ${matching.length}.`,
  );
  const cdpEval = path.join(root, 'apps/companion/scripts/agentic/cdp-eval.mjs');
  const baselineExpr = [
    'const modules = Array.from(__r.getModules().values());',
    "const store = modules.find((m) => m.verboseName?.endsWith('/store/connection.ts'))?.publicModule?.exports?.useConnectionStore;",
    'const s = store?.getState();',
    'return { initialized: Boolean(s && !s.initializing), activeProfileId: s?.activeProfileId ?? null, gatewayUrl: s?.gatewayUrl ?? null };',
  ].join('\n');
  const baselineDeadline = Date.now() + 15_000;
  let baselineSnapshot = null;
  while (Date.now() < baselineDeadline) {
    const remainingMs = baselineDeadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      const rawBaseline = execFileSync(process.execPath, [cdpEval, baselineExpr], {
        cwd: path.join(root, 'apps/companion'),
        encoding: 'utf8',
        timeout: Math.max(1000, remainingMs),
      }).trim();
      const parsedBaseline = JSON.parse(rawBaseline);
      if (parsedBaseline?.initialized === true) {
        baselineSnapshot = parsedBaseline;
        break;
      }
    } catch {
      // Wait for Metro inspector and connection store initialization to finish.
    }
    const sleepMs = Math.min(500, Math.max(0, baselineDeadline - Date.now()));
    if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
  assert(
    baselineSnapshot?.initialized === true,
    'Could not read initialized Companion connection baseline before filling token; refusing to proceed.',
  );
  const priorProfileId =
    typeof baselineSnapshot.activeProfileId === 'string' ? baselineSnapshot.activeProfileId : null;
  writeJson(path.join(proofDir, 'connect-baseline.json'), {
    initialized: true,
    priorProfileId,
    expectedPort: state.port,
    capturedAt: new Date().toISOString(),
  });
  const resolvedUdid =
    matching[0].device?.ios?.udid ??
    (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/iu.test(deviceId)
      ? deviceId
      : undefined);
  const selection = {
    session: matching[0].name,
    platform,
    target: 'mobile',
    ...(platform === 'ios' && resolvedUdid ? { udid: resolvedUdid } : {}),
  };
  const expectedUrl = `ws://127.0.0.1:${state.port}`;
  const screen = await device.capture.snapshot({ ...selection, raw: true, depth: 40 });
  const urlNode = screen.nodes?.find((node) => node.identifier === 'companion-native-profile-url');
  const actualUrl = String(urlNode?.value ?? urlNode?.label ?? '').trim();
  assert.equal(
    actualUrl,
    expectedUrl,
    `Refusing to fill fixture token: gateway URL field is ${JSON.stringify(actualUrl)}, expected ${JSON.stringify(expectedUrl)}.`,
  );
  await device.interactions.fill({
    ...selection,
    selector: 'id="companion-native-profile-secret"',
    text: token,
    verify: false,
  });
  console.log(
    JSON.stringify({
      filled: true,
      session: matching[0].name,
      testId: 'companion-native-profile-secret',
    }),
  );
} else if (phase === 'verify-connected') {
  const state = readState();
  const baselinePath = path.join(proofDir, 'connect-baseline.json');
  assert(
    fs.existsSync(baselinePath),
    `Missing ${baselinePath}; fill-token must capture a fresh connection baseline before verify-connected.`,
  );
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(
    baseline.initialized,
    true,
    'Connection baseline was not initialized before Save; refusing stale verification.',
  );
  assert.equal(
    baseline.expectedPort,
    state.port,
    `Connection baseline port (${String(baseline.expectedPort)}) does not match fixture gateway port (${state.port}).`,
  );
  const expectedOrigin = new URL(`ws://127.0.0.1:${state.port}`).origin;
  const cdpEval = path.join(root, 'apps/companion/scripts/agentic/cdp-eval.mjs');
  const expr = [
    'const modules = Array.from(__r.getModules().values());',
    "const store = modules.find((m) => m.verboseName?.endsWith('/store/connection.ts'))?.publicModule?.exports?.useConnectionStore;",
    'const s = store?.getState();',
    'return { status: s?.status ?? null, connectionState: s?.client?.connectionState ?? null, gatewayUrl: s?.gatewayUrl ?? null, activeProfileId: s?.activeProfileId ?? null };',
  ].join('\n');
  const deadline = Date.now() + 30_000;
  let lastSnapshot = null;
  let connectedSnapshot = null;
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      const raw = execFileSync(process.execPath, [cdpEval, expr], {
        cwd: path.join(root, 'apps/companion'),
        encoding: 'utf8',
        timeout: Math.max(1000, remainingMs),
      }).trim();
      lastSnapshot = JSON.parse(raw);
      const liveOrigin =
        typeof lastSnapshot?.gatewayUrl === 'string'
          ? new URL(lastSnapshot.gatewayUrl).origin
          : null;
      const profileChanged =
        typeof lastSnapshot?.activeProfileId === 'string' &&
        lastSnapshot.activeProfileId.length > 0 &&
        lastSnapshot.activeProfileId !== baseline.priorProfileId;
      if (
        lastSnapshot?.status === 'connected' &&
        lastSnapshot?.connectionState === 'connected' &&
        liveOrigin === expectedOrigin &&
        profileChanged
      ) {
        connectedSnapshot = lastSnapshot;
        break;
      }
    } catch {
      // Wait for Metro/app reconnection to settle.
    }
    const sleepMs = Math.min(1000, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
  assert(
    connectedSnapshot,
    `Companion did not connect a newly saved profile to fixture gateway ${expectedOrigin} within 30s (priorProfileId=${String(baseline.priorProfileId)}, last=${JSON.stringify(lastSnapshot)})`,
  );
  evidence('backlog-connected', {
    ...connectedSnapshot,
    priorProfileId: baseline.priorProfileId,
  });
  console.log(
    JSON.stringify({
      connected: true,
      gatewayUrl: connectedSnapshot.gatewayUrl,
      activeProfileId: connectedSnapshot.activeProfileId,
    }),
  );
} else if (phase === 'open-create') {
  openUrl('/backlog/create');
} else if (phase === 'verify-refusal') {
  const items = await backlogItems();
  assert.equal(
    items.some((item) => item.title === createdTitle),
    false,
    'saving an unavailable WARM row must not create a COLD fallback item',
  );
  evidence('backlog-warm-refused', { created: false });
} else if (phase === 'verify-create') {
  const created = (await backlogItems())
    .filter((item) => item.title === createdTitle)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  evidence('backlog-created', created ?? null);
  assert(created, 'Companion create must persist the backlog item');
  assert.deepEqual(
    created.reviewSequence,
    [
      { runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'cold' },
      { runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'cold' },
    ],
    'Companion preserves ordered model and effort choices after explicit COLD recovery',
  );
  assert.equal(created.reviewSequenceContext, undefined, 'COLD rows carry no retained lineage');
} else if (phase === 'open-edit') {
  openUrl(`/backlog/edit/${seededId}`);
} else if (phase === 'verify-edit') {
  // Saving closes the edit screen, so the persisted item is the signal; the save is async.
  let repaired;
  for (let attempt = 0; attempt < 20; attempt++) {
    repaired = (await backlogItems()).find((item) => item.id === seededId);
    if (repaired?.reviewSequence?.[0]?.mode === 'warm') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  evidence('backlog-after-edit', repaired ?? null);
  assert.deepEqual(
    repaired?.reviewSequence,
    [{ runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'warm' }],
    'editing preserves the runner, model and effort while changing mode',
  );
  assert.deepEqual(
    repaired.reviewSequenceContext,
    {
      reviewLineages: [
        { repository: 'validation/companion-proof', prNumber: 901, reviewId: 'proof-review-901' },
      ],
    },
    'the saved WARM row preserves its configured lineage context',
  );
} else if (phase === 'cleanup') {
  if (fs.existsSync(statePath)) {
    const { pid } = readState();
    try {
      process.kill(-pid, 'SIGTERM');
    } catch (error) {
      // The owned process group already exited.
      if (error.code !== 'ESRCH') throw error;
    }
  }
  fs.rmSync(proofDir, { recursive: true, force: true });
} else {
  throw new Error(`Unknown phase ${phase}`);
}
