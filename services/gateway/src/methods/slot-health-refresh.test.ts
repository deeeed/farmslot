// A slot whose health hook resolves its tools from the pool's machine environment, probed through
// the real batch script and status file.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { withSlotCommandExecutor } from '../core/exec-scope.js';

const run = promisify(execFile);
const root = await mkdtemp(path.join(os.tmpdir(), 'slot-health-refresh-'));
after(() => rm(root, { recursive: true, force: true }));
for (const dir of ['pool', 'projects/proof', 'scripts', 'services/gateway', 'runs', 'home', 'repo'])
  await mkdir(path.join(root, dir), { recursive: true });
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
delete process.env.PROOF_TOOL_ROOT;
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated health fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
const repo = path.join(root, 'repo');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
git('init', '-q', '-b', 'main');
git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
git('update-ref', 'refs/remotes/origin/main', 'HEAD');
const hook = path.join(root, 'health.sh');
await writeFile(
  hook,
  `#!/bin/sh
[ -n "$PROOF_TOOL_ROOT" ] || { echo 'PROOF_TOOL_ROOT is required PROOF_API_KEY=Abc123Def456Ghi789' >&2; exit 1; }
[ -f runtime-up ] || { echo 'runtime is not live' >&2; exit 1; }
echo OK
`,
);
await chmod(hook, 0o755);
const writeProject = (extra: object) =>
  writeFile(
    path.join(root, 'projects/proof/project.json'),
    JSON.stringify({
      name: 'proof',
      default_branch: 'main',
      hooks: { health_check: hook },
      ...extra,
    }),
  );
await writeProject({});
const writePool = (env: Record<string, string>) =>
  writeFile(
    path.join(root, 'pool/box.json'),
    JSON.stringify({
      machine: os.hostname(),
      host: 'localhost',
      platform: 'cli',
      project: 'proof',
      env,
      slots: ['proof-1', 'proof-2'].map((id) => ({ id, repo })),
    }),
  );
await writePool({});
const statusPath = path.join(root, 'status.json');
await writeFile(
  statusPath,
  JSON.stringify({
    checked_at: '2026-12-23T00:00:00Z',
    slots: ['proof-1', 'proof-2'].map((slot) => ({ slot, cdp: 'OFF', lifecycle: 'ready' })),
  }),
);
await import('../runtime/mock-pty.test-support.js');
const { createSlotHealthRefresher, refreshMachineHealth, refreshSlotHealth } =
  await import('./slot-health-refresh.js');
const { fleetHealthRefresh } = await import('./fleet.js');
const resources = await import('../fleet/resource-manager.js');
const { onSlotResourceStarted } = await import('../fleet/resource-start-events.js');

/** Runs `body` with real probes; `hold` delays the result of each probe batch it answers for. */
const probing = <T>(body: () => Promise<T>, hold?: () => Promise<void>) =>
  withSlotCommandExecutor(async (_vars, command) => {
    const { stdout } = await run('/bin/sh', ['-c', command], { cwd: repo });
    if (command.includes('farmslot-probe.')) await hold?.();
    return { exitCode: 0, stdout, stderr: '' };
  }, body);
const refresh = (slotId: string, hold?: () => Promise<void>) =>
  probing(() => refreshSlotHealth(slotId), hold);
const savedStatus = async (): Promise<{
  checked_at: string;
  slots: Array<{ slot: string; cdp: string; config_error?: string; dispatchable?: boolean }>;
}> => JSON.parse(await readFile(statusPath, 'utf8'));

test('the health hook gets the machine environment, and says once why it reports nothing', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const reasons = () =>
    warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => /health/.test(line));
  assert.equal(await refresh('proof-1'), 'OFF');
  await refresh('proof-1');
  assert.deepEqual(reasons(), [
    '[fleet.refresh] proof-1: health check reported nothing: exit 1: PROOF_TOOL_ROOT is required PROOF_API_KEY=[REDACTED]',
  ]);

  await writePool({ PROOF_TOOL_ROOT: '/opt/tool' });
  assert.equal(await refresh('proof-1'), 'OFF');
  assert.match(reasons()[1], /exit 1: runtime is not live$/);

  await writeFile(path.join(repo, 'runtime-up'), '');
  assert.equal(await refresh('proof-1'), 'OK');
  const saved = await savedStatus();
  assert.deepEqual(
    saved.slots.map(({ slot, cdp }) => [slot, cdp]),
    [
      ['proof-1', 'OK'],
      ['proof-2', 'OFF'],
    ],
    'only the asked slot is re-probed',
  );
  assert.equal(saved.checked_at, '2026-12-23T00:00:00Z');
  assert.equal(await refresh('not-in-pool'), undefined);
});

