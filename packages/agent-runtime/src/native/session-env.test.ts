import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { Methods } from '@farmslot/protocol/rpc';

import {
  applyStandaloneSessionEnv,
  executionContext,
  mergeNativeSessionPath,
  nativeEnvironment,
  nativeSessionEnvDigest,
  resolveBaseEnvironment,
} from './manager/environment.js';
import { NativeSessionClient } from './client.js';
import { missingNativeHostCapability } from './host-capabilities.js';
import { decodeRequest, type HostIdentity } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import { routeNativeSession } from './service.js';

// Listed independently of secret-env.cjs, so dropping any key fails these launch boundaries.
const SECRET_KEYS = [
  'FARMSLOT_NODE_TOKEN',
  'FARMSLOT_GATEWAY_TOKEN',
  'FARMSLOT_GATEWAY_PASSWORD',
  'METAMASK_FARM_SRP',
  'METAMASK_FARM_INFURA_PROJECT_ID',
];
const SECRETS = Object.fromEntries(SECRET_KEYS.map((key) => [key, `synthetic-${key}`]));

/** Names of the secrets still in `env`: a failure prints names, never values. */
const leaked = (env: NodeJS.ProcessEnv) => SECRET_KEYS.filter((key) => key in env);

/** Puts the synthetic secrets in this process's environment, as a node service has its own. */
function inheritSecrets(t: TestContext): void {
  const saved = SECRET_KEYS.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, SECRETS);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('mergeNativeSessionPath prepends override dirs ahead of runner/host PATH and deduplicates cleanly', () => {
  const base = ['/runner/bin', '/usr/local/bin', '/usr/bin'].join(delimiter);
  assert.equal(
    mergeNativeSessionPath('/candidate/bin', base),
    ['/candidate/bin', '/runner/bin', '/usr/local/bin', '/usr/bin'].join(delimiter),
  );
  assert.equal(
    mergeNativeSessionPath(['/candidate/bin', '/usr/bin', '/candidate/bin'].join(delimiter), base),
    ['/candidate/bin', '/usr/bin', '/runner/bin', '/usr/local/bin'].join(delimiter),
  );
  assert.equal(mergeNativeSessionPath('', base), base);
  assert.equal(mergeNativeSessionPath('/only/bin', undefined), '/only/bin');
});

test('applyStandaloneSessionEnv merges overrides, preserves runner/host PATH, and strips CLAUDECODE', () => {
  const base: NodeJS.ProcessEnv = {
    HOME: '/tmp/home',
    PATH: ['/runner/bin', '/usr/bin'].join(delimiter),
    EXISTING: 'keep',
    OVERRIDE_ME: 'old',
    CLAUDECODE: '1',
  };
  const merged = applyStandaloneSessionEnv(base, {
    OVERRIDE_ME: 'new',
    FEATURE_FLAG: 'on',
    PATH: '/candidate/bin',
  });
  assert.equal(merged.HOME, '/tmp/home');
  assert.equal(merged.EXISTING, 'keep');
  assert.equal(merged.OVERRIDE_ME, 'new');
  assert.equal(merged.FEATURE_FLAG, 'on');
  assert.equal(merged.CLAUDECODE, undefined);
  assert.equal(merged.PATH, ['/candidate/bin', '/runner/bin', '/usr/bin'].join(delimiter));
});

test('every standalone environment step drops Farmslot secrets and leaves its input intact', (t) => {
  inheritSecrets(t);
  const base = { PATH: '/usr/bin', OPENAI_API_KEY: 'synthetic-provider-key', ...SECRETS };
  const launched = nativeEnvironment('/runner/bin/codex', base);
  assert.deepEqual(leaked(launched), []);
  assert.equal(launched.OPENAI_API_KEY, 'synthetic-provider-key', 'provider credentials stay');
  assert.deepEqual(leaked(applyStandaloneSessionEnv(base, undefined)), [], 'without overrides');
  assert.deepEqual(leaked(applyStandaloneSessionEnv(base, { FLAG: 'on' })), [], 'with overrides');
  assert.deepEqual(leaked(resolveBaseEnvironment()), []);
  assert.deepEqual(
    leaked(resolveBaseEnvironment(undefined, { FARMSLOT_URL: 'ws://127.0.0.1:1' })),
    [],
  );
  assert.deepEqual(leaked(base), SECRET_KEYS);
  assert.deepEqual(leaked(process.env), SECRET_KEYS, 'the host keeps its own credentials');
});

