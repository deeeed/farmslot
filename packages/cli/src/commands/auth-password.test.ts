import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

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
