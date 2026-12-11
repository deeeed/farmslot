import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BLOCKED_NATIVE_SESSION_ENV_KEYS,
  NATIVE_SESSION_ENV_MAX_ENTRIES,
  NATIVE_SESSION_ENV_MAX_VALUE_LENGTH,
  normalizeNativeSessionEnv,
  parseNativeSessionEnvEntry,
} from '../src/index.js';

test('parseNativeSessionEnvEntry accepts valid POSIX KEY=VALUE entries including embedded equals and empty values', () => {
  assert.deepEqual(parseNativeSessionEnvEntry('FEATURE_FLAG=1'), {
    ok: true,
    key: 'FEATURE_FLAG',
    value: '1',
  });
  assert.deepEqual(parseNativeSessionEnvEntry('_INTERNAL_OPT=a=b=c'), {
    ok: true,
    key: '_INTERNAL_OPT',
    value: 'a=b=c',
  });
  assert.deepEqual(parseNativeSessionEnvEntry('EMPTY_VAL='), {
    ok: true,
    key: 'EMPTY_VAL',
    value: '',
  });
  assert.deepEqual(parseNativeSessionEnvEntry('PATH=/opt/candidate/bin'), {
    ok: true,
    key: 'PATH',
    value: '/opt/candidate/bin',
  });
});

test('parseNativeSessionEnvEntry rejects invalid syntax, invalid POSIX names, NUL bytes, and oversized values without echoing raw values', () => {
  const missingEquals = parseNativeSessionEnvEntry('NO_EQUALS_SECRET_VALUE');
  assert.equal(missingEquals.ok, false);
  assert.doesNotMatch(missingEquals.error, /NO_EQUALS_SECRET_VALUE/);

  const emptyKey = parseNativeSessionEnvEntry('=topsecret123');
  assert.equal(emptyKey.ok, false);
  assert.match(emptyKey.error, /must not be empty/i);
  assert.doesNotMatch(emptyKey.error, /topsecret123/);

  for (const bad of ['1LEADING_DIGIT=val', 'BAD-HYPHEN=val', 'HAS SPACE=val', 'DOT.KEY=val']) {
    const res = parseNativeSessionEnvEntry(bad);
    assert.equal(res.ok, false, `expected ${bad} to be rejected`);
    assert.match(res.error, /Invalid environment variable name/);
  }

  const nulVal = parseNativeSessionEnvEntry('GOOD_KEY=abc\0def');
  assert.equal(nulVal.ok, false);
  assert.match(nulVal.error, /NUL/);

  const tooLong = parseNativeSessionEnvEntry(
    `BIG_KEY=${'x'.repeat(NATIVE_SESSION_ENV_MAX_VALUE_LENGTH + 1)}`,
  );
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /maximum length/);
});

test('blocked sensitive, transport, executable, and loader variables are rejected cleanly', () => {
  for (const key of [
    'FARMSLOT_NODE_TOKEN',
    'FARMSLOT_GATEWAY_TOKEN',
    'FARMSLOT_GATEWAY_PASSWORD',
    'FARMSLOT_HOME',
    'FARMSLOT_URL',
    'GW_URL',
    'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID',
    'FARMSLOT_NATIVE_EXECUTION_NODE_ID',
    'FARMSLOT_CLAUDE_ACP_EXECUTABLE',
    'FARMSLOT_AGY_EXECUTABLE',
    'CLAUDE_CODE_EXECUTABLE',
    'CLAUDECODE',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'DYLD_FALLBACK_LIBRARY_PATH',
  ]) {
    assert.equal(BLOCKED_NATIVE_SESSION_ENV_KEYS.has(key), true, `expected ${key} to be blocked`);
    const entryRes = parseNativeSessionEnvEntry(`${key}=sensitive-value-999`);
    assert.equal(entryRes.ok, false);
    assert.match(entryRes.error, /reserved and cannot be overridden/);
    assert.doesNotMatch(entryRes.error, /sensitive-value-999/);

    const mapRes = normalizeNativeSessionEnv({ [key]: 'sensitive-value-999' });
    assert.equal(mapRes.ok, false);
    assert.match(mapRes.error, /reserved and cannot be overridden/);
    assert.doesNotMatch(mapRes.error, /sensitive-value-999/);
  }
});

test('normalizeNativeSessionEnv validates map shape, entry limits, and omits empty maps', () => {
  assert.deepEqual(normalizeNativeSessionEnv(undefined), { ok: true, env: undefined });
  assert.deepEqual(normalizeNativeSessionEnv({}), { ok: true, env: undefined });
  assert.deepEqual(normalizeNativeSessionEnv({ FOO: 'bar', PATH: '/candidate/bin' }), {
    ok: true,
    env: { FOO: 'bar', PATH: '/candidate/bin' },
  });

  for (const bad of [null, 'FOO=bar', ['FOO=bar'], 42]) {
    const res = normalizeNativeSessionEnv(bad);
    assert.equal(res.ok, false);
    assert.match(res.error, /map of KEY -> VALUE/i);
  }

  const nonStringVal = normalizeNativeSessionEnv({ FOO: 123 });
  assert.equal(nonStringVal.ok, false);
  assert.match(nonStringVal.error, /must be a string/);

  const tooMany: Record<string, string> = {};
  for (let i = 0; i <= NATIVE_SESSION_ENV_MAX_ENTRIES; i++) {
    tooMany[`VAR_${i}`] = '1';
  }
  const limitRes = normalizeNativeSessionEnv(tooMany);
  assert.equal(limitRes.ok, false);
  assert.match(limitRes.error, /at most/);
});
