import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { CredentialStoreRuntime, loadCredentialStore } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { CredentialStoreWriter } from './credential-store-writer.js';
import { authorityBlock } from './external-identities.js';
import {
  gitHubAppSecretPath,
  preparedGitHubAppKeySet,
  readGitHubAppSecret,
  writeGitHubAppSecrets,
} from './github-app-secrets.js';
import { GitHubIdentityWriter } from './github-identity-writer.js';
import { gatewaySignInMethods } from './person-passwords.js';

const ADMIN = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const DEVICE = { deviceName: 'laptop', deviceKind: 'cli' as const };
const BINDING = {
  host: 'github.com' as const,
  id: 9001,
  login: 'acme',
  app: { id: 77, clientId: 'Iv23', slug: 'farmslot', installationId: 501 },
  publicOrigin: 'https://farm.example',
  returnTargets: ['https://farm.example/'],
};

const SECRETS = {
  privateKey: generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey,
  clientSecret: 'client-secret-value',
  webhookSecret: 'w'.repeat(20),
};

/** A single operator as every install has today: one admin person, a credential, a live session. */
async function singleOperator(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), 'github-identity-store-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime);
  const owner = writer.createPrincipal({ type: 'person', displayName: 'owner' }, ADMIN);
  const credential = writer.issueCredential(owner.id, 'owner');
  const session = await writer.exchangePersonCredential(credential.secret, DEVICE);
  return { home, runtime, writer, owner, credential, session };
}

function refused(diagnostic: string) {
  return (error: unknown) =>
    error instanceof CredentialStoreRefusalError && error.diagnostic === diagnostic;
}

test('a version 2 store keeps working unchanged until an organization is bound', async (t) => {
  const f = await singleOperator(t);
  const copy = mkdtempSync(join(tmpdir(), 'github-identity-copy-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(f.home, copy, { recursive: true });
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: copy });
  const writer = new CredentialStoreWriter(runtime);
  assert.deepEqual(runtime.snapshot(), f.runtime.snapshot());

  await writer.refreshPersonSession(f.session.refreshToken);
  await writer.exchangePersonCredential(f.credential.secret, DEVICE);
  const raw: unknown = JSON.parse(readFileSync(runtime.path, 'utf8'));
  assert.ok(raw && typeof raw === 'object' && 'schemaVersion' in raw);
  assert.equal(raw.schemaVersion, 2, 'an older gateway can still open this store');
  assert.equal('organization' in raw || 'externalIdentities' in raw, false);
  assert.equal(gatewaySignInMethods(runtime.snapshot()).githubOrganization, undefined);

  // Binding upgrades the same store in place; every earlier way in still works.
  new GitHubIdentityWriter(runtime).bindOrganizationOffline(BINDING, SECRETS);
  assert.equal(loadCredentialStore(runtime.path).schemaVersion, 3);
  await writer.refreshPersonSession(f.session.refreshToken);
  await writer.exchangePersonCredential(f.credential.secret, DEVICE);
});

test('GitHub state in a version 2 store, or GitHub granting admin, is refused', async (t) => {
  const f = await singleOperator(t);
  new GitHubIdentityWriter(f.runtime).bindOrganizationOffline(BINDING, SECRETS);
  const good = readFileSync(f.runtime.path, 'utf8');
  const refuses = (edit: (store: Record<string, unknown>) => void) => {
    const store: Record<string, unknown> = JSON.parse(good);
    edit(store);
    writeFileSync(f.runtime.path, JSON.stringify(store));
    assert.throws(() => loadCredentialStore(f.runtime.path));
  };
  refuses((store) => (store.schemaVersion = 2));
  refuses((store) => {
    store.principals = f.runtime
      .snapshot()
      .principals.map((entry) => ({ ...entry, roles: [{ ...ADMIN[0], source: 'github' }] }));
  });
  writeFileSync(f.runtime.path, good);
  loadCredentialStore(f.runtime.path);
});

test('an admin who never links GitHub always remains', async (t) => {
  const f = await singleOperator(t);
  const github = new GitHubIdentityWriter(f.runtime);
  const owner = { principalId: f.owner.id, principalGeneration: 0 };
  const member = (userId: number) => ({ userId, login: `user-${userId}`, checkedAt: Date.now() });
  assert.throws(() => github.link(owner, member(1)), refused('GITHUB_NOT_CONFIGURED'));
  github.bindOrganizationOffline(BINDING, SECRETS);
  assert.throws(() => github.link(owner, member(1)), refused('BREAK_GLASS_ADMIN_REQUIRED'));

  const spare = f.writer.createPrincipal({ type: 'person', displayName: 'spare' }, ADMIN);
  const key = f.writer.issueCredential(spare.id, 'spare');
  github.link(owner, member(1));
  assert.throws(
    () => f.writer.revokeCredential(key.record.id),
    refused('BREAK_GLASS_ADMIN_REQUIRED'),
  );
  assert.throws(
    () => f.writer.revokeRole(spare.id, 'admin', { kind: 'global' }),
    refused('BREAK_GLASS_ADMIN_REQUIRED'),
  );
  assert.throws(
    () => github.bindOrganizationOffline({ ...BINDING, id: 9002, login: 'other' }, SECRETS),
    refused('ORGANIZATION_ALREADY_BOUND'),
  );
});

