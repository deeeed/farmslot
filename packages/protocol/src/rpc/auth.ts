import { isRecord } from '../recipe/common.js';
import {
  PASSWORD_TRANSPORT_INSECURE,
  passwordProtectedUrl,
  passwordTransportMessage,
} from '../transport/password-transport.js';

import type { GitHubSignInProof } from './auth-github.js';
import type { GatewayVoiceSttCapability } from './gateway.js';
import type { RoleBinding, SelfPrincipalSummary } from './principal.js';
import { Methods } from './registry.js';
import type { ResourceObserversCapability } from './resource-observers.js';

export const AuthMethods = {
  connect: Methods.AUTH_CONNECT,
  sessionExchange: Methods.AUTH_SESSION_EXCHANGE,
  sessionRefresh: Methods.AUTH_SESSION_REFRESH,
  sessionList: Methods.AUTH_SESSION_LIST,
  sessionRevoke: Methods.AUTH_SESSION_REVOKE,
  githubStart: Methods.AUTH_GITHUB_START,
  githubLinkStart: Methods.AUTH_GITHUB_LINK_START,
  githubLinkComplete: Methods.AUTH_GITHUB_LINK_COMPLETE,
} as const;

export type GatewayAuthClientKind = 'ui' | 'companion' | 'node';
export type GatewayAuthMode = 'none' | 'token' | 'password';
/** `member`: the caller's PRs, review requests and machines, and native chat if they own a node. */
export type GatewayWorkspaceAccess = 'farm' | 'member' | 'native' | 'none';

/** Experimental ADR-071 notification capability, present on every new gateway connect reply. */
export interface GatewayResourceChangesCapability {
  /** Dispatch verifies node producer admission for source-backed observed reads. */
  observedReads?: 1;
  workspaceReads?: 1;
  version: 1;
  epoch: string;
  versionLists: boolean;
  /** The `RUN_LIST_SUMMARY_REVISION` of its summary rows; absent before revision 2. */
  summaryRows?: number;
  /** Advertise only once the named read stamps, collector writers and admission work together. */
  upstreamObservers?: ResourceObserversCapability;
  /**
   * Entity sync (ADR-071 Amendment 4): fleet.status and pr.list support { versions: true } and
   * { ids: string[] } reads; resource.changed carries a typed ChangedEntity for slot, PR and
   * machine keys; their collection keys carry membershipRevision.
   */
  entitySync?: boolean;
}

export interface GatewayAuthConnectParams {
  clientKind: GatewayAuthClientKind;
  token?: string;
  password?: string;
  clientName?: string;
  protocolVersion?: string;
  /** A single-use ticket for a key-bound person session, with `dpop` and without `token`. */
  ticket?: string;
  /** The proof that this device holds the session's key (ADR-087). */
  dpop?: string;
}

export interface GatewayAuthConnectResult {
  ok: true;
  clientKind: GatewayAuthClientKind;
  authMode: GatewayAuthMode;
  authenticatedAt: number;
  capabilities: {
    httpBearerAuth: boolean;
    voiceInstructionFormatting: boolean;
    /** Opt-in gateway compressed voice dictation capability summary. */
    voiceStt?: GatewayVoiceSttCapability;
    /** Absent on gateways predating the lightweight liveness method. */
    gatewayPing?: boolean;
    performanceDiagnostics?: 1;
    conversationStreaming?: 1;
    /** `leanDeltas` in `native.session.subscribe`; older gateways refuse the parameter. */
    leanConversationDeltas?: 1;
    personSessions?: boolean;
    /** `auth.connect` takes `ticket` and `dpop`; absent on gateways without key-bound sessions. */
    wsTickets?: 1;
    /** Present when the gateway serves a GitHub organization, whose login it names. */
    githubSignIn?: { organization: string };
    /** Client shell selection; every RPC still checks current server authority. */
    workspaceAccess?: GatewayWorkspaceAccess;
    /** Absent only on gateways predating ADR-071. */
    resourceChanges?: GatewayResourceChangesCapability;
    batchedContent?: boolean;
    /** `expectedHash` and `runId` on file edits, and `hash` on `fs.read`. Experimental. */
    conditionalFileWrites?: boolean;
    /** Personal preferences kept per identity; absent on gateways predating them. */
    operatorPrefs?: 1;
    /** `takeovers` in `operator.prefs.set`; absent on gateways predating it. */
    prTakeovers?: 1;
    /** Sidebar pins and Quick Asks kept per identity; absent on gateways predating them. */
    operatorLists?: 1;
    /**
     * Terminal input `seq` is honoured: each batch number is typed into a pane once. `durable`:
     * the pane keeps that record across gateway restarts, so a client resends a batch to any
     * instance. Without it the record lives in this process, named by `instance`, and a batch
     * goes again only to the instance that received it.
     */
    terminalInputSequence?: { instance: string; durable?: boolean };
  };
  /** Optional only for compatibility with older gateways. */
  principal?: SelfPrincipalSummary;
}