test('an older observation that finishes later never replaces a newer one', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const cdp = async () => (await savedStatus()).slots.map((row) => row.cdp);
  for (const older of [
    (hold: () => Promise<void>) => refresh('proof-1', hold),
    (hold: () => Promise<void>) => probing(fleetHealthRefresh, hold),
  ]) {
    await rm(path.join(repo, 'runtime-up'), { force: true });
    const gate = new EventEmitter();
    const probed = once(gate, 'probed');
    const released = once(gate, 'release');
    const stale = older(async () => {
      gate.emit('probed');
      await released;
    });
    await probed;
    await writeFile(path.join(repo, 'runtime-up'), '');
    assert.equal(await refresh('proof-1'), 'OK');
    gate.emit('release');
    await stale;
    assert.equal((await cdp())[0], 'OK');
  }
});

test('a slot with no saved row gets one from a whole refresh, never a one-row file', async () => {
  await rm(statusPath);
  assert.equal(await refresh('proof-1'), 'OK');
  assert.deepEqual(
    (await savedStatus()).slots.map((row) => row.slot),
    ['proof-1', 'proof-2'],
  );
});

test('a project environment that cannot be built marks its slot, and the refresh goes on', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  await writePool({ PROOF_TOOL_ROOT: '/opt/tool' });
  await writeFile(path.join(repo, 'runtime-up'), '');
  await writeProject({ command_env: { unset: ['PROOF_API_KEY=Abc123Def456Ghi789'] } });
  await refresh('proof-1');
  const [broken] = (await savedStatus()).slots;
  for (const message of [broken.config_error, logged.mock.calls[0]?.arguments[0]])
    assert.match(String(message), /invalid variable name\(s\): PROOF_API_KEY=\[REDACTED\]/);
  assert.equal(broken.dispatchable, false);

  await writeProject({});
  assert.equal(await refresh('proof-1'), 'OK');
  const [repaired] = (await savedStatus()).slots;
  assert.equal(repaired.config_error, undefined);
  assert.equal(repaired.dispatchable, true);
});

test('a node push of a stopped resource coming up refreshes that slot until it is healthy', async (t) => {
  const asked: string[] = [];
  const health = ['OFF', 'OK', 'OK'];
  const refresher = createSlotHealthRefresher(
    async (slotId) => {
      asked.push(slotId);
      return health[asked.length - 1];
    },
    [5, 5, 5],
  );
  const stopListening = onSlotResourceStarted(refresher.slotStarted);
  t.after(() => {
    stopListening();
    refresher.stop();
  });
  const push = (resourceId: string, status: string) =>
    resources.handleNodeResourceChanged({ machine: 'box', slotId: 'proof-1', resourceId, status });

  push('browser', 'running');
  await delay(30);
  assert.deepEqual(asked, [], 'a first observation is not a start');
  push('browser', 'stopped');
  push('dev-server', 'stopped');
  push('browser', 'running');
  push('dev-server', 'running');
  await delay(60);
  assert.deepEqual(asked, ['proof-1', 'proof-1'], 'one shared probe, then one recheck while OFF');
  push('browser', 'running');
  await delay(30);
  assert.equal(asked.length, 2);
});

test('refreshMachineHealth clears stale ssh FAIL rows for only the reconnected machine', async () => {
  await writePool({ PROOF_TOOL_ROOT: '/opt/tool' });
  await writeFile(path.join(repo, 'runtime-up'), '');
  await writeFile(
    statusPath,
    JSON.stringify({
      checked_at: '2026-12-23T00:00:00Z',
      slots: [
        { slot: 'proof-1', machine: os.hostname(), ssh: 'FAIL', cdp: '-', lifecycle: 'ready' },
        { slot: 'proof-2', machine: os.hostname(), ssh: 'FAIL', cdp: '-', lifecycle: 'ready' },
        { slot: 'other-1', machine: 'other', ssh: 'FAIL', cdp: '-', lifecycle: 'ready' },
      ],
    }),
  );
  const updated = await probing(() => refreshMachineHealth(os.hostname()));
  assert.equal(updated, true);
  const saved = JSON.parse(await readFile(statusPath, 'utf8')) as {
    checked_at: string;
    slots: Array<{ slot: string; ssh: string; cdp: string }>;
  };
  assert.equal(saved.checked_at, '2026-12-23T00:00:00Z');
  assert.deepEqual(
    saved.slots.map(({ slot, ssh, cdp }) => [slot, ssh, cdp]),
    [
      ['proof-1', 'LOCAL', 'OK'],
      ['proof-2', 'LOCAL', 'OK'],
      ['other-1', 'FAIL', '-'],
    ],
  );
});

test('refreshMachineHealth refuses to overwrite an unreadable status file with empty inventory', async () => {
  await writeFile(statusPath, '{truncated');
  await assert.rejects(
    () => probing(() => refreshMachineHealth(os.hostname())),
    /saved rows of .* are gone/,
  );
  assert.equal(await readFile(statusPath, 'utf8'), '{truncated');
});
