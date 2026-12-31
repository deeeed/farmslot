import { nativeDeviceKey } from '@farmslot/mobile-websocket';
import type { PersonConnectParams, PersonSessionKeys } from '@farmslot/protocol';
import { dpopSigner } from '@farmslot/protocol/dpop';
import { GatewayPersonKeys } from '@farmslot/protocol/person-session-keys';

/** Runs one socket's `auth.connect` with what that socket may present. */
export type SocketAuthenticator = <T>(
  send: (credential: PersonConnectParams | { token?: string; password?: string }) => Promise<T>,
) => Promise<T>;

/**
 * This phone's key at one gateway, for every socket that signs in there. Null in a build without
 * the native signer (an older app under an over-the-air update, or the web), which stays unbound.
 */
export function gatewayDeviceKeys(url: string): () => Promise<PersonSessionKeys | null> {
  let keys: GatewayPersonKeys | null = null;
  return async () => {
    if (keys) return keys;
    const key = await nativeDeviceKey();
    if (key)
      keys ??= new GatewayPersonKeys({ url, clientKind: 'companion', signer: dpopSigner(key) });
    return keys;
  };
}

/** For a new sign-in: a phone whose key store fails still signs in, unbound as before. */
export async function signInDeviceKeys(url: string): Promise<PersonSessionKeys | null> {
  try {
    return await gatewayDeviceKeys(url)();
  } catch {
    return null;
  }
}