test('a suspended admin does not count as the admin that must remain', async (t) => {
  const f = await singleOperator(t);
  const github = new GitHubIdentityWriter(f.runtime);
  const spare = f.writer.createPrincipal({ type: 'person', displayName: 'spare' }, ADMIN);
  const spareKey = f.writer.issueCredential(spare.id, 'spare');
  github.bindOrganizationOffline(BINDING, SECRETS);
  const linked = github.link(
    { principalId: f.owner.id, principalGeneration: 0 },
    { userId: 1, login: 'owner-gh', checkedAt: Date.now() },
  );
  const [suspended] = github.recordMembershipChecks([
    { identityId: linked.id, checkedAt: Date.now() + 1, outcome: 'not-member' },
  ]);
  assert.equal(suspended?.principalId, f.owner.id);
  const store = f.runtime.snapshot();
  const owner = store.principals.find((entry) => entry.id === f.owner.id);
  assert.ok(owner, 'suspended, never removed');
  assert.equal(authorityBlock(store, owner, Date.now()), 'suspended');
  assert.throws(() => f.writer.revokeCredential(spareKey.record.id));

  // A check that began before the suspension cannot lift it, and neither can a member answer.
  github.recordMembershipChecks([
    { identityId: linked.id, checkedAt: Date.now() + 2, outcome: 'member', login: 'owner-gh' },
  ]);
  assert.equal(f.runtime.snapshot().externalIdentities?.[0]?.status, 'suspended');
});

test('App secrets live in private files outside the store, and only a saved binding replaces them', async (t) => {
  const f = await singleOperator(t);
  const env = { FARMSLOT_HOME: f.home };
  const github = new GitHubIdentityWriter(f.runtime);
  const prepared = preparedGitHubAppKeySet(BINDING.app.id);
  assert.throws(() => writeGitHubAppSecrets(prepared, { ...SECRETS, privateKey: 'no key' }, env));
  assert.throws(() => readGitHubAppSecret(prepared, 'clientSecret', env), /missing/u);
  writeGitHubAppSecrets(prepared, SECRETS, env);

  const { keySet } = github.bindOrganizationOffline(BINDING, SECRETS).app;
  assert.throws(() => readGitHubAppSecret(prepared, 'clientSecret', env), /missing/u);
  for (const name of ['privateKey', 'clientSecret', 'webhookSecret'] as const) {
    assert.equal(readGitHubAppSecret(keySet, name, env), SECRETS[name].trim());
    assert.equal(statSync(gitHubAppSecretPath(keySet, name, env)).mode & 0o777, 0o600);
    assert.equal(dirname(gitHubAppSecretPath(keySet, name, env)), dirname(f.runtime.path));
  }
  assert.equal(readFileSync(f.runtime.path, 'utf8').includes('client-secret-value'), false);

  const rotated = { ...SECRETS, clientSecret: 'rotated' };
  const inUse = () => {
    const app = loadCredentialStore(f.runtime.path).organization?.app;
    assert.ok(app);
    return readGitHubAppSecret(app.keySet, 'clientSecret', env);
  };
  const other = { ...BINDING, id: BINDING.id + 1 };
  assert.throws(
    () => github.bindOrganizationOffline(other, rotated),
    refused('ORGANIZATION_ALREADY_BOUND'),
  );
  assert.equal(inUse(), SECRETS.clientSecret);

  // The keys are written, then saving the store fails: a store field that JSON cannot hold.
  assert.throws(() =>
    github.bindOrganizationOffline(
      // @ts-expect-error JSON has no bigint
      { ...BINDING, returnTargets: [1n] },
      rotated,
    ),
  );
  assert.equal(inUse(), SECRETS.clientSecret);

  // Two setups in a row: tidying up after the first cannot remove the keys of the second.
  github.bindOrganizationOffline({ ...BINDING, app: { ...BINDING.app, id: 78 } }, rotated);
  github.bindOrganizationOffline(BINDING, rotated);
  assert.equal(inUse(), 'rotated');
  assert.throws(() => readGitHubAppSecret(keySet, 'clientSecret', env), /missing/u);
});
