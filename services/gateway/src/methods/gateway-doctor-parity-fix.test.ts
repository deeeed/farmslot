// End to end: the real CLI, the real parity checks and the real node probe, against node homes in
// a temporary directory that stand-in ssh and scp reach by host name. No real host is contacted.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { WebSocketServer } from 'ws';

import { gatewayBuild } from '../fleet/peer-versions.js';

import { nodeParitySection } from './gateway-doctor-parity.js';

const repoFile = (name: string) => fileURLToPath(new URL(`../../../../${name}`, import.meta.url));
const PROBE = repoFile('scripts/lib/node-parity-probe.mjs');
const CLI = repoFile('packages/cli/bin/farmslot.mjs');
const SECRET = 'canary-secret-value';
const run = promisify(execFile);

interface FixEnvelope {
  exitCode: number;
  data: {
    ok: boolean;
    plan: { actions: { check: string }[]; manual: { check: string; machine: string }[] };
    applied: { check: string }[];
    failed: { check: string; error: string }[];
    before: { summary: { fail: number } };
    after: { summary: { fail: number } } | null;
  };
}

/** `ssh` runs the command in the host's home; `scp -3p` copies between two homes. */
const FAKE_SSH = `#!/bin/bash
while [[ "$1" == -* ]]; do [[ "$1" == -o ]] && shift; shift; done
host="$1"; shift
echo "ssh $host $*" >> "$FLEET/calls.log"
cd "$FLEET/$host" && HOME="$FLEET/$host" PATH="$FLEET/bin:/usr/bin:/bin" exec /bin/sh -c "$*"
`;
const FAKE_SCP = `#!/bin/bash
while [[ "$1" == -* ]]; do [[ "$1" == -o ]] && shift; shift; done
echo "scp $1 $2" >> "$FLEET/calls.log"
exec cp -p "$FLEET/\${1%%:*}/\${1#*:}" "$FLEET/\${2%%:*}/\${2#*:}"
`;
const FAKE_COREPACK = `#!/bin/sh
[ "$1 $2 $4" = "enable --install-directory yarn" ] || exit 9
mkdir -p "$3/../lib/corepack" && : > "$3/../lib/corepack/yarn.js" && ln -sf ../lib/corepack/yarn.js "$3/yarn"
`;

async function fleet(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'node-parity-fix-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, content: string, mode = 0o600) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    chmodSync(file, mode);
  };
  write('bin/ssh', FAKE_SSH, 0o755);
  write('bin/scp', FAKE_SCP, 0o755);
  write('bin/claude', '#!/bin/sh\ncat "$HOME/claude.json"\n', 0o755);
  write('bin/capture-helper', '#!/bin/sh\ncat "$HOME/helper.json"\n', 0o755);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    }).trim();
  const machines = ['a', 'b', 'c'];
  for (const name of machines) {
    write(`${name}/claude.json`, '{"loggedIn":true}');
    write(`${name}/helper.json`, '{"version":"0.4.2"}');
    write(`${name}/node bin/node`, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, 0o755);
    write(`${name}/node bin/corepack`, FAKE_COREPACK, 0o755);
  }
  for (const name of ['a', 'b']) {
    write(`${name}/.config/litellm/api-key`, SECRET);
    write(`${name}/.pi/agent/models.json`, `{"apiKey":"${SECRET}"}`);
  }
  return { root, machines, write, git };
}