test('a skills switch in the host environment reaches no ordinary session', (t) => {
  process.env.FARMSLOT_BLIND_NO_SKILLS = '1';
  t.after(() => {
    delete process.env.FARMSLOT_BLIND_NO_SKILLS;
  });
  assert.equal('FARMSLOT_BLIND_NO_SKILLS' in resolveBaseEnvironment(), false);
  assert.equal('FARMSLOT_BLIND_NO_SKILLS' in resolveBaseEnvironment(undefined, { A: '1' }), false);
});

test('executionContext records only a deterministic SHA-256 digest and never raw env values', () => {
  const withoutEnv = executionContext(undefined, 'opencode', undefined, undefined);
  assert.equal('sessionEnvDigest' in withoutEnv, false);

  const ctxA = executionContext(undefined, 'opencode', undefined, {
    B_KEY: 'secret-two',
    A_KEY: 'secret-one',
  });
  const ctxB = executionContext(undefined, 'opencode', undefined, {
    A_KEY: 'secret-one',
    B_KEY: 'secret-two',
  });
  const ctxC = executionContext(undefined, 'opencode', undefined, {
    A_KEY: 'secret-one',
    B_KEY: 'different',
  });
  assert.equal(
    ctxA.sessionEnvDigest,
    nativeSessionEnvDigest({ A_KEY: 'secret-one', B_KEY: 'secret-two' }),
  );
  assert.equal(ctxA.sessionEnvDigest, ctxB.sessionEnvDigest);
  assert.notEqual(ctxA.sessionEnvDigest, ctxC.sessionEnvDigest);
  const serialized = JSON.stringify(ctxA);
  assert.doesNotMatch(serialized, /secret-one|secret-two|A_KEY|B_KEY/);
});

test('IPC decodeRequest and host capability checks enforce env validation and supportsSessionEnv', () => {
  const decoded = decodeRequest({
    method: 'create',
    owner: 'owner-1',
    params: {
      runner: 'opencode',
      cwd: '/tmp',
      env: { FEATURE_X: '1', PATH: '/candidate/bin' },
    },
  });
  assert.equal(decoded.method, 'create');
  assert.deepEqual(decoded.params.env, { FEATURE_X: '1', PATH: '/candidate/bin' });

  assert.throws(
    () =>
      decodeRequest({
        method: 'create',
        owner: 'owner-1',
        params: { runner: 'opencode', cwd: '/tmp', env: { FARMSLOT_GATEWAY_TOKEN: 'nope' } },
      }),
    /reserved and cannot be overridden/,
  );

  assert.throws(
    () =>
      decodeRequest({
        method: 'native.worker.ensure',
        owner: 'owner-1',
        params: {
          runner: 'opencode',
          cwd: '/tmp',
          sessionId: randomUUID(),
          env: { FEATURE_X: '1' },
        },
        launch: {
          leaseId: randomUUID(),
          safetyTier: 'sandboxed',
          environment: { set: {}, unset: [] },
        },
      }),
    /Worker sessions do not accept standalone env overrides/,
  );

  const olderHost: HostIdentity = {
    pid: 123,
    token: 't',
    socket: '/tmp/s',
    conversationStreaming: 1,
  };
  assert.match(
    missingNativeHostCapability(decoded, olderHost) ?? '',
    /Native host upgrade required for per-session environment overrides/,
  );
  assert.equal(
    missingNativeHostCapability(decoded, { ...olderHost, supportsSessionEnv: true }),
    undefined,
  );
});

test('routeNativeSession validates and forwards env on native.session.create', async (t) => {
  const client = new NativeSessionClient('/unused-native-env-route');
  const seen: unknown[] = [];
  t.mock.method(client, 'create', async (_owner: string, params: unknown) => {
    seen.push(params);
    return { id: 's1' } as never;
  });

  await routeNativeSession(client, 'owner-1', Methods.NATIVE_SESSION_CREATE, {
    runner: 'codex',
    cwd: '/tmp',
    env: { MY_FLAG: 'yes', PATH: '/candidate/bin' },
  });
  assert.deepEqual(seen, [
    {
      runner: 'codex',
      cwd: '/tmp',
      env: { MY_FLAG: 'yes', PATH: '/candidate/bin' },
    },
  ]);

  await assert.rejects(
    routeNativeSession(client, 'owner-1', Methods.NATIVE_SESSION_CREATE, {
      runner: 'codex',
      cwd: '/tmp',
      env: { 'BAD-NAME': '1' },
    }),
    { code: 'INVALID_PARAMS' },
  );
  await assert.rejects(
    routeNativeSession(client, 'owner-1', Methods.NATIVE_SESSION_CREATE, {
      runner: 'codex',
      cwd: '/tmp',
      env: { FARMSLOT_NODE_TOKEN: 'secret' },
    }),
    { code: 'INVALID_PARAMS' },
  );
});

