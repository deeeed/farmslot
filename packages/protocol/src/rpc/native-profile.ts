import { type PrivacyTier, privacyTierAllows } from '../contracts/privacy-tier.js';
import type { NativeSeatQuota } from '../contracts/provider-usage-windows.js';

import type { NativeSessionInfo } from './native-session.js';

export const NATIVE_PROFILE_SCOPES = ['personal', 'work', 'org'] as const;
export type NativeProfileScope = (typeof NATIVE_PROFILE_SCOPES)[number];

export function isNativeProfileScope(value: unknown): value is NativeProfileScope {
  return NATIVE_PROFILE_SCOPES.some((scope) => scope === value);
}

/** Map a profile scope to the privacy tier it belongs to; absent defaults to personal. */
export function nativeProfileScopeToPrivacyTier(
  scope: NativeProfileScope | undefined,
): PrivacyTier {
  return scope === 'work' || scope === 'org' ? 'employer' : 'personal';
}

/** Why a workspace's privacy tier refuses this account; no profile is the node's own account. */
export function nativeProfilePrivacyBlocker(
  privacyTier: PrivacyTier | undefined,
  profile: Pick<NativeProfileInfo, 'scope'> | undefined,
): string | undefined {
  if (
    privacyTier === undefined ||
    privacyTierAllows(privacyTier, nativeProfileScopeToPrivacyTier(profile?.scope))
  )
    return undefined;
  return `Profile scope "${profile?.scope ?? 'personal'}" is not permitted for privacy tier "${privacyTier}"`;
}

export type NativeAccountAuthHealth = 'ok' | 'expiring_soon' | 'expired' | 'signed_out';

export const AUTH_EXPIRING_SOON_MS = 24 * 60 * 60_000;

export function deriveAuthHealth(
  input: {
    login: NativeAccountObservation['login'];
    loginExpiresAt?: string | null;
  },
  nowMs = Date.now(),
): NativeAccountAuthHealth | undefined {
  if (input.login === 'signed-out') return 'signed_out';
  if (input.login !== 'authenticated') return undefined;
  const expiresMs = input.loginExpiresAt ? Date.parse(input.loginExpiresAt) : Number.NaN;
  if (!Number.isFinite(expiresMs)) return 'ok';
  if (expiresMs <= nowMs) return 'expired';
  if (expiresMs - nowMs < AUTH_EXPIRING_SOON_MS) return 'expiring_soon';
  return 'ok';
}

export interface NativeAccountObservation {
  runner: string;
  installed: boolean;
  executable?: string;
  version?: string;
  /** Runner-reported state may use cached credentials; it does not prove online token validity. */
  login: 'authenticated' | 'signed-out' | 'unavailable';
  /** ISO timestamp when the current native login expires, when reported by the runner. */
  loginExpiresAt?: string | null;
  /** Derived authentication health (`ok`, `expiring_soon` <24h, `expired`, `signed_out`). */
  authHealth?: NativeAccountAuthHealth;
  /** Native login channel; not a claim about subscription eligibility or billed cost. */
  mode: 'subscription' | 'api' | 'other' | 'unknown';
  identity?: {
    subjectId?: string;
    email?: string;
    organizationId?: string;
    /** Provider workspace whose members are metered one by one, unlike `organizationId`. */
    accountId?: string;
  };
  identityQuality: 'stable-subject' | 'display-only' | 'unavailable';
  /** Live per-seat quota from the runner's native channel, when it exposes one. */
  quota?: NativeSeatQuota;
  /**
   * Why a requested quota read returned no windows: the runner has no quota command
   * (`unsupported`, definitive) or the read failed this time (`read-failed`, keep the last sample).
   */
  quotaError?: 'unsupported' | 'read-failed';
  observedAt: string;
  reason?:
    | 'not-installed'
    | 'executable-unavailable'
    | 'version-unavailable'
    | 'status-unavailable'
    | 'malformed-status'
    | 'native-auth-unavailable'
    | 'cleanup-unconfirmed';
}

/** Several profiles belong to the trusted operator of one execution node. */
export interface NativeProfileInfo {
  id: string;
  runner: string;
  directory: string;
  /** Binds the registered directory, not its current subscription login. Fresh on re-registration. */
  accountContextId: string;
  state: 'active' | 'retiring';
  /** Optional usage scope for privacy-tier enforcement during failover. */
  scope?: NativeProfileScope;
  /** Optional failover order (lower number = higher priority; omitted sorts last). */
  failoverPriority?: number;
  /** Codex only: the directory keeps a private login over the standard home's shared history. */
  authOverlay?: true;
}

/** A node-local configuration selection. Native login rotation does not change this reference. */
export interface NativeProfileReference {
  executionNodeId: string;
  runner: string;
  profileId: string;
  accountContextId: string;
}

const NATIVE_PROFILE_REFERENCE_FIELDS = [
  'executionNodeId',
  'runner',
  'profileId',
  'accountContextId',
] as const;

export function isNativeProfileReference(value: unknown): value is NativeProfileReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const profile = value as Record<string, unknown>;
  return (
    !Object.keys(profile).some(
      (key) => !NATIVE_PROFILE_REFERENCE_FIELDS.some((field) => field === key),
    ) &&
    NATIVE_PROFILE_REFERENCE_FIELDS.every(
      (field) => typeof profile[field] === 'string' && profile[field].trim(),
    ) &&
    /^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(profile.profileId)) &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(String(profile.accountContextId))
  );
}

export function parseNativeProfileReference(value: unknown): NativeProfileReference {
  if (!isNativeProfileReference(value)) throw new Error('Invalid native profile reference');
  return {
    executionNodeId: value.executionNodeId,
    runner: value.runner,
    profileId: value.profileId,
    accountContextId: value.accountContextId,
  };
}

export function nativeProfileSessionParams(profile: NativeProfileReference | undefined) {
  return profile
    ? { profileId: profile.profileId, accountContextId: profile.accountContextId }
    : {};
}

export function sameNativeProfileReference(
  left: NativeProfileReference | undefined,
  right: NativeProfileReference | undefined,
): boolean {
  return (
    left?.executionNodeId === right?.executionNodeId &&
    left?.runner === right?.runner &&
    left?.profileId === right?.profileId &&
    left?.accountContextId === right?.accountContextId
  );
}
export interface NativeProfileTargetParams {
  executionNodeId?: string;
  profileId: string;
}
export interface NativeProfileAddParams extends NativeProfileTargetParams {
  runner: string;
  /** Existing native profile directory; omitted creates a node-local directory. */
  directory?: string;
  scope?: NativeProfileScope;
  failoverPriority?: number;
  /** Codex only: records the private login overlay every Codex profile directory uses. */
  authOverlay?: true;
}
export interface NativeSessionSwitchProfileParams {
  sessionId: string;
  executionNodeId?: string;
  /** Target profile id, or null/undefined to switch back to the node default account. */
  profileId?: string | null;
  /** Required when profileId is set; guards against stale profile registration. */
  accountContextId?: string;
  /** Optional privacy tier enforced against the target profile's scope. */
  privacyTier?: PrivacyTier;
}
export interface NativeSessionSwitchProfileResult {
  session: NativeSessionInfo;
}
export interface NativeProfileRemoveParams extends NativeProfileTargetParams {
  accountContextId: string;
}
export interface NativeProfileListResult {
  profiles: NativeProfileInfo[];
}
export interface NativeProfileStatusResult {
  profile: NativeProfileInfo;
  account: NativeAccountObservation;
  /** Normal native login command for the execution node. Never contains a token. */
  loginCommand: string;
}