/** Shared client compatibility policy. Every gateway request still checks authority. */
export function workspaceAccessFromAuth(result: GatewayAuthConnectResult): GatewayWorkspaceAccess {
  const explicit = result.capabilities.workspaceAccess;
  if (explicit !== undefined)
    return ['farm', 'member', 'native'].some((access) => access === explicit) ? explicit : 'none';
  if (!result.principal) return 'farm';
  if (result.principal.subjectKind === 'node') return 'none';
  return result.principal.roles.some(
    ({ role, scope }) => (role === 'admin' || role === 'operator') && scope.kind === 'global',
  )
    ? 'farm'
    : 'none';
}

export type PairingAuthority =
  | { kind: 'existing-principal'; principalId: string }
  | { kind: 'new-service-principal'; displayName: string; roles: RoleBinding[] }
  /** Issued by `node.enrollment.create` only, and redeemed by `node.enrollment.redeem` only. */
  | { kind: 'node-enrollment'; ownerPrincipalId: string; ownerGeneration: number };

export interface PairingCreateParams {
  gatewayUrl: string;
  profileName?: string;
  ttlSeconds?: number;
  authority: PairingAuthority;
}

/** Pairs one more device of the caller. The gateway takes the person from the connection. */
export type PairingCreateSelfParams = Omit<PairingCreateParams, 'authority'>;

export function isPairingCreateSelfParams(value: unknown): value is PairingCreateSelfParams {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => ['gatewayUrl', 'profileName', 'ttlSeconds'].includes(key)) &&
    typeof value.gatewayUrl === 'string' &&
    (value.profileName === undefined || typeof value.profileName === 'string') &&
    (value.ttlSeconds === undefined || typeof value.ttlSeconds === 'number')
  );
}

export interface PairingCreateResult {
  url: string;
  code: string;
  profileName: string;
  expiresAt: string;
}

export const GATEWAY_PAIRING_QR_TYPE = 'farmslot.gateway-pairing.v1' as const;

export interface GatewayPairingQrProfile {
  url: string;
  code: string;
  profileName?: string;
  expiresAt?: string;
}

export interface GatewayPairingQrPayload {
  type: typeof GATEWAY_PAIRING_QR_TYPE;
  profiles: GatewayPairingQrProfile[];
}

export interface GatewayPairingQrTarget {
  gatewayUrl: string;
  profileName?: string;
}

export function buildGatewayPairingQrPayload(
  pairing: PairingCreateResult,
  targets: GatewayPairingQrTarget[],
): GatewayPairingQrPayload {
  if (targets.length === 0) throw new Error('Pairing QR requires at least one profile');
  return {
    type: GATEWAY_PAIRING_QR_TYPE,
    profiles: targets.map((target) => ({
      url: target.gatewayUrl,
      code: pairing.code,
      profileName: target.profileName?.trim() || pairing.profileName,
      expiresAt: pairing.expiresAt,
    })),
  };
}

/** URL schemes of the Companion builds; production, preview and development install side by side. */
export const COMPANION_APP_SCHEMES = [
  'farmslot',
  'farmslot-preview',
  'farmslot-development',
] as const;
export type CompanionAppScheme = (typeof COMPANION_APP_SCHEMES)[number];

/**
 * A link that pairs Companion as if this QR were scanned, with the same single-use code and expiry.
 * The payload is percent-encoded down to [A-Za-z0-9._~-], so the link passes through a device shell
 * (`adb shell am start -d`) unchanged.
 */
export function buildGatewayPairingLink(
  payload: GatewayPairingQrPayload,
  scheme: CompanionAppScheme = 'farmslot',
): string {
  const encoded = encodeURIComponent(JSON.stringify(payload)).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${scheme}://pair?payload=${encoded}`;
}

/** Maximum profiles Companion accepts in a single gateway pairing QR invitation. */
export const MAX_PAIRING_PROFILES = 16;

