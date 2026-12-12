// Disposable gateway proofs issue credentials in their own isolated home.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type CredentialStore,
  CredentialStoreRuntime,
  CredentialStoreWriter,
  parseCredentialWire,
  verifySecret,
} from '@farmslot/credential-store';
import type { Principal } from '@farmslot/protocol';

import { loadProfiles, saveProfiles } from '../../packages/cli/src/gateway-profiles.js';

export function testGatewayIdentity(home: string, url?: string): string {
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime, true);
  const principal = writer.createPrincipal({ type: 'service', displayName: 'test-automation' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const issued = writer.issueCredential(principal.id, 'protocol-proof');
  if (url) testGatewayProfile(home, url, issued.secret);
  return issued.secret;
}

export function testGatewayProfile(home: string, url: string, token: string, name = 'proof'): void {
  const file = join(home, 'gateways.json');
  const profiles = loadProfiles(file);
  profiles.gateways[name] = { url, authMode: 'token', secret: token };
  profiles.active ??= name;
  saveProfiles(profiles, file);
}

const SANDBOX_OWNER = 'test-automation';

/** The principal `token` authenticates as in this store, if it still does. */
function credentialPrincipal(store: CredentialStore, token = ''): Principal | undefined {
  const wire = parseCredentialWire(token);
  const record = store.credentials.find((entry) => entry.id === wire?.credentialId);
  if (!wire || !record || record.revokedAt !== null || !verifySecret(wire.secret, record.secret))
    return undefined;
  return store.principals.find((principal) => principal.id === record.principalId);
}

/**
 * Identity of an authenticated slot sandbox: the automation admin with its CLI profile, and the
 * credential its co-launched node registers with. Returns the admin, which owns native sessions.
 * Each part is checked against the store and only a missing or stale one is issued, so a start
 * after a crash or a machine change repairs the home instead of replacing its identities.
 */
export function sandboxGatewayIdentity(home: string, url: string, machine: string): string {
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime, true);

  if (!runtime.findPrincipal(SANDBOX_OWNER))
    writer.createPrincipal(
      { type: 'service', displayName: SANDBOX_OWNER },
      [{ role: 'admin', scope: { kind: 'global' } }],
      SANDBOX_OWNER,
    );
  const token = loadProfiles(join(home, 'gateways.json')).gateways.proof?.secret;
  const kept = credentialPrincipal(runtime.snapshot(), token)?.id === SANDBOX_OWNER;
  testGatewayProfile(
    home,
    url,
    token && kept ? token : writer.issueCredential(SANDBOX_OWNER, 'protocol-proof').secret,
  );

  const isNode = ({ subject }: Principal) =>
    subject.type === 'node' &&
    subject.machine === machine &&
    subject.nativeOwnerPrincipalId === SANDBOX_OWNER;
  const secretFile = join(home, 'node.secret');
  const secret = existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : undefined;
  const registered = credentialPrincipal(runtime.snapshot(), secret);
  if (registered && isNode(registered)) return SANDBOX_OWNER;
  const node =
    runtime.snapshot().principals.find(isNode) ??
    writer.createPrincipal(
      {
        type: 'node',
        displayName: `node-${machine}`,
        machine,
        nativeOwnerPrincipalId: SANDBOX_OWNER,
      },
      [],
    );
  const pending = `${secretFile}.tmp`;
  rmSync(pending, { force: true });
  writeFileSync(pending, `${writer.issueCredential(node.id, machine).secret}\n`, { mode: 0o600 });
  renameSync(pending, secretFile);
  return SANDBOX_OWNER;
}
