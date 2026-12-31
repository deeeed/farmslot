import type { JsonWebKey } from 'node:crypto';
import os from 'node:os';

// gateway-auth.ts — auth probing + login flows against a gateway (ADR-036).
// Uses the shared gateway authentication and person-device session contracts.
import {
  exchangeSignInSecret,
  type PairingExchangeResult,
  type PersonDeviceSession,
  type PersonSessionAuth,
  PersonSessionClient,
  type PersonSessionKeys,
  type PersonSignInSecret,
  type SelfPrincipalSummary,
} from '@farmslot/protocol';
import { DPOP_DISCOVERY_PATH, parseGatewayDpopDiscovery } from '@farmslot/protocol/dpop';
import { GatewayPersonKeys } from '@farmslot/protocol/person-session-keys';

import {
  forgetRejectedPersonCredential,
  GatewayClient,
  GatewayConnectionError,
  type GatewayCredential,
} from './gateway-client.js';
import { withStoredBinding } from './gateway-credential.js';
import {
  deviceKeySigner,
  deviceKeysPath,
  newDeviceKey,
  removeDeviceKey,
  saveDeviceKey,
  storedDeviceSigner,
} from './gateway-device-key.js';
import { gatewayFetch } from './gateway-errors.js';
import {
  type GatewayProfile,
  type GatewayProfilesFile,
  profilesPath,
  saveProfiles,
} from './gateway-profiles.js';

export const AUTH_PROBE_TIMEOUT_MS = 5_000;

export type GatewayAuthState = 'authenticated' | 'no-auth' | 'inactive' | 'unreachable';

export interface GatewayAuthProbe {
  state: GatewayAuthState;
  authMode?: string;
  detail?: string;
  principal?: SelfPrincipalSummary;
  errorCode?: string;
  /** The gateway takes key-bound sign-ins, as it said on the socket. */
  wsTickets?: boolean;
}

/**
 * Whether the profile's address forwards the HTTP routes of key-bound sign-in. A proxy that passes
 * only `/ws` keeps people unbound, and locks them out once the gateway requires device keys.
 */
export async function deviceKeyRoutesReachable(url: string): Promise<boolean> {
  try {
    const response = await gatewayFetch(
      new URL(DPOP_DISCOVERY_PATH, url.replace(/^ws/iu, 'http')),
      { redirect: 'error', signal: AbortSignal.timeout(AUTH_PROBE_TIMEOUT_MS) },
    );
    return response.ok && parseGatewayDpopDiscovery(await response.json()) !== null;
  } catch {
    // Any failure, or a page that is not JSON, means the same to Doctor: not reachable here.
    return false;
  }
}

/**
 * Probe a gateway with EXACTLY the given credential (no env fallback):
 * authenticated / no-auth (gateway requires none) / inactive (rejected or
 * missing credential) / unreachable.
 */
export async function probeGatewayAuth(
  url: string,
  credential: GatewayCredential | undefined,
  timeoutMs: number = AUTH_PROBE_TIMEOUT_MS,
): Promise<GatewayAuthProbe> {
  const client = new GatewayClient({ url, timeout: timeoutMs, credential: credential ?? null });
  try {
    const result = await client.authenticate();
    if (result.principal?.subjectKind === 'person' && credential?.forgetLegacyPerson) {
      await credential.forgetLegacyPerson();
      return {
        state: 'inactive',
        detail: 'Sign in again using your person credential or a pairing code.',
        errorCode: 'AUTH_PERSON_SESSION_REQUIRED',
      };
    }
    return result.authMode === 'none'
      ? { state: 'no-auth', authMode: 'none', principal: result.principal }
      : {
          state: 'authenticated',
          authMode: result.authMode,
          principal: result.principal,
          ...(result.capabilities?.wsTickets === 1 ? { wsTickets: true } : {}),
        };
  } catch (err) {
    await forgetRejectedPersonCredential(err, credential);
    const detail = err instanceof Error ? err.message : String(err);
    // Typed transport failure = unreachable; anything else came back from the
    // gateway and means the credential was rejected/missing.
    if (err instanceof GatewayConnectionError) {
      return { state: 'unreachable', detail };
    }
    return {
      state: 'inactive',
      detail,
      ...(err instanceof Error && 'code' in err && typeof err.code === 'string'
        ? { errorCode: err.code }
        : {}),
    };
  }
}

