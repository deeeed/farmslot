// deploy-node's pre-restart drain (deploy-node-drain.sh), run the way deploy-node sources it: under
// `set -euo pipefail` with a stand-in farmslot CLI that records each call and its gateway URL.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const lib = fileURLToPath(new URL('./deploy-node-drain.sh', import.meta.url));
const DEPLOYED = 'ws://localhost:7801';

// profiles is what `gateway list` answers first; profilesLater (an operator editing the store
// mid-deploy) what it answers after that.
function harness(
  t,
  { drainFails = false, gatewayUrl = DEPLOYED, profiles = [], profilesLater = profiles } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-drain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.jsonl');
  const cli = path.join(dir, 'farmslot.mjs');
  writeFileSync(
    cli,
    `import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv.join(' ') === '--json gateway list') {
  const listed = ${JSON.stringify(path.join(dir, 'listed'))};
  const gateways = fs.existsSync(listed) ? ${JSON.stringify(profilesLater)} : ${JSON.stringify(profiles)};
  fs.writeFileSync(listed, '');
  console.log(JSON.stringify({ gateways }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
if (${drainFails} && !argv.includes('--cancel')) { console.error('gateway unreachable'); process.exit(1); }
`,
  );
  // Async: the fixture gateways' /health servers answer from this process while the shell runs.
  const run = async (body) => {
    const child = spawn(
      'bash',
      [
        '-c',
        `set -euo pipefail
DRAIN_CLI_ENTRY=${JSON.stringify(cli)} DRAIN_GATEWAY_URL=${gatewayUrl} NODE_MACHINE_NAME=mini
# deploy-node's local run(), on a Linux target whose service manager only logs.
REMOTE_OS=Linux REMOTE_HOME=${JSON.stringify(dir)}
run() { eval "$1"; }
systemctl() { echo "$*" >> ${JSON.stringify(path.join(dir, 'systemctl.log'))}; }
source ${JSON.stringify(lib)}
${body}`,
      ],
      // The operator's shell may point the CLI at another gateway; the drain never follows it.
      {
        env: { ...process.env, FARMSLOT_URL: 'ws://localhost:7777' },
        // A regression that hangs the shell fails the test instead of the suite.
        timeout: 15_000,
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const [status] = await once(child, 'close');
    return { status, stdout, stderr };
  };
  // Every call names the same hold id the deploy generated; it reads back as HOLD.
  const calls = () => {
    const argvs = existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const ids = new Set(argvs.map((argv) => argv[argv.indexOf('--hold-id') + 1]));
    assert.ok(ids.size <= 1, `one hold id per deploy, got ${[...ids]}`);
    for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/);
    return argvs.map((argv) => argv.map((arg) => (ids.has(arg) ? 'HOLD' : arg)));
  };
  return { dir, run, calls };
}

const begin = [
  '--url',
  DEPLOYED,
  'node',
  'drain',
  'mini',
  '--drain-timeout',
  '45',
  '--reason',
  'deploy-node.sh',
  '--hold-id',
  'HOLD',
];
// The cleanup cancels only the hold this deploy opened, never one another operator holds.
const cancel = ['--url', DEPLOYED, 'node', 'drain', 'mini', '--cancel', '--hold-id', 'HOLD'];

test('a deploy that fails after the drain cancels it on the deployed gateway', async (t) => {
  const { run, calls } = harness(t);
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, 'the failure status survives the trap');
  assert.match(result.stderr, /cancelling the drain on mini/);
  assert.deepEqual(calls(), [begin, cancel]);
});

test('a local run command that fails after the drain still cancels it', async (t) => {
  // The errexit comes from inside run's eval, as with a failed local service reload or verify.
  const { run, calls } = harness(t);
  const result = await run('drain_node_before_restart 45\nrun false');
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /can only be used in a function/);
  assert.deepEqual(calls(), [begin, cancel]);
});

test('a verified restart keeps the drain for the new node to clear', async (t) => {
  const { run, calls } = harness(t);
  const result = await run('drain_node_before_restart 45\nDRAIN_HELD=false');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [begin]);
});

test('an interrupted deploy cancels the drain', async (t) => {
  const { run, calls } = harness(t);
  const result = await run('drain_node_before_restart 45\nkill -INT $$');
  assert.equal(result.status, 130);
  assert.deepEqual(calls(), [begin, cancel]);
});

