import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

import { saveProfiles } from '../gateway-profiles.js';

import { registerAuthCommands, resolveLoginProfileName } from './auth.js';
import { assertLocalAuthPasswordTarget, registerAuthPasswordCommand } from './auth-password.js';

test('assertLocalAuthPasswordTarget rejects remote target flags before touching local credentials', () => {
  assert.doesNotThrow(() => assertLocalAuthPasswordTarget({}));
  assert.throws(
    () => assertLocalAuthPasswordTarget({ gateway: 'prod' }),
    /only updates the local credential store.*--gateway or --url/i,
  );
  assert.throws(
    () => assertLocalAuthPasswordTarget({ url: 'wss://prod.example/ws' }),
    /only updates the local credential store.*--gateway or --url/i,
  );
});

test('auth password command labels itself local-only and fails before mutating FARMSLOT_HOME when --gateway or --url is passed', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'auth-password-remote-reject-'));
  const origExit = process.exit;
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stderr = '';
  t.after(() => {
    process.exit = origExit;
    process.stderr.write = origStderrWrite;
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  const program = new Command();
  program.option('-u, --url <url>', 'Gateway WebSocket URL');
  program.option('-g, --gateway <name>', 'Named gateway profile');
  program.option('--json', 'JSON output');
  const auth = program.command('auth');
  registerAuthPasswordCommand(auth);

  const passwordCmd = auth.commands.find((c) => c.name() === 'password');
  assert.ok(passwordCmd);
  assert.match(passwordCmd.description(), /local-only/i);

  let exitCode: number | undefined;
  process.exit = ((code?: number) => {
    exitCode = code;
    throw new Error(`EXIT:${code}`);
  }) as typeof process.exit;

  for (const argv of [
    ['node', 'farmslot', '--gateway', 'remote-prod', 'auth', 'password', '--clear'],
    ['node', 'farmslot', '--url', 'wss://remote.example/ws', 'auth', 'password', '--clear'],
  ]) {
    stderr = '';
    exitCode = undefined;
    await assert.rejects(() => program.parseAsync(argv), /EXIT:1/);
    assert.equal(exitCode, 1);
    assert.match(stderr, /only updates the local credential store/i);
    assert.equal(existsSync(join(home, 'credentials.json')), false);
  }
});

test('login resolves --gateway or rejects --url and conflicting targets before reading a password', async (t) => {
  assert.equal(resolveLoginProfileName(undefined, {}), undefined);
  assert.equal(resolveLoginProfileName('prod', {}), 'prod');
  assert.equal(resolveLoginProfileName(undefined, { gateway: 'prod' }), 'prod');
  assert.equal(resolveLoginProfileName('prod', { gateway: 'prod' }), 'prod');
  assert.throws(
    () => resolveLoginProfileName(undefined, { url: 'wss://prod.example/ws' }),
    /does not accept --url/i,
  );
  assert.throws(
    () => resolveLoginProfileName('staging', { gateway: 'prod' }),
    /Conflicting profile targets/i,
  );

  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'login-target-flags-'));
  const origExit = process.exit;
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stderr = '';
  t.after(() => {
    process.exit = origExit;
    process.stderr.write = origStderrWrite;
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  saveProfiles({
    active: 'local',
    gateways: {
      local: { url: 'ws://127.0.0.1:7777' },
      remoteInsecure: { url: 'ws://192.168.1.50:7777' },
    },
  });

  const makeProgram = () => {
    const program = new Command();
    program.option('-u, --url <url>', 'Gateway WebSocket URL');
    program.option('-g, --gateway <name>', 'Named gateway profile');
    program.option('--json', 'JSON output');
    registerAuthCommands(program);
    return program;
  };

  let exitCode: number | undefined;
  process.exit = ((code?: number) => {
    exitCode = code;
    throw new Error(`EXIT:${code}`);
  }) as typeof process.exit;

  // `--gateway remoteInsecure` must target remoteInsecure (failing the remote ws:// transport check
  // before prompting or touching stdin) rather than silently targeting active `local`.
  stderr = '';
  exitCode = undefined;
  await assert.rejects(
    () =>
      makeProgram().parseAsync([
        'node',
        'farmslot',
        '--gateway',
        'remoteInsecure',
        'login',
        '--password',
      ]),
    /EXIT:1/,
  );
  assert.equal(exitCode, 1);
  assert.match(stderr, /HTTPS|wss|TLS/i);

  // `--url` must be rejected before reading stdin or prompting.
  stderr = '';
  exitCode = undefined;
  await assert.rejects(
    () =>
      makeProgram().parseAsync([
        'node',
        'farmslot',
        '--url',
        'wss://remote.example/ws',
        'login',
        '--password-stdin',
      ]),
    /EXIT:1/,
  );
  assert.equal(exitCode, 1);
  assert.match(stderr, /does not accept --url/i);

  // Conflicting positional profile + `--gateway` must be rejected before reading stdin or prompting.
  stderr = '';
  exitCode = undefined;
  await assert.rejects(
    () =>
      makeProgram().parseAsync([
        'node',
        'farmslot',
        '--gateway',
        'remoteInsecure',
        'login',
        'local',
        '--password-stdin',
      ]),
    /EXIT:1/,
  );
  assert.equal(exitCode, 1);
  assert.match(stderr, /Conflicting profile targets/i);
});
