import os from 'node:os';

// gateway-auth.ts — auth probing + login flows against a gateway (ADR-036).
// Uses the shared gateway authentication and person-device session contracts.
import {
  exchangeSignInSecret,
  type GatewayAuthConnectResult,
  type PairingExchangeResult,
  type PersonSessionAuth,
  PersonSessionClient,
  PersonSessionEndedError,
  type PersonSignInSecret,
  type SelfPrincipalSummary,
} from '@farmslot/protocol';

import {
  forgetRejectedPersonCredential,
  GatewayClient,
  GatewayConnectionError,
  type GatewayCredential,
  GatewayRpcError,
} from './gateway-client.js';
import { type GatewayProfile, type GatewayProfilesFile, saveProfiles } from './gateway-profiles.js';

export const AUTH_PROBE_TIMEOUT_MS = 5_000;

export type GatewayAuthState = 'authenticated' | 'no-auth' | 'inactive' | 'unreachable';

export interface GatewayAuthProbe {
  state: GatewayAuthState;
  authMode?: string;
  detail?: string;
  principal?: SelfPrincipalSummary;
  errorCode?: string;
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
  const client = new GatewayClient({
    url,
    timeout: timeoutMs,
    credential: credential?.personSession ? credential : null,
  });
  try {
    const current = credential?.personSession ? await client.currentCredentials() : credential;
    const result = await client.call<GatewayAuthConnectResult>('auth.connect', {
      clientKind: 'ui',
      clientName: 'farmslot-cli',
      ...(current?.token ? { token: current.token } : {}),
      ...(current?.password ? { password: current.password } : {}),
    });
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
      : { state: 'authenticated', authMode: result.authMode, principal: result.principal };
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
      ...(err instanceof GatewayRpcError || err instanceof PersonSessionEndedError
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
  return new PersonSessionClient({
    storage: {
      load: async () => profile.personSession ?? null,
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
        credential: accessToken ? { token: accessToken } : null,
      }).call(method, params),
  });
}

export interface StagedPersonExchange {
  accessToken: string;
  personSession: PersonSessionAuth;
  /** Revokes the newly issued device session on the gateway when verification fails. */
  discard: () => Promise<void>;
}

/**
 * Exchanges a person credential, pairing code, or password for a device session in memory without
 * mutating or writing gateways.json. Call `verifyAndSavePersonExchange` to probe and commit it.
 */
export async function exchangePerson(
  profile: Pick<GatewayProfile, 'url'>,
  input: PersonSignInSecret,
): Promise<StagedPersonExchange> {
  let staged: PersonSessionAuth | null = null;
  const client = new PersonSessionClient({
    storage: {
      load: async () => staged,
      save: async (value) => {
        staged = value;
      },
    },
    request: (method, params, accessToken) =>
      new GatewayClient({
        url: profile.url,
        timeout: AUTH_PROBE_TIMEOUT_MS,
        credential: accessToken ? { token: accessToken } : null,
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
    const discard = async (): Promise<void> => {
      await new GatewayClient({
        url: profile.url,
        timeout: AUTH_PROBE_TIMEOUT_MS,
        credential: { token: accessToken },
      }).call('auth.session.revoke', { sessionId: session.session.id });
    };
    return { accessToken, personSession: session, discard };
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
    probe = await probeFn(profile.url, { token: staged.accessToken });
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
  try {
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
    }
    throw error;
  }
  return probe;
}
