// The device keys of `farmslot login` (ADR-087), in <FARMSLOT_HOME>/gateway-keys.json (0600) beside
// gateways.json. A separate file: an older CLI rewrites gateways.json and would drop a key in it.
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type JsonWebKey,
  randomBytes,
  sign,
} from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  type GatewayProfilesFile,
  readPrivateFile,
  withCredentialLock,
  writePrivateFile,
} from '@farmslot/credential-store';
import { isRecord } from '@farmslot/protocol';
import { type DpopSigner, dpopSigner } from '@farmslot/protocol/dpop';

interface DeviceKeysFile {
  version: 1;
  /** Private JWKs by the device session each was bound to. */
  keys: Record<string, JsonWebKey>;
}

export function deviceKeysPath(profilesFile: string): string {
  return join(dirname(profilesFile), 'gateway-keys.json');
}

function refuse(message: string): never {
  throw new Error(message);
}

/** Errors name the file and never quote it: it holds private keys. */
function load(path: string): DeviceKeysFile {
  if (!existsSync(path)) return { version: 1, keys: {} };
  let value: unknown;
  try {
    value = JSON.parse(readPrivateFile(path, refuse));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return refuse(`${path} is not valid JSON; fix or remove it, then run: farmslot login`);
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.keys))
    return refuse(`${path} is not a device key file; remove it, then run: farmslot login`);
  const keys = Object.entries(value.keys).filter((entry): entry is [string, JsonWebKey] =>
    isRecord(entry[1]),
  );
  return { version: 1, keys: Object.fromEntries(keys) };
}

export function newDeviceKey(): JsonWebKey {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
}

export function deviceKeySigner(jwk: JsonWebKey): DpopSigner {
  const { x, y } = jwk;
  if (!x || !y) return refuse('The stored device key is incomplete. Run: farmslot login');
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  return dpopSigner({
    x,
    y,
    randomId: () => randomBytes(16).toString('base64url'),
    sha256: async (text) => createHash('sha256').update(text).digest('base64url'),
    sign: async (text) =>
      sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  });
}

export function storedDeviceSigner(sessionId: string, path: string): DpopSigner | null {
  const jwk = load(path).keys[sessionId];
  return jwk ? deviceKeySigner(jwk) : null;
}

/** Stores `added`, and drops the keys of sessions no profile holds any more. */
export function saveDeviceKeys(
  profiles: GatewayProfilesFile,
  path: string,
  added?: { sessionId: string; key: JsonWebKey },
): void {
  if (!added && !existsSync(path)) return;
  withCredentialLock(
    () => {
      const held = new Set(
        Object.values(profiles.gateways).map(({ personSession }) => personSession?.session.id),
      );
      const kept = Object.entries(load(path).keys).filter(([id]) => held.has(id));
      if (added) kept.push([added.sessionId, added.key]);
      const file: DeviceKeysFile = { version: 1, keys: Object.fromEntries(kept) };
      writePrivateFile(path, JSON.stringify(file, null, 2));
    },
    { FARMSLOT_HOME: dirname(path) },
  );
}
