// The drain of a remote node that dials its own loopback, when the gateway there does not listen
// on the host name this machine would use (bound to loopback and a tailnet address, LAN closed).
// Real HTTP servers and the real shell: `[::1]` stands in for that refused host name, and the
// deploy's run() for SSH, one remote shell parsing the command.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const warnBehindNodes = /^warn_behind_nodes\(\) \{\n[\s\S]*?^\}$/m.exec(
  readFileSync(path.join(scripts, 'deploy-node.sh'), 'utf8'),
)[0];

/**
 * A gateway's /health. `host` 127.0.0.1 leaves `[::1]` on the same port refusing connections.
 * `redirect` answers 302 to that URL, with the same body.
 */
async function gateway(t, instance, { host = '127.0.0.1', port = 0, redirect } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url !== '/health') return void res.writeHead(404).end();
    res.writeHead(redirect ? 302 : 200, {
      'Content-Type': 'application/json',
      ...(redirect && { Location: redirect }),
    });
    res.end(JSON.stringify({ status: 'ok', instance }));
  });
  server.listen({ port, host });
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

/** Drains the way deploy-node does and returns the gateway URL of each CLI call, by its purpose. */
async function deploy(t, { nodeUrl, targetIsLocal = false, profiles, refused = false }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-drain-loopback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.jsonl');
  const ssh = path.join(dir, 'ssh.log');
  // An operator's curl default on the node: the probe must not follow a redirect because of it.
  writeFileSync(path.join(dir, '.curlrc'), 'location\n');
  const cli = path.join(dir, 'farmslot.mjs');
  writeFileSync(
    cli,
    `import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv.join(' ') === '--json gateway list') console.log(${JSON.stringify(profiles ? JSON.stringify({ gateways: profiles }) : 'unreadable')});
else fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
if (argv.includes('status')) console.log(JSON.stringify({ nodes: [{ machine: 'other', freshness: 'behind' }] }));
`,
  );
  const child = spawn(
    'bash',
    [
      '-c',
      `set -euo pipefail
exec < /dev/null
run() { printf '%s\\n' "$1" >> ${JSON.stringify(ssh)}; bash -c "$1"; }
source ${JSON.stringify(path.join(scripts, 'lib/drain-gateway-url.sh'))}
DRAIN_CLI_ENTRY=${JSON.stringify(cli)} NODE_MACHINE_NAME=box1 NODE_GATEWAY_URL='${nodeUrl}'
DRAIN_GATEWAY_URL=$(drain_gateway_url "$NODE_GATEWAY_URL" ${targetIsLocal} '[::1]')
source ${JSON.stringify(path.join(scripts, 'deploy-node-drain.sh'))}
${warnBehindNodes}
drain_node_before_restart 45
warn_behind_nodes
false`,
    ],
    { env: { ...process.env, CURL_HOME: dir }, timeout: 20_000 },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const [status] = await once(child, 'close');
  assert.equal(status, 1, stderr);
  if (refused) {
    assert.equal(existsSync(log), false, 'no gateway was asked to drain');
    return { stderr };
  }
  assert.match(stdout, /also behind the gateway build: other/);
  const urls = Object.fromEntries(
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .map((argv) => [
        argv.includes('--cancel') ? 'cancel' : argv.includes('status') ? 'behind' : 'drain',
        argv[argv.indexOf('--url') + 1],
      ]),
  );
  return { urls, stdout, stderr, sshed: existsSync(ssh) ? readFileSync(ssh, 'utf8') : '' };
}

const everyCall = (url) => ({ drain: url, behind: url, cancel: url });

test('a refused host name falls back to the profile matching the node loopback instance', async (t) => {
  const port = await gateway(t, 'dev-instance');
  const prod = await gateway(t, 'prod-instance');
  const { urls, stdout, sshed } = await deploy(t, {
    nodeUrl: `ws://127.0.0.1:${port}`,
    profiles: [
      { name: 'prod', url: `ws://localhost:${prod}`, loggedIn: true, active: true },
      { name: 'tailnet', url: `ws://localhost:${port}`, loggedIn: true },
    ],
  });
  assert.deepEqual(urls, everyCall(`ws://localhost:${port}`));
  assert.match(stdout, /using profile 'tailnet' at localhost, the same gateway/);
  assert.match(sshed, new RegExp(`http://127\\.0\\.0\\.1:${port}/health`));
});

test('a stored profile for the refused host name does not hide the one that answers', async (t) => {
  const port = await gateway(t, 'dev-instance');
  const { urls } = await deploy(t, {
    nodeUrl: `ws://localhost:${port}`,
    profiles: [
      { name: 'lan', url: `ws://[::1]:${port}`, loggedIn: true, active: true },
      { name: 'tailnet', url: `ws://127.0.0.1:${port}`, loggedIn: true },
    ],
  });
  assert.deepEqual(urls, everyCall(`ws://127.0.0.1:${port}`));
});

test('a proxy URL on another port matches by the same instance, on the same path only', async (t) => {
  const port = await gateway(t, 'dev-instance');
  const serve = await gateway(t, 'dev-instance');
  const { urls } = await deploy(t, {
    nodeUrl: `ws://127.0.0.1:${port}`,
    profiles: [
      { name: 'other-path', url: `ws://localhost:${serve}/prod`, loggedIn: true, active: true },
      { name: 'serve', url: `ws://localhost:${serve}`, loggedIn: true },
    ],
  });
  assert.deepEqual(urls, everyCall(`ws://localhost:${serve}`));
});

for (const [why, instance, loggedIn] of [
  ['is another gateway', 'prod-instance', true],
  ['names no instance', undefined, true],
  ['is logged out', 'dev-instance', false],
])
  test(`a refused host name never drains through a profile that ${why}`, async (t) => {
    const port = await gateway(t, 'dev-instance');
    const other = await gateway(t, instance);
    const { urls, stdout, stderr } = await deploy(t, {
      nodeUrl: `ws://127.0.0.1:${port}`,
      profiles: [{ name: 'prod', url: `ws://localhost:${other}`, loggedIn, active: true }],
    });
    assert.deepEqual(urls, everyCall(`ws://[::1]:${port}`));
    assert.doesNotMatch(stdout, /using profile/);
    assert.match(stderr, /no logged-in profile reaches the gateway the node dials/);
  });

test('a node loopback that answers nothing proves no profile', async (t) => {
  const closed = http.createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const other = await gateway(t, 'prod-instance');
  const { urls } = await deploy(t, {
    nodeUrl: `ws://127.0.0.1:${port}`,
    profiles: [{ name: 'prod', url: `ws://localhost:${other}`, loggedIn: true, active: true }],
  });
  assert.deepEqual(urls, everyCall(`ws://[::1]:${port}`));
});

test('a redirect on the node loopback proves no profile', async (t) => {
  const prod = await gateway(t, 'prod-instance');
  const port = await gateway(t, 'prod-instance', { redirect: `http://127.0.0.1:${prod}/health` });
  const { urls } = await deploy(t, {
    nodeUrl: `ws://127.0.0.1:${port}`,
    profiles: [{ name: 'prod', url: `ws://localhost:${prod}`, loggedIn: true, active: true }],
  });
  assert.deepEqual(urls, everyCall(`ws://[::1]:${port}`));
});

test('a host name that answers as another gateway is never drained', async (t) => {
  const port = await gateway(t, 'dev-instance');
  await gateway(t, 'prod-instance', { host: '::1', port });
  const lan = { name: 'lan', url: `ws://[::1]:${port}`, loggedIn: true, active: true };
  const nodeUrl = `ws://127.0.0.1:${port}`;
  // `undefined`: the CLI's profile list is unreadable.
  for (const profiles of [[lan], [], undefined]) {
    const { stderr } = await deploy(t, { nodeUrl, profiles, refused: true });
    assert.match(stderr, /it is not the gateway box1 registers with/);
  }
  const { urls } = await deploy(t, {
    nodeUrl,
    profiles: [lan, { name: 'tailnet', url: nodeUrl, loggedIn: true }],
  });
  assert.deepEqual(urls, everyCall(nodeUrl));
});

test('a host name that answers keeps its stored profile', async (t) => {
  // Bound to every address, so `[::1]` answers too.
  const port = await gateway(t, 'dev-instance', { host: '::' });
  const { urls } = await deploy(t, {
    nodeUrl: `ws://127.0.0.1:${port}`,
    profiles: [
      { name: 'tailnet', url: `ws://localhost:${port}`, loggedIn: true, active: true },
      { name: 'lan', url: `ws://[::1]:${port}`, loggedIn: true },
    ],
  });
  assert.deepEqual(urls, everyCall(`ws://[::1]:${port}`));
});

test('a local target keeps its own loopback and runs no probe on the node', async (t) => {
  const port = await gateway(t, 'dev-instance');
  const nodeUrl = `ws://127.0.0.1:${port}`;
  const { urls, sshed } = await deploy(t, {
    nodeUrl,
    targetIsLocal: true,
    profiles: [{ name: 'local', url: nodeUrl, loggedIn: true, active: true }],
  });
  assert.deepEqual(urls, everyCall(nodeUrl));
  assert.equal(sshed, '');
});