/** Exchange a pairing code (shown by Command Center) for a credential. */
export async function exchangePairingCode(
  url: string,
  code: string,
  timeoutMs: number = AUTH_PROBE_TIMEOUT_MS,
): Promise<PairingExchangeResult['profile']> {
  const client = new GatewayClient({ url, timeout: timeoutMs, credential: null });
  const result = await client.call<PairingExchangeResult>('pairing.exchange', { code });
  return result.profile;
}

/** Human-facing summary line for a probe; never includes secrets. */
export function describeProbe(
  profileName: string,
  profile: GatewayProfile,
  probe: GatewayAuthProbe,
): string {
  switch (probe.state) {
    case 'authenticated':
      return `${profileName}: authenticated (${probe.authMode})${formatPrincipal(probe.principal)} at ${profile.url}`;
    case 'no-auth':
      return `${profileName}: reachable, no auth required${formatPrincipal(probe.principal)} at ${profile.url}`;
    case 'inactive':
      return `${profileName}: not signed in at ${profile.url}${probe.detail ? ` — ${probe.detail}` : ''}`;
    case 'unreachable':
      return `${profileName}: unreachable at ${profile.url}${probe.detail ? ` — ${probe.detail}` : ''}`;
  }
}

function formatPrincipal(principal: SelfPrincipalSummary | undefined): string {
  if (!principal) return '';
  const roles = principal.roles.length
    ? principal.roles.map((binding) => `${binding.role}:${binding.scope.kind}`).join(',')
    : 'no roles';
  return ` as ${principal.displayName} [${roles}]`;
}

export function personSessionClient(
  profile: GatewayProfile,
  profiles: GatewayProfilesFile,
): PersonSessionClient {
  let keys: GatewayPersonKeys | null = null;
  const deviceSigner = ({ id }: PersonDeviceSession) =>
    storedDeviceSigner(id, deviceKeysPath(profilesPath()));
  const client: PersonSessionClient = new PersonSessionClient({
    keys: async (session) => {
      const signer = session?.keyBound && deviceSigner(session);
      if (signer)
        keys ??= new GatewayPersonKeys({
          url: profile.url,
          clientKind: 'ui',
          signer,
          fetch: gatewayFetch,
        });
      return keys;
    },
    storage: {
      load: async () => withStoredBinding(profile.personSession, deviceSigner),
      save: async (value) => {
        if (value) {
          profile.personSession = value;
          profile.authMode = 'token';
        } else {
          delete profile.personSession;
          delete profile.authMode;
        }
        delete profile.secret;
        saveProfiles(profiles);
      },
    },
    request: (method, params, accessToken) =>
      new GatewayClient({
        url: profile.url,
        timeout: 5_000,
        credential: accessToken ? { token: accessToken, keys: client } : null,
      }).call(method, params),
  });
  return client;
}

export interface StagedPersonExchange {
  accessToken: string;
  personSession: PersonSessionAuth;
  /** Set when the session was bound to a new device key, which is not on disk yet. */
  bound?: { key: JsonWebKey; keys: PersonSessionKeys };
  /** Revokes the newly issued device session on the gateway when verification fails. */
  discard: () => Promise<void>;
}

/**
 * Exchanges a person credential, pairing code, or password for a device session in memory without
 * mutating or writing gateways.json. Call `verifyAndSavePersonExchange` to probe and commit it.
 * `bind` ties the session to a new device key where the gateway supports it. Only `farmslot login`
 * asks for that: an older CLI on this machine cannot use a bound session.
 */