/** Serves the CLI: the parity section from probing the homes, and node deploys. */
async function gateway(t: TestContext, root: string, machines: string[]) {
  const deployed: string[] = [];
  const probe = async (machine: string) => {
    const script = `import { main } from ${JSON.stringify(PROBE)}; console.log(JSON.stringify(await main(JSON.parse(process.argv[1]))));`;
    const request = { nodeBins: { CORE_NODE_BIN: '~/node bin' }, skillsDir: '~/my skills' };
    const env = { HOME: path.join(root, machine), PATH: `${root}/bin:/usr/bin:/bin`, FLEET: root };
    // As the gateway does: the helper is asked for on its own, the other facts together.
    const [all, helper] = await Promise.all(
      [request, { ...request, captureHelperOnly: true }].map(async (params) => {
        const args = ['--input-type=module', '-e', script, JSON.stringify(params)];
        return JSON.parse((await run(process.execPath, args, { env })).stdout);
      }),
    );
    const facts = { ...all, ...helper };
    return {
      machine,
      host: machine,
      skillsDir: '~/my skills',
      deploy: { instance: 'prod' as const },
      build: gatewayBuild,
      facts,
    };
  };
  const answer = async (method: string, params: { machine?: string }) => {
    if (method === 'nodes.deploy') {
      const machine = String(params.machine);
      deployed.push(machine);
      writeFileSync(path.join(root, machine, 'helper.json'), '{"version":"0.4.2"}');
      return { machine, success: true, output: 'deployed' };
    }
    if (method !== 'gateway.doctor') return {};
    const section = await nodeParitySection(() => Promise.all(machines.map(probe)));
    const fail = section.checks.filter(({ ok }) => !ok).length;
    return { sections: [section], summary: { ok: 0, warn: 0, fail } };
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  server.on('connection', (socket) => {
    socket.on('message', async (data) => {
      const { id, method, params } = JSON.parse(String(data));
      try {
        const payload = await answer(method, params ?? {});
        socket.send(JSON.stringify({ type: 'res', id, ok: true, payload }));
      } catch (error) {
        const failure = { code: 'TEST', message: String(error) };
        socket.send(JSON.stringify({ type: 'res', id, ok: false, error: failure }));
      }
    });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `ws://127.0.0.1:${address.port}`;
  const doctor = async (...args: string[]) => {
    const argv = [CLI, '--url', url, '--json', 'doctor', '--nodes', ...args];
    const env = {
      ...process.env,
      FARMSLOT_HOME: path.join(root, 'operator'),
      FLEET: root,
      PATH: `${root}/bin:${process.env.PATH}`,
    };
    const result = await run(process.execPath, argv, { env }).catch(
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    const code = 'code' in result ? result.code : 0;
    const text = result.stdout + result.stderr;
    assert.ok(!text.includes(SECRET), 'a secret reached the output');
    return { code, envelope: JSON.parse(result.stdout) as FixEnvelope };
  };
  return { doctor, deployed };
}

const REPAIRED = ['yarn:CORE_NODE_BIN', 'litellm-key', 'models-json', 'skills', 'capture-helper'];
const names = (items: { check: string }[]) => items.map(({ check }) => check);

/** Nodes a and b match; c lacks or differs in everything the checks compare but its Node. */
async function driftedFleet(t: TestContext) {
  const fixture = await fleet(t);
  const { root, machines, write, git } = fixture;
  for (const name of ['a', 'b']) {
    const bin = `${root}/${name}/node bin`;
    execFileSync(`${bin}/corepack`, ['enable', '--install-directory', bin, 'yarn']);
  }
  // `origin` has two commits: a and b are on the second, c on the first.
  const origin = path.join(root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(root, 'clone', '-q', origin, 'c/my skills');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'two');
  for (const name of ['a', 'b']) git(root, 'clone', '-q', origin, `${name}/my skills`);
  write('c/claude.json', '{"loggedIn":false}');
  write('c/helper.json', '{"version":"0.3.0"}');
  const log = `${root}/calls.log`;
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  return { ...fixture, ...(await gateway(t, root, machines)), calls };
}

test('doctor --nodes --fix --dry-run plans every repair and touches no node', async (t) => {
  const { root, doctor, deployed, calls } = await driftedFleet(t);
  const { code, envelope } = await doctor('--fix', '--dry-run');
  assert.equal(code, 1);
  assert.deepEqual(names(envelope.data.plan.actions), REPAIRED);
  assert.deepEqual(names(envelope.data.plan.manual), ['claude-auth']);
  assert.deepEqual([calls(), deployed], ['', []]);
  assert.equal(existsSync(`${root}/c/.config`), false);
});

test('doctor --nodes --fix --yes repairs a drifted node and leaves the rest to the operator', async (t) => {
  const { root, git, doctor, deployed, calls } = await driftedFleet(t);
  const { code, envelope } = await doctor('--fix', '--yes');
  const { data } = envelope;
  assert.deepEqual(data.failed, []);
  assert.deepEqual(names(data.applied), REPAIRED);
  assert.deepEqual([data.before.summary.fail, data.after?.summary.fail], [6, 1]);
  // Only the interactive sign-in is left, so the nodes still differ.
  assert.deepEqual([code, data.ok], [1, false]);
  assert.deepEqual(deployed, ['c']);
  assert.equal(readFileSync(`${root}/c/.config/litellm/api-key`, 'utf8'), SECRET);
  assert.equal(statSync(`${root}/c/.config/litellm`).mode & 0o777, 0o700);
  const head = (name: string) => git(`${root}/${name}/my skills`, 'rev-parse', 'HEAD');
  assert.equal(head('c'), head('a'));
  assert.ok(!calls().includes(SECRET));
});

test('doctor --nodes --fix exits 0 once the only difference is repaired', async (t) => {
  const { root, write, doctor } = await driftedFleet(t);
  for (const name of ['a', 'b']) rmSync(`${root}/${name}/my skills`, { recursive: true });
  rmSync(`${root}/c/my skills`, { recursive: true });
  for (const file of ['claude.json', 'helper.json', '.pi/agent/models.json'])
    write(`c/${file}`, readFileSync(`${root}/a/${file}`, 'utf8'));
  const bin = `${root}/c/node bin`;
  execFileSync(`${bin}/corepack`, ['enable', '--install-directory', bin, 'yarn']);
  const { code, envelope } = await doctor('--fix', '--yes', '--machine', 'c');
  assert.deepEqual(names(envelope.data.applied), ['litellm-key']);
  assert.deepEqual([code, envelope.data.ok], [0, true]);
});

test('doctor --nodes --fix leaves a changed Skills checkout alone', async (t) => {
  const { root, machines, write, git } = await fleet(t);
  const origin = path.join(root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'one');
  for (const name of machines) git(root, 'clone', '-q', origin, `${name}/my skills`);
  write('c/my skills/draft.md', 'unsaved work');
  const { doctor } = await gateway(t, root, machines);
  const { envelope } = await doctor('--fix', '--yes', '--machine', 'c');
  assert.ok(envelope.data.plan.manual.some(({ check }) => check === 'skills'));
  assert.ok(!envelope.data.applied.some(({ check }) => check === 'skills'));
  assert.equal(readFileSync(`${root}/c/my skills/draft.md`, 'utf8'), 'unsaved work');
});
