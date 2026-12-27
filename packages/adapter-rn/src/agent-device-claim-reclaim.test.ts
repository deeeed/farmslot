// Real processes: the daemon is a detached, orphaned node process started from an agent-device
// package path, and `ps`, `kill` and the CLI spawn are the real ones. Only the CLI's claim store
// is a fixture, in the JSON agent-device 0.21.45 prints.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { installedCliPath } from './agent-device-claim-reclaim.js';
import {
  type AgentDeviceClientLike,
  createAgentDeviceUiTransport,
} from './agent-device-ui-transport.js';

const UDID = '699912B9-4B29-4C75-841D-D4A307E801AF';
const OTHER_UDID = '2A68C927-6FAF-48E1-84D0-F03EE34F00A9';
const keyOf = (udid: string) => `local:apple:ios:${udid}`;

/** `status` splits the claims as agent-device does; `release` empties them once the owner is dead. */
const CLI = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const file = new URL('./claims.json', import.meta.url);
appendFileSync(new URL('./calls.log', import.meta.url), args.join(' ') + '\\n');
const claims = JSON.parse(readFileSync(file, 'utf8'));
if (args[1] === 'release') {
  let alive = true;
  try { process.kill(claims[0].owner.pid, 0); } catch { alive = false; }
  if (alive) process.exit(1);
  if (claims[0].releaseFails) { writeFileSync(file, '[]'); process.exit(1); }
  writeFileSync(file, '[]');
}
const stale = ({ classification }) => /^owner-/.test(classification);
const hidden = args.includes('--stale')
  ? {}
  : { hiddenStaleClaims: claims.filter(stale).length + (claims[0]?.appearsLater ? 1 : 0) };
const listed = claims.filter((claim) => stale(claim) === args.includes('--stale'));
console.log(JSON.stringify({ success: true, data: { claims: listed, ...hidden, devices: [] } }));
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function fixture(t: TestContext, options: { script?: string; launch?: string[] } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'agent-device-claim-'));
  const daemonFile = path.join(
    home,
    options.script ?? 'node_modules/agent-device/dist/src/internal/daemon.js',
  );
  mkdirSync(path.dirname(daemonFile), { recursive: true });
  writeFileSync(daemonFile, 'setInterval(() => {}, 1000);\n');
  // The intermediate shell exits, so the daemon is re-parented to pid 1 like a real one.
  const pid = Number(
    execFileSync(
      '/bin/sh',
      [
        '-c',
        '"$0" "$@" >/dev/null 2>&1 & echo $!',
        process.execPath,
        ...(options.launch ?? []),
        daemonFile,
      ],
      {
        encoding: 'utf8',
      },
    ),
  );
  t.after(() => {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(home, { recursive: true, force: true });
  });
  const cliPath = path.join(home, 'cli.mjs');
  writeFileSync(cliPath, CLI);
  const started = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }).stdout.trim();
  const claim = (overrides: Record<string, unknown> = {}, udid = UDID) => ({
    deviceKey: keyOf(udid),
    classification: 'owner-state-dir-gone',
    device: { id: udid, appleOs: 'ios', kind: 'simulator', name: 'mm-1', platform: 'ios' },
    owner: {
      session: 'preflight',
      workspace: home,
      stateDir: path.join(home, 'deleted-checkout'),
      pid,
      startTime: `posix:${Date.parse(started)}`,
      ...overrides,
    },
  });
  const claimsFile = path.join(home, 'claims.json');
  const setClaims = (claims: unknown[]) => writeFileSync(claimsFile, JSON.stringify(claims));
  let opens = 0;
  const refusal = (classification = 'owner-state-dir-gone') =>
    Object.assign(new Error('mm-1 has an ownership claim that could not be verified.'), {
      code: 'DEVICE_IN_USE',
      details: {
        reason: 'DEVICE_CLAIM_OWNER_UNCERTAIN',
        classification,
        deviceKey: keyOf(UDID),
      },
    });
  const unused = async (): Promise<never> => assert.fail('only open is exercised');
  /** Opens while no claim is recorded, and is refused as agent-device refuses otherwise. */
  const client = (classification?: string): AgentDeviceClientLike => ({
    apps: {
      open: async () => {
        opens += 1;
        if (JSON.parse(readFileSync(claimsFile, 'utf8')).length) throw refusal(classification);
      },
    },
    interactions: { press: unused, fill: unused, scroll: unused, swipe: unused, pan: unused },
    command: { wait: unused, keyboard: unused },
    capture: { snapshot: unused, screenshot: unused },
    sessions: { close: unused },
  });
  const calls = () => {
    const file = path.join(home, 'calls.log');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  };
  return {
    home,
    pid,
    claim,
    setClaims,
    calls,
    opens: () => opens,
    open: (classification?: string) =>
      createAgentDeviceUiTransport({
        platform: 'ios',
        device: UDID,
        app: 'net.siteed.farmslot.development',
        session: 'reclaim',
        client: client(classification),
        cliPath,
      }).open(),
  };
}

