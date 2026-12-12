// Disposable gateway proofs issue credentials in their own isolated home.
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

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

// The principal id testGatewayIdentity derives from its display name.
const SANDBOX_OWNER = 'test-automation';

/**
 * Identity of an authenticated slot sandbox: the automation admin with its CLI profile, and the
 * credential its co-launched node registers with. Keeps an identity the home already has.
 */
export function sandboxGatewayIdentity(home: string, url: string, machine: string): void {
  const nodeSecret = join(home, 'node.secret');
  const profilesFile = join(home, 'gateways.json');
  if (existsSync(nodeSecret)) {
    const token = loadProfiles(profilesFile).gateways.proof?.secret;
    if (!token)
      throw new Error(`Sandbox home ${home} has no automation profile; delete it and retry.`);
    testGatewayProfile(home, url, token);
    return;
  }
  // The node secret is written last, so without it an earlier attempt stopped halfway.
  rmSync(join(home, 'credentials.json'), { force: true });
  rmSync(profilesFile, { force: true });
  testGatewayIdentity(home, url);
  const writer = new CredentialStoreWriter(
    new CredentialStoreRuntime({ FARMSLOT_HOME: home }),
    true,
  );
  const node = writer.createPrincipal(
    {
      type: 'node',
      displayName: `node-${machine}`,
      machine,
      nativeOwnerPrincipalId: SANDBOX_OWNER,
    },
    [],
  );
  writeFileSync(nodeSecret, `${writer.issueCredential(node.id, machine).secret}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
}
