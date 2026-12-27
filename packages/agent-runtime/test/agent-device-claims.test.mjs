// Real processes: each daemon is a detached node process running a daemon.js under an agent-device
// package path, and `ps`, `kill` and the CLI spawn are the real ones. Only the CLI's claim store
// and `xcrun simctl list` are fixtures, in the JSON agent-device 0.21.45 and simctl print.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { main } from '../scripts/agent-device-claims.mjs';

const UDID = '699912B9-4B29-4C75-841D-D4A307E801AF';
const SIBLING = '2A68C927-6FAF-48E1-84D0-F03EE34F00A9';

/** `release --stale` settles only the named device, and only once its owner is dead. */
const CLI = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const file = new URL('../claims.json', import.meta.url);
appendFileSync(new URL('../calls.log', import.meta.url), args.join(' ') + '\\n');
let claims = JSON.parse(readFileSync(file, 'utf8'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
if (args[1] === 'release') {
  const udid = args[args.indexOf('--udid') + 1];
  claims = claims.filter((claim) => claim.device?.id !== udid || alive(claim.owner.pid));
  writeFileSync(file, JSON.stringify(claims));
}
const stale = ({ classification }) => /^owner-/.test(classification);
const only = args.includes('--stale');
console.log(JSON.stringify({ success: true, data: {
  claims: claims.filter((claim) => stale(claim) === only),
  ...(only ? {} : { hiddenStaleClaims: claims.filter(stale).length }),
} }));
`;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function fixture(t, { platform = 'darwin', cli = CLI } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'agent-device-claims-')));
  const pkg = path.join(root, 'node_modules/agent-device');
  const write = (file, text) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write(path.join(pkg, 'package.json'), '{"name":"agent-device","version":"0.21.45"}');
  write(path.join(pkg, 'bin/agent-device.mjs'), cli);
  const simulators = [
    { name: 'slot-sim', udid: UDID, state: 'Booted' },
    { name: 'twin', udid: SIBLING, state: 'Shutdown' },
    { name: 'twin', udid: 'other-twin', state: 'Shutdown' },
  ];
  const xcrun = write(
    path.join(root, 'bin/xcrun'),
    `#!/bin/sh\necho '${JSON.stringify({ devices: { ios: simulators } })}'\n`,
  );
  chmodSync(xcrun, 0o755);
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...previous, value: platform });
  const PATH = process.env.PATH;
  process.env.PATH = `${path.dirname(xcrun)}${path.delimiter}/usr/bin${path.delimiter}/bin`;
  const pids = [];
  t.after(() => {
    Object.defineProperty(process, 'platform', previous);
    process.env.PATH = PATH;
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  /** The intermediate shell exits, so the daemon is re-parented to pid 1 like a real one. */
  const daemon = (script = 'node_modules/agent-device/dist/src/internal/daemon.js') => {
    const file = write(path.join(root, script), 'setInterval(() => {}, 1000);\n');
    const launch = '"$0" "$1" >/dev/null 2>&1 & echo $!';
    const pid = Number(
      execFileSync('/bin/sh', ['-c', launch, process.execPath, file], { encoding: 'utf8' }),
    );
    pids.push(pid);
    return pid;
  };
  const claim = (pid, classification, udid = UDID, owner = {}) => {
    const started = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).stdout.trim();
    return {
      deviceKey: `local:apple:ios:${udid}`,
      classification,
      device: { id: udid, platform: 'ios' },
      owner: { stateDir: root, pid, startTime: `posix:${Date.parse(started)}`, ...owner },
    };
  };
  const file = path.join(pkg, 'claims.json');
  const calls = path.join(pkg, 'calls.log');
  return {
    root,
    daemon,
    claim,
    setClaims: (...claims) => write(file, JSON.stringify(claims)),
    claims: () => JSON.parse(readFileSync(file, 'utf8')),
    /** `xcrun simctl list` leaves these claims behind, as an open during it would. */
    claimDuringSimctl: (...claims) => {
      const next = write(path.join(root, 'next.json'), JSON.stringify(claims));
      writeFileSync(xcrun, readFileSync(xcrun, 'utf8') + `cp '${next}' '${file}'\n`);
    },
    released: () => existsSync(calls) && /device release/.test(readFileSync(calls, 'utf8')),
    free: (request = {}) => main({ simulator: 'slot-sim', providerRoot: root, ...request }),
  };
}