test('a failed drain stops the deploy before the restart and leaves the cancel to the CLI', async (t) => {
  const { dir, run, calls } = harness(t, { drainFails: true });
  const restarted = path.join(dir, 'restarted');
  const result = await run(`drain_node_before_restart 45\ntouch ${JSON.stringify(restarted)}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gateway unreachable/);
  assert.equal(existsSync(restarted), false, 'the service is never restarted');
  assert.deepEqual(calls(), [begin]);
});

test('a failed drain leaves the legacy farmslot-agent service and dir untouched', async (t) => {
  const { dir, run, calls } = harness(t, { drainFails: true });
  mkdirSync(path.join(dir, 'farmslot-agent'));
  const result = await run('prepare_service_replacement true 45');
  assert.equal(result.status, 1);
  assert.ok(existsSync(path.join(dir, 'farmslot-agent')), 'the old install stays');
  assert.equal(
    existsSync(path.join(dir, 'systemctl.log')),
    false,
    'the old service is never stopped',
  );
  assert.deepEqual(calls(), [begin]);
});

test('the legacy farmslot-agent service is removed only after the drain holds', async (t) => {
  const { dir, run, calls } = harness(t);
  mkdirSync(path.join(dir, 'farmslot-agent'));
  const result = await run('prepare_service_replacement true 45\nDRAIN_HELD=false');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [begin]);
  assert.equal(existsSync(path.join(dir, 'farmslot-agent')), false);
  assert.match(readFileSync(path.join(dir, 'systemctl.log'), 'utf8'), /stop farmslot-agent/);
});

// A fixture gateway's unauthenticated /health. The instance id may differ by the Host header the
// client dialed, to stand in for two gateway processes behind one port; `{ redirect }` answers 302.
async function healthServer(t, instanceFor) {
  const server = http.createServer((req, res) => {
    const instance = instanceFor(new URL(`http://${req.headers.host}`).hostname);
    if (req.url !== '/health' || !instance) return void res.writeHead(404).end();
    if (instance.redirect) return void res.writeHead(302, { Location: instance.redirect }).end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', instance }));
  });
  server.listen(0);
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

const drainVia = (target) => [...target, ...begin.slice(2)];
const cancelVia = (target) => [...target, ...cancel.slice(2)];

test('without a profile for the node URL, the drain and its cancel use a same-gateway profile', async (t) => {
  const port = await healthServer(t, () => 'gateway-one');
  const { run, calls } = harness(t, {
    gatewayUrl: `ws://127.0.0.1:${port}`,
    profiles: [
      { name: 'prod-gw', url: `ws://localhost:${port + 1}`, loggedIn: true, active: true },
      { name: 'tailnet-dev', url: `ws://localhost:${port}`, loggedIn: true },
    ],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /using profile 'tailnet-dev' at localhost, the same gateway/);
  const target = ['--url', `ws://localhost:${port}`];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

test('the cancel goes to the URL the drain verified, even if the profiles change mid-deploy', async (t) => {
  const port = await healthServer(t, () => 'gateway-one');
  const { run, calls } = harness(t, {
    gatewayUrl: `ws://127.0.0.1:${port}`,
    profiles: [{ name: 'tailnet-dev', url: `ws://localhost:${port}`, loggedIn: true }],
    profilesLater: [{ name: 'tailnet-dev', url: `ws://localhost:${port + 1}`, loggedIn: true }],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', `ws://localhost:${port}`];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

test('a proven same-gateway profile wins over an active one whose identity is unknown', async (t) => {
  const port = await healthServer(t, (host) => (host === 'localhost' ? undefined : 'one'));
  const { run, calls } = harness(t, {
    gatewayUrl: `ws://127.0.0.1:${port}`,
    profiles: [
      { name: 'silent', url: `ws://localhost:${port}`, loggedIn: true, active: true },
      { name: 'ipv6-dev', url: `ws://[::1]:${port}`, loggedIn: true },
    ],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', `ws://[::1]:${port}`];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

test('a profile storing the node URL wins over a same-gateway alias', async (t) => {
  const port = await healthServer(t, () => 'gateway-one');
  const gatewayUrl = `ws://127.0.0.1:${port}`;
  const { run, calls } = harness(t, {
    gatewayUrl,
    profiles: [
      { name: 'tailnet-dev', url: `ws://localhost:${port}`, loggedIn: true, active: true },
      { name: 'exact-dev', url: gatewayUrl, loggedIn: true },
    ],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', gatewayUrl];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

for (const [why, instanceFor, loggedIn] of [
  ['answers as another gateway process', (host) => (host === 'localhost' ? 'two' : 'one'), true],
  ['does not answer /health', (host) => (host === 'localhost' ? undefined : 'one'), true],
  ['is logged out', () => 'one', false],
  [
    'redirects /health to the node URL host',
    (host) => (host === 'localhost' ? { redirect: 'http://127.0.0.1:PORT/health' } : 'one'),
    true,
  ],
])
  test(`the drain keeps the node URL when the other-host profile ${why}`, async (t) => {
    let port;
    port = await healthServer(t, (host) => {
      const instance = instanceFor(host);
      return instance?.redirect ? { redirect: instance.redirect.replace('PORT', port) } : instance;
    });
    const gatewayUrl = `ws://127.0.0.1:${port}`;
    const { run, calls } = harness(t, {
      gatewayUrl,
      profiles: [{ name: 'tailnet-dev', url: `ws://localhost:${port}`, loggedIn }],
    });
    const result = await run('drain_node_before_restart 45\nfalse');
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /using profile/);
    const target = ['--url', gatewayUrl];
    assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
  });

test('the drain never invokes a profile URL whose control characters the URL parser strips', async (t) => {
  const port = await healthServer(t, () => 'one');
  const digits = String(port);
  const gatewayUrl = `ws://127.0.0.1:${port}`;
  const { run, calls } = harness(t, {
    gatewayUrl,
    profiles: [
      {
        name: 'broken',
        url: `ws://localhost:${digits.slice(0, -1)}\n${digits.slice(-1)}`,
        loggedIn: true,
      },
    ],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', gatewayUrl];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

test('a logged-out active profile shadows a logged-in duplicate of its URL, as in the CLI', async (t) => {
  const port = await healthServer(t, () => 'one');
  const gatewayUrl = `ws://127.0.0.1:${port}`;
  const { run, calls } = harness(t, {
    gatewayUrl,
    profiles: [
      { name: 'fresh', url: `ws://localhost:${port}`, loggedIn: true },
      { name: 'stale', url: `ws://localhost:${port}`, loggedIn: false, active: true },
    ],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', gatewayUrl];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

test('the drain never takes a same-gateway profile on another path', async (t) => {
  const port = await healthServer(t, () => 'one');
  const gatewayUrl = `ws://127.0.0.1:${port}/`;
  const { run, calls } = harness(t, {
    gatewayUrl,
    profiles: [{ name: 'proxied', url: `ws://localhost:${port}//`, loggedIn: true }],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', gatewayUrl];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

test('the drain never crosses to the same gateway process on another port', async (t) => {
  // One process answering both ports stands in for the worst case; the port alone rules it out.
  const port = await healthServer(t, () => 'one');
  const other = await healthServer(t, () => 'one');
  const gatewayUrl = `ws://127.0.0.1:${port}`;
  const { run, calls } = harness(t, {
    gatewayUrl,
    profiles: [{ name: 'prod-gw', url: `ws://localhost:${other}`, loggedIn: true, active: true }],
  });
  const result = await run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, result.stderr);
  const target = ['--url', gatewayUrl];
  assert.deepEqual(calls(), [drainVia(target), cancelVia(target)]);
});

// deploy-node's own launchd and systemd service-file writes, as a local deploy evals them. Their
// temp file sets an EXIT trap; it must never replace the deploy's undrain trap.
const serviceWrites = [
  ...readFileSync(fileURLToPath(new URL('./deploy-node.sh', import.meta.url)), 'utf8').matchAll(
    /^\s*(run "\(?umask 077;.*") << (PLIST|UNIT)$/gm,
  ),
].map(([, command, kind]) => ({ command, kind }));

test('deploy-node has one service write per platform', () => {
  assert.deepEqual(
    serviceWrites.map((write) => write.kind),
    ['PLIST', 'UNIT'],
  );
});

for (const { command, kind } of serviceWrites)
  test(`a deploy that fails after its ${kind === 'PLIST' ? 'launchd' : 'systemd'} service write still cancels the drain`, async (t) => {
    const { dir, run, calls } = harness(t);
    // Written under the test dir: a reassigned HOME does not reliably steer the shell's `~`.
    const local = command.replaceAll('~/', `${dir}/`);
    assert.doesNotMatch(local, /~/);
    const result = await run(`drain_node_before_restart 45
PLIST_REL=Library/LaunchAgents/fixture.plist UNIT_DIR=.config/systemd/user UNIT_NAME=fixture-node
${local} <<< 'service definition'
false`);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(calls(), [begin, cancel], 'the undrain trap survived the service write');
    const written =
      kind === 'PLIST'
        ? 'Library/LaunchAgents/fixture.plist'
        : '.config/systemd/user/fixture-node.service';
    assert.equal(readFileSync(path.join(dir, written), 'utf8'), 'service definition\n');
  });