test('NativeSessionManager spawns runner with merged standalone env and redacts raw values from journal', async (t) => {
  inheritSecrets(t);
  const root = mkdtempSync(join(tmpdir(), 'farmslot-native-env-'));
  const cwd = join(root, 'work');
  const binDir = join(root, 'runner-bin');
  const stateDir = join(root, 'sessions');
  const candidateBin = join(root, 'candidate-bin');
  const fakeRunner = join(binDir, 'opencode');
  const envCapture = join(cwd, 'captured-env.json');

  try {
    rmSync(cwd, { recursive: true, force: true });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(candidateBin, { recursive: true });

    const script = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('opencode 1.0.0'); process.exit(0); }
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(envCapture)}, JSON.stringify({
  FEATURE_FLAG: process.env.FEATURE_FLAG,
  LIBRARY_ALLOWLIST: process.env.LIBRARY_ALLOWLIST,
  EMPTY_VAR: process.env.EMPTY_VAR,
  PATH: process.env.PATH,
  CLAUDECODE: process.env.CLAUDECODE ?? null,
  leaked: ${JSON.stringify(SECRET_KEYS)}.filter((key) => key in process.env),
}));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'opencode-login' }] } });
  if (m.method === 'authenticate') return send({ id: m.id, result: {} });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'env-session-1', modes: { availableModes: [{ id: 'default' }] }, configOptions: [] } });
  return send({ id: m.id, result: {} });
});
`;
    writeFileSync(fakeRunner, script, 'utf8');
    chmodSync(fakeRunner, 0o755);

    const manager = new NativeSessionManager(stateDir, 'local');
    const reservedId = randomUUID();
    const session = await manager.ensure(
      'owner-1',
      {
        sessionId: reservedId,
        runner: 'opencode',
        cwd,
        env: {
          FEATURE_FLAG: 'enabled-xyz',
          LIBRARY_ALLOWLIST: 'alpha,beta',
          EMPTY_VAR: '',
          PATH: candidateBin,
        },
      },
      undefined,
      undefined,
      fakeRunner,
    );

    try {
      const captured = JSON.parse(readFileSync(envCapture, 'utf8')) as {
        FEATURE_FLAG: string;
        LIBRARY_ALLOWLIST: string;
        EMPTY_VAR: string;
        PATH: string;
        CLAUDECODE: string | null;
        leaked: string[];
      };
      assert.deepEqual(captured.leaked, [], 'the spawned runner inherits no Farmslot secret');
      assert.equal(captured.FEATURE_FLAG, 'enabled-xyz');
      assert.equal(captured.LIBRARY_ALLOWLIST, 'alpha,beta');
      assert.equal(captured.EMPTY_VAR, '');
      assert.equal(captured.CLAUDECODE, null);
      const pathParts = captured.PATH.split(delimiter);
      assert.equal(pathParts[0], candidateBin);
      assert.ok(pathParts.includes(realpathSync(dirname(fakeRunner))));

      // Session metadata and durable journal must never persist raw env values.
      assert.doesNotMatch(JSON.stringify(session), /enabled-xyz|LIBRARY_ALLOWLIST|alpha,beta/);
      const journalText = readFileSync(join(stateDir, `${session.id}.journal`), 'utf8');
      assert.doesNotMatch(journalText, /enabled-xyz|LIBRARY_ALLOWLIST|alpha,beta/);
      assert.match(journalText, /sessionEnvDigest/);

      // Idempotent ensure retry with matching env returns the same session; differing env fails.
      const retrySame = await manager.ensure(
        'owner-1',
        {
          sessionId: reservedId,
          runner: 'opencode',
          cwd,
          env: {
            PATH: candidateBin,
            EMPTY_VAR: '',
            LIBRARY_ALLOWLIST: 'alpha,beta',
            FEATURE_FLAG: 'enabled-xyz',
          },
        },
        undefined,
        undefined,
        fakeRunner,
      );
      assert.equal(retrySame.id, session.id);

      await assert.rejects(
        manager.ensure(
          'owner-1',
          {
            sessionId: reservedId,
            runner: 'opencode',
            cwd,
            env: { FEATURE_FLAG: 'different-value' },
          },
          undefined,
          undefined,
          fakeRunner,
        ),
        /Reserved sessionId launch configuration differs/,
      );
    } finally {
      await manager.close('owner-1', session.id);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
