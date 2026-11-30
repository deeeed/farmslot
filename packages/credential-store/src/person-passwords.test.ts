import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CredentialStoreRuntime, loadCredentialStore } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { CredentialStoreWriter } from './credential-store-writer.js';
import { activePersonPasswords, gatewaySignInMethods } from './person-passwords.js';

function fixture(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), 'person-passwords-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime, true);
  const owner = writer.createPrincipal({ type: 'person', displayName: 'owner' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const admin = writer.issueCredential(owner.id, 'owner');
  return { runtime, writer, owner, admin };
}

function refused(diagnostic: string | undefined, pattern: RegExp) {
  return (error: unknown) =>
    error instanceof CredentialStoreRefusalError &&
    error.diagnostic === diagnostic &&
    pattern.test(error.message);
}

test('a password is stored as one scrypt hash beside its person and never in clear', (t) => {
  const f = fixture(t);
  assert.deepEqual(gatewaySignInMethods(loadCredentialStore(f.runtime.path)), {
    passwordEnabled: false,
    passwordRequiresUsername: false,
    pairingEnabled: true,
  });
  f.writer.setPersonPassword(f.owner.id, 'first password value');
  f.writer.setPersonPassword(f.owner.id, 'second password value');
  const raw = readFileSync(f.runtime.path, 'utf8');
  assert.ok(!raw.includes('password value'));
  const store = loadCredentialStore(f.runtime.path);
  assert.equal(store.personPasswords?.length, 1);
  assert.equal(store.personPasswords?.[0]?.secret.scheme, 'scrypt-v1');
  assert.equal(
    store.principals.some((principal) => 'password' in principal),
    false,
  );
  assert.equal(gatewaySignInMethods(store).passwordEnabled, true);
});

test('only people with a long enough password are accepted', (t) => {
  const f = fixture(t);
  const service = f.writer.createPrincipal({ type: 'service', displayName: 'automation' }, []);
  assert.throws(
    () => f.writer.setPersonPassword(f.owner.id, 'too short'),
    refused('INVALID_PARAMS', /at least 10/),
  );
  assert.throws(
    () => f.writer.setPersonPassword(service.id, 'long enough password'),
    refused('AUTH_PERSON_REQUIRED', /not a person/),
  );
  assert.throws(() => f.writer.setPersonPassword('missing', 'long enough password'), /not exist/);
  // The clients read blank input as empty and an fs_ prefix as a token.
  assert.throws(
    () => f.writer.setPersonPassword(f.owner.id, ' '.repeat(12)),
    refused('INVALID_PARAMS', /not only spaces/),
  );
  assert.throws(
    () => f.writer.setPersonPassword(f.owner.id, '  fs_long enough password'),
    refused('INVALID_PARAMS', /fs_/),
  );
  assert.throws(
    () => f.writer.setPersonPassword(f.owner.id, 'Ab-_'.repeat(8)),
    refused('INVALID_PARAMS', /pairing code/),
  );
  f.writer.setPersonPassword(f.owner.id, '  spaced password  ');
  assert.equal(loadCredentialStore(f.runtime.path).personPasswords?.length, 1);
});

test('retirement drops the password and a reused id starts without one', (t) => {
  const f = fixture(t);
  const person = f.writer.createPrincipal({ type: 'person', displayName: 'leaver' }, []);
  f.writer.setPersonPassword(person.id, 'leaver password value');
  f.writer.retirePrincipals([person.id]);
  assert.deepEqual(loadCredentialStore(f.runtime.path).personPasswords, []);
  f.writer.createPrincipal({ type: 'person', displayName: 'leaver' }, [], person.id, {
    reuseRetiredId: true,
  });
  assert.deepEqual(activePersonPasswords(loadCredentialStore(f.runtime.path)), []);
});