test('an orphaned daemon whose state directory is gone is stopped, released and the open retried once', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const device = fixture(t);
  device.setClaims([device.claim()]);

  await device.open();

  assert.equal(alive(device.pid), false);
  assert.equal(device.opens(), 2);
  assert.deepEqual(device.calls(), [
    'device status --stale --json',
    'device status --json',
    `device release --platform ios --udid ${UDID} --stale`,
  ]);
});

for (const [name, claims, classification] of [
  ['the state directory still exists', (d) => [d.claim({ stateDir: d.home })]],
  ['no comparable start time was recorded', (d) => [d.claim({ startTime: null })]],
  ['the start time is a Linux identity', (d) => [d.claim({ startTime: 'linux:boot:42' })]],
  [
    'the daemon also holds a claim that is not stale',
    (d) => [d.claim(), { ...d.claim({}, OTHER_UDID), classification: 'unknown' }],
  ],
  [
    'another stale claim appears between the two reads',
    (d) => [{ ...d.claim(), appearsLater: true }],
  ],
  ['the owner pid was reused', (d) => [d.claim({ startTime: 'posix:1000' })]],
  ['the daemon also holds another device', (d) => [d.claim(), d.claim({}, OTHER_UDID)]],
  ['another claim cannot be read', (d) => [d.claim(), { classification: 'inconsistent' }]],
  ['only another device is orphaned', (d) => [d.claim({}, OTHER_UDID)]],
  ['the claim has a live owner', (d) => [d.claim()], 'live'],
] satisfies [string, (device: ReturnType<typeof fixture>) => unknown[], string?][]) {
  test(`nothing is stopped when ${name}`, async (t) => {
    const device = fixture(t);
    device.setClaims(claims(device));
    await assert.rejects(device.open(classification), { code: 'DEVICE_IN_USE' });
    assert.equal(alive(device.pid), true);
    assert.equal(device.opens(), 1);
    assert.ok(!device.calls().some((call) => call.startsWith('device release')));
  });
}

test('nothing is stopped when the owner pid is not an agent-device daemon', async (t) => {
  const device = fixture(t, { script: 'other-tool/server.js' });
  device.setClaims([device.claim()]);
  await assert.rejects(device.open(), { code: 'DEVICE_IN_USE' });
  assert.equal(alive(device.pid), true);
  assert.equal(device.opens(), 1);
});

test('nothing is stopped when Node runs other code and only names the daemon script', async (t) => {
  const device = fixture(t, { launch: ['--eval=setInterval(()=>{},1000)'] });
  device.setClaims([device.claim()]);
  await assert.rejects(device.open(), { code: 'DEVICE_IN_USE' });
  assert.equal(alive(device.pid), true);
});

test('a failed release still retries the open, whose own outcome stands', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => undefined);
  const device = fixture(t);
  device.setClaims([{ ...device.claim(), releaseFails: true }]);
  await device.open();
  assert.equal(device.opens(), 2);
  assert.match(String(warnings.mock.calls.at(-1)?.arguments[0]), /releasing the claim .* failed/);
});

test('the installed agent-device CLI is found through its import-only entry', async () => {
  assert.ok(existsSync(await installedCliPath()));
});