for (const classification of ['live', 'owner-state-dir-gone', 'owner-daemon-superseded']) {
  test(`a ${classification} daemon is stopped and released; a sibling's daemon and claim stay`, async (t) => {
    const slot = fixture(t);
    const [pid, sibling] = [slot.daemon(), slot.daemon()];
    const kept = slot.claim(sibling, 'live', SIBLING);
    slot.setClaims(slot.claim(pid, classification), kept);

    assert.deepEqual(await slot.free(), { outcome: 'free', stopped: [pid] });
    assert.equal(alive(pid), false);
    assert.equal(alive(sibling), true);
    assert.deepEqual(slot.claims(), [kept]);
  });
}

test('the claim of a dead owner is released without stopping anything', async (t) => {
  const slot = fixture(t);
  const pid = slot.daemon();
  const claim = slot.claim(pid, 'owner-process-dead');
  process.kill(pid, 'SIGKILL');
  slot.setClaims(claim);
  assert.deepEqual(await slot.free(), { outcome: 'free', stopped: [] });
  assert.deepEqual(slot.claims(), []);
});

for (const [name, claims, detail] of [
  [
    'it also holds a sibling simulator',
    (slot, pid) => [slot.claim(pid, 'live'), slot.claim(pid, 'live', SIBLING)],
    /also holds another device/,
  ],
  [
    'its stale claim hides a sibling simulator',
    (slot, pid) => [slot.claim(pid, 'live'), slot.claim(pid, 'owner-state-dir-gone', SIBLING)],
    /also holds another device/,
  ],
  [
    'another claim cannot be read',
    (slot, pid) => [slot.claim(pid, 'live'), { classification: 'inconsistent' }],
    /cannot be read/,
  ],
  [
    'the pid was reused',
    (slot, pid) => [slot.claim(pid, 'live', UDID, { startTime: 'posix:1000' })],
    /not verifiably/,
  ],
  [
    'the start time is a Linux identity',
    (slot, pid) => [slot.claim(pid, 'live', UDID, { startTime: 'linux:boot:42' })],
    /not verifiably/,
  ],
  ['its liveness is unknown', (slot, pid) => [slot.claim(pid, 'unknown')], /its owner is unknown/],
]) {
  test(`a daemon is left running when ${name}`, async (t) => {
    const slot = fixture(t);
    const pid = slot.daemon();
    slot.setClaims(...claims(slot, pid));
    const result = await slot.free();
    assert.equal(result.outcome, 'held');
    assert.deepEqual(result.stopped, []);
    assert.match(result.detail, detail);
    assert.equal(alive(pid), true);
    assert.equal(slot.released(), false);
  });
}

test('a sibling claimed while the simulator is looked up keeps the daemon running', async (t) => {
  const slot = fixture(t);
  const pid = slot.daemon();
  slot.setClaims(slot.claim(pid, 'live'));
  slot.claimDuringSimctl(slot.claim(pid, 'live'), slot.claim(pid, 'live', SIBLING));
  assert.match((await slot.free()).detail, /also holds another device/);
  assert.equal(alive(pid), true);
});

test('a process that is not an agent-device daemon is left running', async (t) => {
  const slot = fixture(t);
  const pid = slot.daemon('other-tool/daemon.js');
  slot.setClaims(slot.claim(pid, 'live'));
  assert.equal((await slot.free()).outcome, 'held');
  assert.equal(alive(pid), true);
});

test('only claims on the slot simulator count, by UDID as by name', async (t) => {
  const slot = fixture(t);
  const sibling = slot.daemon();
  slot.setClaims(slot.claim(sibling, 'owner-state-dir-gone', SIBLING));
  for (const simulator of ['slot-sim', UDID])
    assert.deepEqual(await slot.free({ simulator }), { outcome: 'free', stopped: [] });
  assert.equal(alive(sibling), true);
  assert.equal(slot.released(), false);
});

test('nothing is inspected or stopped where that is not possible', async (t) => {
  const slot = fixture(t);
  slot.setClaims();
  assert.match((await slot.free({ simulator: 'twin' })).detail, /no single simulator/);
  assert.match(
    (await slot.free({ providerRoot: path.join(slot.root, 'absent') })).detail,
    /not installed/,
  );
  const old = fixture(t, { cli: 'console.log("{}"); process.exit(1);' });
  assert.match((await old.free()).detail, /agent-device 0\.21\.45 at .* reported no claims/);
});

test('Linux is skipped: a claim there records no start time ps can confirm', async (t) => {
  const slot = fixture(t, { platform: 'linux' });
  const pid = slot.daemon();
  slot.setClaims(slot.claim(pid, 'live'));
  assert.equal((await slot.free()).outcome, 'skipped');
  assert.equal(alive(pid), true);
});
