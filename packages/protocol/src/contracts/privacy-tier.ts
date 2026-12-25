import type { NativeProfileScope } from '../rpc/native-profile.js';

/**
 * Who may see a run's prompts and code. A tier names both where the work belongs
 * (project/run) and who operates a provider, so one matrix decides every fallback.
 */
export const PRIVACY_TIERS = ['personal', 'employer', 'local'] as const;
export type PrivacyTier = (typeof PRIVACY_TIERS)[number];

/** Provider tiers each work tier may fall back to. Anything absent is refused. */
const ALLOWED_FALLBACK_TIERS: Readonly<Record<PrivacyTier, readonly PrivacyTier[]>> = {
  personal: ['personal', 'local'],
  employer: ['employer', 'local'],
  local: ['local'],
};

export function isPrivacyTier(value: unknown): value is PrivacyTier {
  return PRIVACY_TIERS.some((tier) => tier === value);
}

/** Absent stays absent; any other value, null included, must be a known tier. */
export function parsePrivacyTier(value: unknown, label = 'privacyTier'): PrivacyTier | undefined {
  if (value === undefined) return undefined;
  if (!isPrivacyTier(value))
    throw new Error(`${label} must be one of: ${PRIVACY_TIERS.join(', ')}`);
  return value;
}

/** An unknown source or target is never allowed. */
export function privacyTierAllows(
  source: PrivacyTier | undefined,
  target: PrivacyTier | undefined,
): boolean {
  return Boolean(source && target && ALLOWED_FALLBACK_TIERS[source].includes(target));
}

/** Live remaining quota of a personal seat, when its provider reports one. */
export interface ProviderFallbackQuota {
  remainingPercent: number | null;
  /** When the tightest window refills. */
  resetsAt: string | null;
  checkedAt: string | null;
}

export interface ProviderFallbackTarget {
  /** Card action id; stable for one runner and model. */
  id: string;
  runner: string;
  model: string | null;
  /** Provider operating the model, e.g. `codex`, `litellm`, `localsparks`. */
  provider: string;
  tier: PrivacyTier;
  /** Seat the quota was read from; dispatch makes the final seat choice. */
  accountLabel?: string;
  /** Canonical account identity (`<runner>:<orgId|email>`) when known. */
  accountIdentity?: string;
  /** Optional profile scope for scope/privacy-tier enforcement. */
  profileScope?: NativeProfileScope;
  /** Optional failover priority (lower = ranked earlier). */
  failoverPriority?: number;
  quota?: ProviderFallbackQuota;
}

/** Where the effective tiers came from. Every known constraint must allow a target. */
export interface PrivacyTierCheck {
  run: PrivacyTier | null;
  project: PrivacyTier | null;
  requestedProvider: PrivacyTier | null;
  /** `unknown` means no tier was known, so nothing was offered. */
  outcome: 'resolved' | 'unknown';
}

export interface ProviderFallbackRequest {
  runner: string;
  model: string | null;
  provider: string | null;
  /** Failed seat label when known, so same-runner failover skips the failed seat. */
  accountLabel?: string | null;
  /** Canonical identities of the failed seat, so sibling aliases on the same seat are skipped. */
  accountIdentities?: readonly string[];
  /** Scope of the requested profile when known. */
  profileScope?: NativeProfileScope;
}

/** Carried by the decision card so clients can show targets without parsing text. */
export interface ProviderFallbackDecisionPayload {
  kind: 'provider_fallback';
  receiptId: string;
  requested: ProviderFallbackRequest;
  cause: ProviderFallbackCause;
  privacy: PrivacyTierCheck;
  targets: ProviderFallbackTarget[];
}

export type ProviderFallbackCause = 'usage_limit' | 'runner_unavailable';

/** Durable audit of one fallback offer. Kept on the run, so a dispatch replay cannot drop it. */
export interface ProviderFallbackReceipt {
  id: string;
  createdAt: string;
  step: string;
  cause: ProviderFallbackCause;
  detail: string;
  requested: ProviderFallbackRequest;
  privacy: PrivacyTierCheck;
  candidates: ProviderFallbackTarget[];
  /** Providers held back: by a tier, or because a self-hosted one had no verified private address. */
  refused: Array<{
    provider: string;
    tier: PrivacyTier | null;
    reason: 'privacy_tier' | 'unverified_address';
  }>;
  /** `auto_switched`: the run's `autoFailover` policy moved its worker to `answer.target`. */
  outcome: 'pending' | 'no_target' | 'approved' | 'retried' | 'declined' | 'auto_switched';
  decisionId?: string;
  /** The answer applied. `target` is set only when a fallback was approved or automatic. */
  answer?: {
    actionId: string;
    /** Absent when the answer came from policy or from no signed-in principal. */
    principalId?: string;
    at: string;
    target?: ProviderFallbackTarget;
  };
  /** Run generation the approval started. A later dispatch does not inherit the approval. */
  dispatchGeneration?: number;
}

/** `run.provider.fallback`: the receipt as it stands after an offer or an operator answer. */
export interface RunProviderFallbackPayload {
  runId: string;
  receipt: ProviderFallbackReceipt;
}