export async function exchangePerson(
  profile: Pick<GatewayProfile, 'url'>,
  input: PersonSignInSecret,
  { bind = false }: { bind?: boolean } = {},
): Promise<StagedPersonExchange> {
  let staged: PersonSessionAuth | null = null;
  const key = newDeviceKey();
  const keys = new GatewayPersonKeys({
    url: profile.url,
    clientKind: 'ui',
    signer: deviceKeySigner(key),
    fetch: gatewayFetch,
    // Nothing binds a CLI session later, so a passing outage must not leave it unbound for good.
    bindOrFail: true,
  });
  const client = new PersonSessionClient({
    keys: async () => (bind ? keys : null),
    storage: {
      load: async () => staged,
      save: async (value) => {
        staged = value;
      },
    },
    request: (method, params) =>
      new GatewayClient({
        url: profile.url,
        timeout: AUTH_PROBE_TIMEOUT_MS,
        credential: null,
      }).call(method, params),
  });
  const device = {
    deviceName: `CLI on ${os.hostname()}`.slice(0, 128),
    deviceKind: 'cli' as const,
  };
  try {
    const accessToken = await exchangeSignInSecret(
      input,
      (secret) => client.exchange({ ...secret, ...device }),
      profile.url,
    );
    if (!staged) throw new Error('Gateway returned an invalid person session.');
    const session: PersonSessionAuth = staged;
    const bound = session.session.keyBound ? { key, keys } : undefined;
    const discard = async (): Promise<void> => {
      await new GatewayClient({
        url: profile.url,
        timeout: AUTH_PROBE_TIMEOUT_MS,
        credential: { token: accessToken, keys: bound?.keys },
      }).call('auth.session.revoke', { sessionId: session.session.id });
    };
    return { accessToken, personSession: session, bound, discard };
  } finally {
    await client.dispose();
  }
}

export interface VerifyPersonExchangeOptions {
  probe?: typeof probeGatewayAuth;
  save?: typeof saveProfiles;
}

/**
 * Verifies a staged person device session before committing it to gateways.json. If verification
 * fails or throws, the previous profile login is left untouched and the unverified session is
 * revoked on the gateway.
 */
export async function verifyAndSavePersonExchange(
  profile: GatewayProfile,
  profiles: GatewayProfilesFile,
  staged: StagedPersonExchange,
  options: VerifyPersonExchangeOptions = {},
): Promise<GatewayAuthProbe> {
  const probeFn = options.probe ?? probeGatewayAuth;
  const saveFn = options.save ?? saveProfiles;
  let probe: GatewayAuthProbe;
  try {
    probe = await probeFn(profile.url, { token: staged.accessToken, keys: staged.bound?.keys });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      await staged.discard();
    } catch (discardError) {
      throw new AggregateError(
        [error, discardError],
        `${reason} The unverified device session could not be revoked: ${
          discardError instanceof Error ? discardError.message : String(discardError)
        }`,
      );
    }
    throw error;
  }
  const verified =
    probe.state === 'authenticated' &&
    probe.principal?.subjectKind === 'person' &&
    probe.principal.id === staged.personSession.session.principalId;
  if (!verified) {
    let revokeNote = '';
    try {
      await staged.discard();
    } catch (discardError) {
      revokeNote = ` (also failed to revoke the unverified device session: ${
        discardError instanceof Error ? discardError.message : String(discardError)
      })`;
    }
    if (probe.state === 'authenticated') {
      return {
        state: 'inactive',
        detail: `The gateway did not verify this person sign-in.${revokeNote}`,
        errorCode: 'AUTH_FAILED',
      };
    }
    return revokeNote
      ? { ...probe, detail: `${probe.detail ?? 'Verification failed.'}${revokeNote}` }
      : probe;
  }
  const previousSession = profile.personSession;
  const previousAuthMode = profile.authMode;
  const previousSecret = profile.secret;
  profile.personSession = staged.personSession;
  profile.authMode = 'token';
  delete profile.secret;
  const keysPath = deviceKeysPath(profilesPath());
  const { id } = staged.personSession.session;
  let keyStored = false;
  try {
    // The key first: a saved session without its key could not be used.
    if (staged.bound) {
      saveDeviceKey(id, staged.bound.key, keysPath);
      keyStored = true;
    }
    saveFn(profiles);
  } catch (error) {
    if (previousSession !== undefined) profile.personSession = previousSession;
    else delete profile.personSession;
    if (previousAuthMode !== undefined) profile.authMode = previousAuthMode;
    else delete profile.authMode;
    if (previousSecret !== undefined) profile.secret = previousSecret;
    else delete profile.secret;
    const reason = error instanceof Error ? error.message : String(error);
    try {
      await staged.discard();
    } catch (discardError) {
      throw new AggregateError(
        [error, discardError],
        `${reason} The unsaved device session could not be revoked: ${
          discardError instanceof Error ? discardError.message : String(discardError)
        }`,
      );
    } finally {
      if (keyStored) removeDeviceKey(id, keysPath);
    }
    throw error;
  }
  if (previousSession?.session.id !== id) removeDeviceKey(previousSession?.session.id, keysPath);
  return probe;
}