export interface PairingCandidatesParams {
  port?: number;
}

export interface PairingCandidate {
  gatewayUrl: string;
  profileName: string;
  kind: 'lan' | 'tailnet' | 'public';
  /** True when routed through a reverse proxy (e.g. Tailscale Serve or FARMSLOT_PUBLIC_URL) so a loopback gateway remains reachable. */
  viaProxy?: boolean;
  /** True when connecting directly to the gateway's own TLS listener (requires non-loopback bind). */
  directTls?: boolean;
  /** False when a reverse proxy mounts only `/ws` to Farmslot and `/` serves another app. */
  servesUi?: boolean;
}

export interface PairingCandidatesResult {
  candidates: PairingCandidate[];
}

export interface PairingExchangeParams {
  code: string;
}

export interface PairingExchangeResult {
  profile: {
    name: string;
    url: string;
    authMode: Exclude<GatewayAuthMode, 'none'>;
    secret: string;
  };
  expiresAt: string;
}

/** Metadata never authenticates a caller; the gateway resolves the record live. */
export const PERSON_DEVICE_KINDS = ['command-center', 'companion', 'cli'] as const;
export type PersonDeviceKind = (typeof PERSON_DEVICE_KINDS)[number];

export interface PersonDeviceDescription {
  deviceName: string;
  deviceKind: PersonDeviceKind;
}

export interface PersonDeviceSession extends PersonDeviceDescription {
  id: string;
  principalId: string;
  principalGeneration: number;
  createdAt: string;
  lastRefreshedAt: string;
  refreshExpiresAt: string;
  revokedAt: string | null;
  /** Usable only with one device's key (ADR-087). Older gateways leave it out. */
  keyBound?: boolean;
}

/** The only person authentication value permitted in persistent client storage. */
export interface PersonSessionAuth {
  session: PersonDeviceSession;
  refreshToken: string;
}

/** Access tokens remain in memory. Never persist this complete grant. */
export interface PersonSessionGrant extends PersonSessionAuth {
  accessToken: string;
  accessExpiresAt: string;
}

/** Exactly one proof of who is signing in: a typed secret, or a finished GitHub sign-in. */
export type PersonSignInSecret =
  | { credential: string }
  | { code: string }
  | { password: string; principalId?: string }
  | { github: GitHubSignInProof };

export type PersonSessionExchangeParams = PersonDeviceDescription &
  PersonSignInSecret & {
    /** Binds the new session to the key that signed this proof. */
    dpop?: string;
  };

/**
 * Unauthenticated sign-in hint, in `details.signIn` of an `auth.connect` refusal. It names no
 * principal: `passwordRequiresUsername` is true only when more than one person has a password.
 */
export interface GatewaySignInMethods {
  passwordEnabled: boolean;
  passwordRequiresUsername: boolean;
  pairingEnabled: boolean;
  /** Present when people can sign in with GitHub: the organization's login. */
  githubOrganization?: string;
}

export function parseGatewaySignInMethods(details: unknown): GatewaySignInMethods | null {
  const value = isRecord(details) ? details.signIn : undefined;
  if (
    !isRecord(value) ||
    typeof value.passwordEnabled !== 'boolean' ||
    typeof value.passwordRequiresUsername !== 'boolean' ||
    typeof value.pairingEnabled !== 'boolean'
  )
    return null;
  return {
    passwordEnabled: value.passwordEnabled,
    passwordRequiresUsername: value.passwordRequiresUsername,
    pairingEnabled: value.pairingEnabled,
    ...(typeof value.githubOrganization === 'string' && value.githubOrganization
      ? { githubOrganization: value.githubOrganization }
      : {}),
  };
}

/** The one sign-in field's label in Command Center and Companion. */
export const SIGN_IN_FIELD_PLACEHOLDER = 'Password, pairing code, or token';

/** Pairing codes are 24 random bytes, base64url-encoded. Passwords may never take this shape. */
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/u;

export function isPairingCodeShape(value: string): boolean {
  return PAIRING_CODE_PATTERN.test(value.trim());
}

/**
 * Reads the one sign-in field as exactly one of: an `fs_` credential, a pairing code, or a
 * password. The store refuses passwords that start with `fs_` or look like a pairing code, so no
 * input has two readings and a typed username only names a password's owner.
 */
