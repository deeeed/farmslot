import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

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

  // GW_URL takes precedence over the active profile (matching CLI routing order), requires an
  // exact path + query match (no trailing-slash collapse or `/` <-> `/ws` aliasing), and fails
  // before reading any password when no stored profile matches GW_URL.
  const routedProfiles = {
    active: 'active-gw',
    gateways: {
      'active-gw': { url: 'wss://active.example/ws' },
      'env-gw': { url: 'wss://env.example/farm' },
      'root-gw': { url: 'wss://root.example' },
    },
  };
  assert.equal(
    resolveLoginProfileName(undefined, {}, routedProfiles, { GW_URL: 'wss://env.example/farm' }),
    'env-gw',
  );
  assert.equal(
    resolveLoginProfileName(undefined, {}, routedProfiles, { GW_URL: 'wss://root.example/' }),
    'root-gw',
  );
  assert.equal(
    resolveLoginProfileName('active-gw', {}, routedProfiles, { GW_URL: 'wss://env.example/farm' }),
    'active-gw',
  );
  assert.equal(
    resolveLoginProfileName(undefined, { gateway: 'active-gw' }, routedProfiles, {
      GW_URL: 'wss://env.example/farm',
    }),
    'active-gw',
  );
  for (const mismatch of [
    'wss://unknown.example/ws',
    'wss://env.example/farm/',
    'wss://env.example/farm?route=beta',
    'wss://root.example/ws',
  ]) {
    assert.throws(
      () => resolveLoginProfileName(undefined, {}, routedProfiles, { GW_URL: mismatch }),
      /No stored gateway profile matches GW_URL/i,
    );
  }
  // When both `/farm` and `/farm/` exist (with `/farm/` active), login selects the exact route.
  const slashProfiles = {
    active: 'slash',
    gateways: {
      slash: { url: 'wss://proxy.example/farm/' },
      plain: { url: 'wss://proxy.example/farm' },
    },
  };
  assert.equal(
    resolveLoginProfileName(undefined, {}, slashProfiles, { GW_URL: 'wss://proxy.example/farm' }),
    'plain',
  );
  assert.equal(
    resolveLoginProfileName(undefined, {}, slashProfiles, { GW_URL: 'wss://proxy.example/farm/' }),
    'slash',
  );
  // FARMSLOT_URL takes precedence over GW_URL in login just as in resolveGatewayTarget.
  assert.equal(
    resolveLoginProfileName(undefined, {}, slashProfiles, {
      FARMSLOT_URL: 'wss://proxy.example/farm',
      GW_URL: 'wss://proxy.example/farm/',
    }),
    'plain',
  );
  assert.throws(
    () =>
      resolveLoginProfileName(undefined, {}, slashProfiles, {
        FARMSLOT_URL: 'wss://unknown.example/ws',
      }),
    /No stored gateway profile matches FARMSLOT_URL/i,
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

  // `GW_URL` takes precedence over the active `local` profile: matching `remoteInsecure` fails the
  // transport check before prompting, and an unmatched `GW_URL` fails before reading stdin.
  const previousGwUrl = process.env.GW_URL;
  try {
    process.env.GW_URL = 'ws://192.168.1.50:7777';
    stderr = '';
    exitCode = undefined;
    await assert.rejects(
      () => makeProgram().parseAsync(['node', 'farmslot', 'login', '--password']),
      /EXIT:1/,
    );
    assert.equal(exitCode, 1);
    assert.match(stderr, /HTTPS|wss|TLS/i);

    process.env.GW_URL = 'wss://unmatched.example/ws';
    stderr = '';
    exitCode = undefined;
    await assert.rejects(
      () => makeProgram().parseAsync(['node', 'farmslot', 'login', '--password-stdin']),
      /EXIT:1/,
    );
    assert.equal(exitCode, 1);
    assert.match(stderr, /No stored gateway profile matches GW_URL/i);
  } finally {
    if (previousGwUrl === undefined) delete process.env.GW_URL;
    else process.env.GW_URL = previousGwUrl;
  }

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

test('auth password --clear without --principal refuses to clear a replacement owner matched by a stale setup marker', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'auth-password-stale-clear-'));
  const origExit = process.exit;
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  let stderr = '';
  let stdout = '';
  t.after(() => {
    process.exit = origExit;
    process.stderr.write = origStderrWrite;
    process.stdout.write = origStdoutWrite;
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;

  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  // Create a surviving backup admin so alice can be retired and reused at a new generation.
  writer.createPrincipal(
    { type: 'service', displayName: 'backup-admin' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'backup-admin',
  );
  writer.issueCredential('backup-admin', 'backup');
  const originalAlice = writer.createPrincipal(
    { type: 'person', displayName: 'Alice' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'alice',
  );
  // Leave a stale auth-setup.json marker pointing to original generation-0 alice.
  writeFileSync(
    join(home, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      port: 7777,
      principalId: 'alice',
      ownerGeneration: originalAlice.generation ?? 0,
      issued: [],
    }),
    { mode: 0o600 },
  );
  // Retire original alice and create a replacement person reusing the 'alice' ID at generation 1.
  writer.retirePrincipals(['alice']);
  const replacementAlice = writer.createPrincipal(
    { type: 'person', displayName: 'Alice Replacement' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'alice',
    { reuseRetiredId: true },
  );
  assert.notEqual(replacementAlice.generation ?? 0, originalAlice.generation ?? 0);
  writer.setPersonPassword('alice', 'replacement owner secret', replacementAlice.generation ?? 0);

  const makeProgram = () => {
    const program = new Command();
    program.option('--json', 'JSON output');
    program.option('--gateway <name>', 'gateway profile');
    program.option('--url <url>', 'gateway URL');
    const auth = program.command('auth');
    registerAuthPasswordCommand(auth);
    return program;
  };
  let exitCode: number | undefined;
  process.exit = ((code?: number) => {
    exitCode = code;
    throw new Error(`EXIT:${code}`);
  }) as typeof process.exit;

  // Without --principal, stale setup marker must NOT clear replacement alice's password.
  await assert.rejects(
    () => makeProgram().parseAsync(['node', 'farmslot', 'auth', 'password', '--clear']),
    /EXIT:1/,
  );
  assert.equal(exitCode, 1);
  assert.match(stderr, /changed identity/i);
  assert.equal(
    new CredentialStoreRuntime()
      .snapshot()
      .personPasswords?.some((entry) => entry.principalId === 'alice'),
    true,
    'replacement owner password must remain intact after stale-marker refusal',
  );

  // Explicit --principal targets the current replacement alice cleanly and clears her password.
  stderr = '';
  stdout = '';
  exitCode = undefined;
  await makeProgram().parseAsync([
    'node',
    'farmslot',
    'auth',
    'password',
    '--clear',
    '--principal',
    'alice',
  ]);
  assert.equal(exitCode, undefined);
  assert.match(stdout, /password sign-in removed for 'alice'/);
  assert.equal(
    new CredentialStoreRuntime()
      .snapshot()
      .personPasswords?.some((entry) => entry.principalId === 'alice'),
    false,
  );
});
