// The closing line of the real `farmslot doctor --nodes`, against a stand-in gateway.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { Command } from 'commander';
import { WebSocketServer } from 'ws';

import type { GatewayDoctorCheck, GatewayDoctorSection } from '@farmslot/protocol';

// A terminal gets the text report and its colors; both are decided when these modules load.
process.stdout.isTTY = true;
const { green, red, yellow } = await import('../colors.js');
const { OutputContext } = await import('../output.js');
const { registerDoctorCommand } = await import('./doctor.js');
const { parityView } = await import('./doctor-nodes-plan.js');

async function gateway(t: TestContext, checks: GatewayDoctorCheck[]): Promise<string> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const section = { id: 'node-parity', label: 'Node parity', machines: ['a', 'b'], checks };
  server.on('connection', (socket) =>
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: string; method: string };
      // Refused, so the CLI's own revision is not compared and cannot add a warning.
      const answer =
        method === 'nodes.list'
          ? { ok: false, error: { code: 'INTERNAL', message: 'refused' } }
          : { ok: true, payload: method === 'gateway.doctor' ? { sections: [section] } : {} };
      socket.send(JSON.stringify({ type: 'res', id, ...answer }));
    }),
  );
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `ws://127.0.0.1:${address.port}`;
}

/** What the command prints, and its exit code. */
async function doctor(t: TestContext, checks: GatewayDoctorCheck[], ...flags: string[]) {
  const url = await gateway(t, checks);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-nodes-verdict-'));
  const saved = { env: process.env, exitCode: process.exitCode };
  process.env = { ...saved.env, FARMSLOT_HOME: home };
  process.exitCode = undefined;
  let text = '';
  const write = t.mock.method(OutputContext.prototype, 'write', (chunk: string) => {
    text += chunk;
  });
  try {
    const program = new Command().option('--json').option('--url <url>');
    registerDoctorCommand(program);
    await program.parseAsync(['--url', url, 'doctor', '--nodes', ...flags], { from: 'user' });
    return { text, exitCode: process.exitCode };
  } finally {
    write.mock.restore();
    process.env = saved.env;
    process.exitCode = saved.exitCode;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const same: GatewayDoctorCheck = { id: 'node', label: 'Node', ok: true, detail: 'same' };
const stale: GatewayDoctorCheck = {
  id: 'native-host-skew:b',
  label: 'Native host refresh pending',
  ok: true,
  warn: true,
  detail: 'b: native/host.js still runs runtime 0.53.0',
};
const staleGatewayHost: GatewayDoctorCheck = {
  id: 'gateway-native-host:b',
  label: 'Gateway native host refresh pending',
  ok: true,
  warn: true,
  detail: "b: the gateway's native/host.js still runs runtime 0.55.0",
};
const denied: GatewayDoctorCheck = {
  id: 'capture-stream:b',
  label: 'Simulator input',
  ok: true,
  warn: true,
  detail: 'b: accessibility_not_trusted',
};
const unverified: GatewayDoctorCheck = {
  id: 'worker-cli:b',
  label: 'Worker CLI gateway login',
  ok: true,
  warn: true,
  detail: 'b: no verified result reported',
};
const different: GatewayDoctorCheck = {
  id: 'build-sha',
  label: 'Node build',
  ok: false,
  detail: 'b: older',
  fixes: [{ machine: 'b', detail: 'older', hint: 'deploy b', manualReason: 'by hand' }],
};

for (const flags of [[], ['--fix', '--dry-run']])
  test(`${['doctor --nodes', ...flags].join(' ')} says when the nodes match only with warnings`, async (t) => {
    const clean = await doctor(t, [same], ...flags);
    assert.ok(clean.text.endsWith(`\n${green('nodes match')}\n`), clean.text);
    assert.equal(clean.exitCode, undefined);

    const warned = await doctor(t, [same, stale], ...flags);
    assert.ok(warned.text.endsWith(`\n${yellow('nodes match (with warnings)')}\n`), warned.text);
    assert.equal(warned.exitCode, undefined, 'a warning does not fail the command');

    const other = await doctor(t, [same, stale, denied, unverified], '--machine', 'a', ...flags);
    assert.ok(other.text.endsWith(`\n${green('nodes match')}\n`), other.text);
    assert.doesNotMatch(other.text, /0\.53\.0|no verified result/u, 'the warnings are about b');
    const own = await doctor(t, [same, stale], '--machine', 'b', ...flags);
    assert.ok(own.text.endsWith(`\n${yellow('nodes match (with warnings)')}\n`), own.text);

    const failed = await doctor(t, [same, stale, different], ...flags);
    const verdict = flags.length ? 'nodes differ; nothing was changed' : 'nodes differ';
    assert.ok(failed.text.endsWith(`\n${red(verdict)}\n`), failed.text);
    assert.equal(failed.exitCode, 1);
  });

test('a node without slots shows only what was checked on it, next to a node with slots', async (t) => {
  const slotless = { ...same, id: 'slotless:b', detail: 'b: connected; no pool slots' };
  const setup: GatewayDoctorCheck = {
    ...different,
    id: 'claude-auth',
    label: 'Claude CLI sign-in',
    detail: 'a: missing',
    fixes: [{ machine: 'a', detail: 'missing', hint: 'log in on a', manualReason: 'by hand' }],
  };
  const login = { ...unverified, warn: undefined, detail: 'b: verified' };

  const onB = await doctor(t, [setup, slotless, login], '--machine', 'b');
  assert.match(onB.text, /no pool slots/);
  assert.match(onB.text, /b: verified/);
  assert.doesNotMatch(onB.text, /Claude CLI sign-in/, 'b was never compared on it');
  assert.equal(onB.exitCode, undefined);

  const onA = await doctor(t, [setup, slotless, login], '--machine', 'a');
  assert.doesNotMatch(onA.text, /no pool slots/, 'that check is about b');
  assert.equal(onA.exitCode, 1);

  const drifted = await doctor(t, [setup, slotless, login, different], '--machine', 'b');
  assert.match(drifted.text, /older/);
  assert.equal(drifted.exitCode, 1, 'a stale build still fails a node without slots');
});

test('a failed parity probe does not hide what the node said about itself', () => {
  const unprobed = { ...different, id: 'probe:b', label: 'Parity probe', detail: 'b: timed out' };
  const login = { ...different, id: 'worker-cli:b' };
  const checks = [same, denied, login, unprobed, { ...denied, id: 'capture-stream:a' }];
  const section: GatewayDoctorSection = {
    id: 'node-parity',
    label: 'Node parity',
    machines: ['a', 'b'],
    checks,
  };
  assert.deepEqual(
    parityView(section, 'b').checks.map(({ id }) => id),
    ['probe:b', 'capture-stream:b', 'worker-cli:b'],
  );
});

test('a stale native host of the gateway warns for its own machine only', async (t) => {
  const slotless = { ...same, id: 'slotless:b', detail: 'b: connected; no pool slots' };
  const unprobed = { ...different, id: 'probe:b', label: 'Parity probe', detail: 'b: timed out' };
  for (const flags of [[], ['--machine', 'b']]) {
    const { text, exitCode } = await doctor(t, [same, staleGatewayHost], ...flags);
    assert.match(text, /\[WARN\].* Gateway native host refresh pending.*runtime 0\.55\.0/);
    assert.ok(text.endsWith(`\n${yellow('nodes match (with warnings)')}\n`), text);
    assert.equal(exitCode, undefined, 'a warning does not fail the command');
  }
  for (const own of [slotless, unprobed])
    assert.match((await doctor(t, [own, staleGatewayHost], '--machine', 'b')).text, /0\.55\.0/);
  const other = await doctor(t, [same, staleGatewayHost], '--machine', 'a');
  assert.doesNotMatch(other.text, /0\.55\.0/);
});