export function readSignInSecret(secret: string, principalId?: string): PersonSignInSecret {
  const value = secret.trim();
  const username = principalId?.trim();
  if (value.startsWith('fs_')) return { credential: value };
  if (isPairingCodeShape(value)) return { code: value };
  return { password: secret, ...(username ? { principalId: username } : {}) };
}

/** A password is never sent to a gateway URL that does not protect it in transit. */
export async function exchangeSignInSecret<T>(
  reading: PersonSignInSecret,
  exchange: (secret: PersonSignInSecret) => Promise<T>,
  gatewayUrl: string,
): Promise<T> {
  if ('password' in reading && !passwordProtectedUrl(gatewayUrl))
    throw Object.assign(new Error(passwordTransportMessage()), {
      code: PASSWORD_TRANSPORT_INSECURE,
    });
  return exchange(reading);
}
export type PersonSessionExchangeResult = PersonSessionGrant;
export interface PersonSessionRefreshParams {
  refreshToken: string;
}
export type PersonSessionRefreshResult = PersonSessionGrant;
export interface PersonSessionListParams {}
export interface PersonSessionListResult {
  sessions: PersonDeviceSession[];
}
export interface PersonSessionRevokeParams {
  sessionId: string;
}
export interface PersonSessionRevokeResult {
  session: PersonDeviceSession;
}

/** Shared validation for sign-in metadata at every writer and client boundary. */
export function parsePersonDeviceDescription(value: unknown): PersonDeviceDescription | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!('deviceName' in value) || typeof value.deviceName !== 'string' || !('deviceKind' in value))
    return null;
  const deviceName = value.deviceName.trim();
  const deviceKind = PERSON_DEVICE_KINDS.find((kind) => kind === value.deviceKind);
  return deviceName && deviceName.length <= 128 && deviceKind ? { deviceName, deviceKind } : null;
}

export function parsePersonSessionToken(
  value: string,
  kind: 'fsa' | 'fsr',
): { id: string; secret: string } | null {
  const match = /^(fsa|fsr)_([a-f0-9]{32})_([A-Za-z0-9_-]{43})$/u.exec(value);
  return match?.[1] === kind ? { id: match[2], secret: match[3] } : null;
}

export function parsePersonDeviceSession(value: unknown): PersonDeviceSession | null {
  if (!isRecord(value)) return null;
  const device = parsePersonDeviceDescription(value);
  if (
    !device ||
    typeof value.id !== 'string' ||
    !/^[a-f0-9]{32}$/u.test(value.id) ||
    typeof value.principalId !== 'string' ||
    !value.principalId.trim() ||
    typeof value.principalGeneration !== 'number' ||
    !Number.isSafeInteger(value.principalGeneration) ||
    value.principalGeneration < 0 ||
    !sessionTimestamp(value.createdAt) ||
    !sessionTimestamp(value.lastRefreshedAt) ||
    !sessionTimestamp(value.refreshExpiresAt) ||
    (value.revokedAt !== null && !sessionTimestamp(value.revokedAt))
  )
    return null;
  return {
    ...device,
    id: value.id,
    principalId: value.principalId,
    principalGeneration: value.principalGeneration,
    createdAt: value.createdAt,
    lastRefreshedAt: value.lastRefreshedAt,
    refreshExpiresAt: value.refreshExpiresAt,
    revokedAt: value.revokedAt,
    ...(typeof value.keyBound === 'boolean' ? { keyBound: value.keyBound } : {}),
  };
}

/** Storage adapters never accept an access token as a persisted session. */
export function parsePersonSessionAuth(value: unknown): PersonSessionAuth | null {
  if (!isRecord(value) || 'accessToken' in value || typeof value.refreshToken !== 'string')
    return null;
  const session = parsePersonDeviceSession(value.session);
  const token = parsePersonSessionToken(value.refreshToken, 'fsr');
  return session && token?.id === session.id ? { session, refreshToken: value.refreshToken } : null;
}

export function parsePersonSessionGrant(value: unknown): PersonSessionGrant | null {
  if (
    !isRecord(value) ||
    typeof value.accessToken !== 'string' ||
    !sessionTimestamp(value.accessExpiresAt)
  )
    return null;
  const saved = parsePersonSessionAuth({
    session: value.session,
    refreshToken: value.refreshToken,
  });
  if (
    !saved ||
    !parsePersonSessionToken(value.accessToken, 'fsa') ||
    saved.session.revokedAt !== null
  )
    return null;
  return { ...saved, accessToken: value.accessToken, accessExpiresAt: value.accessExpiresAt };
}

function sessionTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}
