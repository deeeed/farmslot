import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { generateCredentialId } from './credential-secret.js';
import { CredentialStoreRuntime, loadCredentialStore } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { CredentialStoreWriter } from './credential-store-writer.js';
import {
  activePersonPasswords,
  commitVerifiedPersonPassword,
  gatewaySignInMethods,
} from './person-passwords.js';
import { inlineSecretWork } from './secret-work.js';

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
  // HTML password inputs strip CR and LF, and the interactive CLI prompt drops control characters
  // (< 0x20, 0x7f..0x9f), so all control characters must be rejected before hashing.
  for (const invalid of [
    'line one\nline two',
    'line one\rline two',
    'tab\tseparated password',
    'nul\u0000byte password',
    'esc\u001bsequence password',
    'del\u007fchar password',
    'c1\u0085control password',
  ]) {
    assert.throws(
      () => f.writer.setPersonPassword(f.owner.id, invalid),
      refused('INVALID_PARAMS', /line breaks or control characters/),
    );
  }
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

test('failed password checks reject before acquiring the credential store write lock', async (t) => {
  const f = fixture(t);
  f.writer.setPersonPassword(f.owner.id, 'owner valid password');
  const lockPath = join(dirname(f.runtime.path), 'credentials.lock');
  // Hold the store lock as a live process: any write-lock acquisition would fail with contention.
  writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
  t.after(() => rmSync(lockPath, { force: true }));
  const device = { deviceName: 'Lock check', deviceKind: 'cli' as const };
  await assert.rejects(
    f.writer.exchangePersonPassword({ password: 'wrong password value', device }),
    refused('AUTH_FAILED', /sign-in failed/i),
  );
  await assert.rejects(
    f.writer.exchangePersonPassword({
      principalId: 'unknown-person',
      password: 'owner valid password',
      device,
    }),
    refused('AUTH_FAILED', /sign-in failed/i),
  );
});

test('password rotation during async verification retries off-lock without sync scrypt under the lock', async (t) => {
  const f = fixture(t);
  const first = f.writer.setPersonPassword(f.owner.id, 'rotated same password');
  // Re-hash with a fresh salt: commit detects the changed hash and asks for an async retry.
  const second = f.writer.setPersonPassword(f.owner.id, 'rotated same password');
  const storeAfterRotation = loadCredentialStore(f.runtime.path);
  const device = { deviceName: 'Retry device', deviceKind: 'cli' as const };
  const noSyncVerify = {
    verify: () => {
      throw new Error('sync verify must never run under the lock');
    },
    issue: inlineSecretWork.issue,
  };
  const staleOutcome = commitVerifiedPersonPassword(
    storeAfterRotation,
    {
      principalId: f.owner.id,
      principalGeneration: first.principalGeneration,
      secret: first.secret,
    },
    device,
    Date.now(),
    noSyncVerify,
  );
  assert.equal(staleOutcome.next, storeAfterRotation);
  assert.equal(staleOutcome.result.status, 'stale');
  assert.deepEqual(staleOutcome.result.candidate.secret, second.secret);

  // Simulate a stale projection in a second runtime: first commit sees stale hash, retries async, and succeeds.
  const staleRuntime = new CredentialStoreRuntime(f.runtime.env);
  const staleWriter = new CredentialStoreWriter(staleRuntime, true);
  const beforeRehash = staleRuntime.snapshot();
  assert.equal(beforeRehash.personPasswords?.[0]?.secret.salt, second.secret.salt);
  f.writer.setPersonPassword(f.owner.id, 'rotated same password');
  const originalSnapshot = staleRuntime.snapshot.bind(staleRuntime);
  let servedStale = false;
  staleRuntime.snapshot = () => {
    if (!servedStale) {
      servedStale = true;
      return beforeRehash;
    }
    return originalSnapshot();
  };
  const grant = await staleWriter.exchangePersonPassword({
    password: 'rotated same password',
    device,
  });
  assert.equal(servedStale, true);
  assert.equal(grant.session.principalId, f.owner.id);

  // If rotated to a different password during verification, the async retry rejects with AUTH_FAILED.
  const beforeRotate = staleRuntime.snapshot();
  assert.ok(beforeRotate.personPasswords?.[0]);
  f.writer.setPersonPassword(f.owner.id, 'brand new password value');
  let servedStaleSecond = false;
  staleRuntime.snapshot = () => {
    if (!servedStaleSecond) {
      servedStaleSecond = true;
      return beforeRotate;
    }
    return originalSnapshot();
  };
  await assert.rejects(
    staleWriter.exchangePersonPassword({ password: 'rotated same password', device }),
    refused('AUTH_FAILED', /sign-in failed/i),
  );
  assert.equal(servedStaleSecond, true);
});

test('issueCredential honors a pre-generated credential id and rejects duplicates', (t) => {
  const f = fixture(t);
  const planned = generateCredentialId();
  const issued = f.writer.issueCredential(f.owner.id, 'planned', 'issued', undefined, {
    credentialId: planned,
  });
  assert.equal(issued.record.id, planned);
  assert.throws(
    () =>
      f.writer.issueCredential(f.owner.id, 'duplicate', 'issued', undefined, {
        credentialId: planned,
      }),
    /already reserved/,
  );
});

test('setPersonPassword fails closed when the target principal generation changed before commit', (t) => {
  const f = fixture(t);
  const original = f.writer.createPrincipal(
    { type: 'person', displayName: 'Original User' },
    [{ role: 'operator', scope: { kind: 'global' } }],
    'shared-person',
  );
  assert.equal(original.generation ?? 0, 0);

  // Admin retires the original account and reuses its ID for a replacement person (generation 1).
  f.writer.retirePrincipals([original.id]);
  const replacement = f.writer.createPrincipal(
    { type: 'person', displayName: 'Replacement User' },
    [{ role: 'operator', scope: { kind: 'global' } }],
    original.id,
    { reuseRetiredId: true },
  );
  assert.equal(replacement.generation, 1);

  // Stale generation from before an interactive password prompt must be refused.
  assert.throws(
    () => f.writer.setPersonPassword(original.id, 'password for original', 0),
    /changed identity/,
  );
  assert.equal(
    f.runtime.snapshot().personPasswords?.some((entry) => entry.principalId === original.id) ??
      false,
    false,
  );

  // Matching the replacement account's current generation succeeds.
  const record = f.writer.setPersonPassword(original.id, 'password for replacement', 1);
  assert.equal(record.principalGeneration, 1);
});
