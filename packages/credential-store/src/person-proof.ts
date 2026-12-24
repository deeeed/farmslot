// A fresh proof that the person holding a session still knows their own secret (ADR-084 linking).
import { parseCredentialWire, verifySecretAsync } from './credential-secret.js';
import type { CredentialStore } from './credential-store.js';
import { activePersonPasswords, primeDecoyPasswordSecret } from './person-passwords.js';

export type FreshPersonProof = { password: string } | { credential: string };

/** True only for this exact person's own password or unrevoked credential. */
export async function verifyPersonProof(
  store: CredentialStore,
  person: { principalId: string; principalGeneration: number },
  proof: FreshPersonProof,
): Promise<boolean> {
  if ('password' in proof) {
    const own = activePersonPasswords(store).find(
      (record) =>
        record.principalId === person.principalId &&
        record.principalGeneration === person.principalGeneration,
    );
    // Someone without a password costs the same derivation as a wrong one.
    const matched = await verifySecretAsync(
      proof.password,
      own?.secret ?? (await primeDecoyPasswordSecret()),
    );
    return own !== undefined && matched;
  }
  const wire = parseCredentialWire(proof.credential);
  const own = store.credentials.find(
    (record) =>
      record.id === wire?.credentialId &&
      record.principalId === person.principalId &&
      record.revokedAt === null,
  );
  return wire !== null && own !== undefined && (await verifySecretAsync(wire.secret, own.secret));
}
