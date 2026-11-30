import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CredentialStoreRuntime } from './credential-store.js';
import { CredentialStoreWriter } from './credential-store-writer.js';

function fixture(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), 'credential-writer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { FARMSLOT_HOME: home };
  const runtime = new CredentialStoreRuntime(env);
  const writer = new CredentialStoreWriter(runtime, true);
  writer.createPrincipal({ type: 'service', displayName: 'farm-automation' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  writer.issueCredential('farm-automation', 'automation');
  return { home, env, runtime, writer };
}

test('issueExclusiveLocalNodeCredential creates and issues a single local node credential under the write lock', (t) => {
  const f = fixture(t);
  const reservedId = 'a'.repeat(32);
  const issued = f.writer.issueExclusiveLocalNodeCredential('mac-local', {
    credentialId: reservedId,
    displayName: 'mac-local',
  });
  assert.equal(issued.record.id, reservedId);
  assert.equal(issued.record.principalId, 'node-mac-local');
  const node = f.runtime.findPrincipal('node-mac-local');
  assert.ok(node);
  assert.equal(node.subject.type, 'node');
  assert.equal(node.subject.machine, 'mac-local');
  assert.equal(
    f.runtime
      .snapshot()
      .credentials.filter((record) => record.principalId === node.id && record.revokedAt === null)
      .length,
    1,
  );
});

test('issueExclusiveLocalNodeCredential refuses when another active credential is present under the lock', (t) => {
  const f = fixture(t);
  const node = f.writer.createPrincipal(
    { type: 'node', displayName: 'node-mac-local', machine: 'mac-local' },
    [],
  );
  const first = f.writer.issueCredential(node.id, 'mac-local');
  assert.throws(
    () =>
      f.writer.issueExclusiveLocalNodeCredential('mac-local', {
        expectedPrincipal: { id: node.id, generation: node.generation ?? 0 },
      }),
    /already has an active credential/,
  );
  assert.equal(
    f.runtime
      .snapshot()
      .credentials.filter((record) => record.principalId === node.id && record.revokedAt === null)
      .length,
    1,
  );

  // Once the previous credential is revoked, exclusive issuance succeeds for the same generation.
  f.writer.revokeCredential(first.record.id);
  const replacement = f.writer.issueExclusiveLocalNodeCredential('mac-local', {
    expectedPrincipal: { id: node.id, generation: node.generation ?? 0 },
  });
  assert.equal(replacement.record.principalId, node.id);
});

test('issueExclusiveLocalNodeCredential rejects stale principal generations and mismatched machine bindings', (t) => {
  const f = fixture(t);
  const original = f.writer.createPrincipal(
    { type: 'node', displayName: 'node-mac-local', machine: 'mac-local' },
    [],
    'node-mac-local',
  );
  f.writer.retirePrincipals(['node-mac-local']);
  const replacement = f.writer.createPrincipal(
    { type: 'node', displayName: 'node-mac-local', machine: 'mac-local' },
    [],
    'node-mac-local',
    { reuseRetiredId: true },
  );
  assert.notEqual(replacement.generation ?? 0, original.generation ?? 0);

  // Stale generation selected before retirement must be rejected inside the lock.
  assert.throws(
    () =>
      f.writer.issueExclusiveLocalNodeCredential('mac-local', {
        expectedPrincipal: { id: original.id, generation: original.generation ?? 0 },
      }),
    /previous identity/,
  );

  // Mismatched machine binding must be rejected inside the lock.
  assert.throws(
    () =>
      f.writer.issueExclusiveLocalNodeCredential('other-mac', {
        expectedPrincipal: { id: replacement.id, generation: replacement.generation ?? 0 },
      }),
    /not a node principal for machine 'other-mac'/,
  );

  // Non-node principal must be rejected inside the lock.
  assert.throws(
    () =>
      f.writer.issueExclusiveLocalNodeCredential('mac-local', {
        expectedPrincipal: { id: 'farm-automation', generation: 0 },
      }),
    /not a node principal for machine 'mac-local'/,
  );
});

test('issueExclusiveLocalNodeCredential refuses when multiple node principals exist for the machine', (t) => {
  const f = fixture(t);
  const first = f.writer.createPrincipal(
    { type: 'node', displayName: 'node-mac-local', machine: 'mac-local' },
    [],
  );
  f.writer.createPrincipal(
    { type: 'node', displayName: 'node-mac-local-2', machine: 'mac-local' },
    [],
  );
  assert.throws(
    () =>
      f.writer.issueExclusiveLocalNodeCredential('mac-local', {
        expectedPrincipal: { id: first.id, generation: first.generation ?? 0 },
      }),
    /Consolidate node principals/,
  );
  assert.throws(
    () => f.writer.issueExclusiveLocalNodeCredential('mac-local'),
    /Consolidate node principals/,
  );
});

test('issueCredential with requireGlobalAdmin refuses non-admin principals without activating the store', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'credential-writer-unactivated-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime, true);
  const member = writer.createPrincipal(
    { type: 'person', displayName: 'member' },
    [{ role: 'operator', scope: { kind: 'global' } }],
    'member',
  );
  assert.throws(
    () =>
      writer.issueCredential(member.id, 'cli', 'issued', member.generation ?? 0, {
        requireGlobalAdmin: true,
      }),
    /must hold the global admin role/i,
  );
  assert.equal(runtime.snapshot().activatedAt, null);
  assert.equal(runtime.snapshot().credentials.length, 0);

  const admin = writer.createPrincipal(
    { type: 'person', displayName: 'owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );
  const issued = writer.issueCredential(admin.id, 'cli', 'issued', admin.generation ?? 0, {
    requireGlobalAdmin: true,
  });
  assert.equal(issued.record.principalId, admin.id);
  assert.ok(runtime.snapshot().activatedAt);
});
