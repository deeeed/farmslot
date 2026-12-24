import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CredentialStoreRuntime } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { CredentialStoreWriter } from './credential-store-writer.js';
import type { ConfirmedGitHubMember } from './external-identities.js';
import { GitHubIdentityWriter } from './github-identity-writer.js';

const GLOBAL = { kind: 'global' as const };
const BY_HAND = { role: 'member', scope: GLOBAL };
const BY_GITHUB = { ...BY_HAND, source: 'github' };
const DEVICE = { deviceName: 'laptop', deviceKind: 'cli' as const };
const SECRETS = {
  privateKey: generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey,
  clientSecret: 'client-secret-value',
  webhookSecret: 'w'.repeat(20),
};

function boundStore(t: { after(fn: () => void): void }, memberTeams?: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'member-provisioning-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime);
  const owner = writer.createPrincipal({ type: 'person', displayName: 'owner' }, [
    { role: 'admin', scope: GLOBAL },
  ]);
  writer.issueCredential(owner.id, 'owner');
  const github = new GitHubIdentityWriter(runtime);
  github.bindOrganizationOffline(
    {
      host: 'github.com',
      id: 9001,
      login: 'acme',
      app: { id: 77, clientId: 'Iv23', slug: 'farmslot', installationId: 501 },
      publicOrigin: 'https://farm.example',
      returnTargets: ['https://farm.example/'],
      ...(memberTeams ? { memberTeams } : {}),
    },
    SECRETS,
  );
  return { runtime, writer, github };
}

function confirmed(eligible: boolean | undefined, checkedAt = Date.now()): ConfirmedGitHubMember {
  return { userId: 5, login: 'sam', checkedAt, eligible };
}

function refused(diagnostic: string) {
  return (error: unknown) =>
    error instanceof CredentialStoreRefusalError && error.diagnostic === diagnostic;
}

test('a first sign-in creates one member, who keeps the same identity after leaving and returning', async (t) => {
  const { runtime, writer, github } = boundStore(t);
  const first = await github.signIn(confirmed(true), DEVICE);
  const created = runtime.findPrincipal('gh-5');
  assert.deepEqual(created, {
    id: 'gh-5',
    subject: { type: 'person', displayName: 'sam' },
    roles: [BY_GITHUB],
  });
  assert.equal(first.session.principalId, 'gh-5');

  const [identity] = runtime.snapshot().externalIdentities ?? [];
  const leftAt = Date.now() + 1;
  github.recordMembershipChecks([
    { identityId: identity.id, checkedAt: leftAt, outcome: 'not-member' },
  ]);
  await assert.rejects(writer.refreshPersonSession(first.refreshToken));

  const again = await github.signIn(confirmed(true, Date.now() + 1_000), DEVICE);
  assert.equal(again.session.principalId, 'gh-5');
  assert.equal(again.session.principalGeneration, 0);
  assert.deepEqual(runtime.findPrincipal('gh-5'), created);
  assert.equal(runtime.snapshot().externalIdentities?.length, 1);
});

test('a taken or retired id refuses the first sign-in', async (t) => {
  const taken = boundStore(t);
  taken.writer.createPrincipal({ type: 'person', displayName: 'x' }, [], 'gh-5');
  await assert.rejects(
    taken.github.signIn(confirmed(true), DEVICE),
    refused('GITHUB_IDENTITY_TAKEN'),
  );

  const retired = boundStore(t);
  await retired.github.signIn(confirmed(true), DEVICE);
  retired.writer.retirePrincipals(['gh-5']);
  assert.equal(retired.runtime.findPrincipal('gh-5'), undefined);
  await assert.rejects(
    retired.github.signIn(confirmed(true), DEVICE),
    refused('GITHUB_IDENTITY_TAKEN'),
  );
});

test('named teams decide who becomes a member, and an unanswered question admits nobody', async (t) => {
  const { runtime, github } = boundStore(t, ['mobile']);
  await assert.rejects(github.signIn(confirmed(false), DEVICE), refused('GITHUB_TEAM_REQUIRED'));
  await assert.rejects(github.signIn(confirmed(undefined), DEVICE), refused('GITHUB_UNAVAILABLE'));
  assert.equal(runtime.findPrincipal('gh-5'), undefined);

  await github.signIn(confirmed(true), DEVICE);
  const [identity] = runtime.snapshot().externalIdentities ?? [];
  const answer = (eligible: boolean | undefined) =>
    github.recordMembershipChecks([
      {
        identityId: identity.id,
        checkedAt: Date.now() + 1,
        outcome: 'member',
        login: 'sam',
        eligible,
      },
    ]);
  answer(undefined);
  assert.deepEqual(runtime.findPrincipal('gh-5')?.roles, [BY_GITHUB]);
  answer(false);
  assert.deepEqual(runtime.findPrincipal('gh-5')?.roles, []);
  // Signed in with GitHub before that check, and finished after it.
  await github.signIn(confirmed(true, Date.now() - 1_000), DEVICE);
  assert.deepEqual(runtime.findPrincipal('gh-5')?.roles, [], 'the later answer wins');
  answer(true);
  assert.deepEqual(runtime.findPrincipal('gh-5')?.roles, [BY_GITHUB]);
});

test('GitHub never removes a role given by hand, and nobody removes its own by hand', async (t) => {
  const { runtime, writer, github } = boundStore(t, ['mobile']);
  await github.signIn(confirmed(true), DEVICE);
  assert.throws(
    () => writer.revokeRole('gh-5', 'member', GLOBAL),
    refused('ROLE_GRANTED_BY_GITHUB'),
  );
  writer.grantRole('gh-5', 'member', GLOBAL);
  writer.grantRole('gh-5', 'operator', GLOBAL);
  const [identity] = runtime.snapshot().externalIdentities ?? [];
  github.recordMembershipChecks([
    {
      identityId: identity.id,
      checkedAt: Date.now() + 1,
      outcome: 'member',
      login: 'sam',
      eligible: false,
    },
  ]);
  assert.deepEqual(runtime.findPrincipal('gh-5')?.roles, [
    BY_HAND,
    { role: 'operator', scope: GLOBAL },
  ]);
  assert.deepEqual(writer.revokeRole('gh-5', 'member', GLOBAL).roles, [
    { role: 'operator', scope: GLOBAL },
  ]);
});

test('the member role needs an organization', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'member-role-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const writer = new CredentialStoreWriter(new CredentialStoreRuntime({ FARMSLOT_HOME: home }));
  assert.throws(
    () =>
      writer.createPrincipal({ type: 'person', displayName: 'sam' }, [
        { role: 'member', scope: GLOBAL },
      ]),
    refused('GITHUB_NOT_CONFIGURED'),
  );
});
