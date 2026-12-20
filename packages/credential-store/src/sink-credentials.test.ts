import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  readSinkCredential,
  removeSinkCredential,
  sinkCredentialPath,
  sinkCredentialSecrets,
  writeSinkCredential,
} from './sink-credentials.js';

const SECRET = 'AKIDEXAMPLE:not-a-real-secret-key';

function farm(t: TestContext, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), 'sink-credentials-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { FARMSLOT_HOME: home, ...extra };
}

test('a stored secret is private to the user, read back, replaced and removed', (t) => {
  const env = farm(t);
  const file = writeSinkCredential('evidence-r2', `${SECRET}\n`, env);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readSinkCredential('evidence-r2', env), SECRET);
  writeSinkCredential('evidence-r2', 'rotated-secret', env);
  assert.equal(readSinkCredential('evidence-r2', env), 'rotated-secret');
  assert.deepEqual(
    readdirSync(dirname(file)).filter((name) => name.includes('secret')),
    ['evidence-evidence-r2.secret'],
  );
  assert.deepEqual(
    [removeSinkCredential('evidence-r2', env), removeSinkCredential('evidence-r2', env)],
    [true, false],
  );
  assert.throws(() => readSinkCredential('evidence-r2', env), {
    code: 'SINK_CREDENTIAL_INVALID',
    message: /FARMSLOT_EVIDENCE_TOKEN_EVIDENCE_R2/u,
  });
});

test('the variable of the publishing process wins, and only for its own name', (t) => {
  const env = farm(t, { FARMSLOT_EVIDENCE_TOKEN_EVIDENCE_R2: 'from-env' });
  writeSinkCredential('evidence-r2', SECRET, env);
  writeSinkCredential('other', 'other-secret', env);
  assert.equal(readSinkCredential('evidence-r2', env), 'from-env');
  assert.equal(readSinkCredential('other', env), 'other-secret');
});

test('a readable file, a broken value and a path-like name are refused, and never quoted', (t) => {
  const env = farm(t);
  const file = writeSinkCredential('evidence', SECRET, env);
  chmodSync(file, 0o644);
  assert.throws(
    () => readSinkCredential('evidence', env),
    (error: Error) => /chmod 600/u.test(error.message) && !error.message.includes('AKIDEXAMPLE'),
  );
  assert.throws(
    () => writeSinkCredential('evidence', 'two words', env),
    (error: Error) => !error.message.includes('two words'),
  );
  for (const name of ['../evidence', 'a/b', '.hidden', ''])
    assert.throws(() => sinkCredentialPath(name, env), { code: 'SINK_CREDENTIAL_INVALID' }, name);
});

test('the scrubber gets each secret whole and in parts, stored or exported', (t) => {
  const env = farm(t, { FARMSLOT_EVIDENCE_TOKEN_HTTP: 'bearer-value' });
  writeSinkCredential('evidence', SECRET, env);
  assert.deepEqual(sinkCredentialSecrets(env), [
    SECRET,
    'AKIDEXAMPLE',
    'not-a-real-secret-key',
    'bearer-value',
  ]);
});

test('a secret too short for the scrubber is refused, stored or exported', (t) => {
  const env = farm(t);
  for (const value of ['7-chars', 'AKIDEXAMPLE:7-chars', '7-chars:not-a-real-secret-key', 'a::b']) {
    for (const use of [
      () => writeSinkCredential('evidence', value, env),
      () => readSinkCredential('evidence', { ...env, FARMSLOT_EVIDENCE_TOKEN_EVIDENCE: value }),
    ])
      assert.throws(
        use,
        (error: Error) =>
          /at least 8 characters/u.test(error.message) && !/7-ch/u.test(error.message),
      );
  }
  writeSinkCredential('evidence', '8--chars:8--chars', env);
  assert.equal(readSinkCredential('evidence', env), '8--chars:8--chars');
});
