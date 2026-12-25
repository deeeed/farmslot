/**
 * Select an eligible provider account for dispatch, applying optional guard skip
 * and exhaustion ledger (without writing ledger on guard below-threshold), and
 * decide which other providers a privacy tier lets an operator fall back to.
 */

import {
  isNativeProfileScope,
  type NativeProfileScope,
  nativeProfileScopeToPrivacyTier,
  type PrivacyTier,
  privacyTierAllows,
  type PrivacyTierCheck,
  type ProviderFallbackReceipt,
  type ProviderFallbackRequest,
  type ProviderFallbackTarget,
  RUNNER_MODEL_PROVIDERS,
} from '@farmslot/protocol';

import {
  AMBIENT_ACCOUNT_LABEL,
  loadActiveProviderProfiles,
  loadProviderAccountsConfig,
  type ProviderAccountsConfig,
  providerFailoverCandidates,
  type ResolvedProviderAccount,
  resolveProviderAccountByLabel,
  resolveProviderAccountForSlot,
  resolveSlotBindingForProvider,
} from './provider-accounts.js';
import { consultQuotaGuard, type GuardSpawnFn } from './quota-guard.js';
import { getRunnerDefinition, isKnownRunner } from './registry.js';
import {
  type Clock,
  earliestExhaustionExpiry,
  filterEligibleLabels,
  isAccountExhausted,
  loadExhaustionLedger,
} from './usage-exhaustion-ledger.js';
import { createNoEligibleProviderAccountError } from './usage-limit-error.js';

export async function selectEligibleProviderAccount(options: {
  slotId: string;
  provider?: string;
  /** Prefer this label first (slot binding or forced). */
  preferredLabel?: string | null;
  /** Labels already tried this run — excluded. */
  exclude?: string[];
  /** Optional privacy tier enforced against candidate profile scopes. */
  privacyTier?: PrivacyTier;
  /** Canonical identities per label so exhaustion fencing applies across labels/nodes. */
  identitiesByLabel?: ReadonlyMap<string, readonly string[]>;
  home?: string;
  config?: ProviderAccountsConfig | null;
  now?: Clock;
  spawn?: GuardSpawnFn;
}): Promise<ResolvedProviderAccount> {
  const provider = options.provider ?? 'codex';
  const home = options.home;
  const config = options.config === undefined ? loadProviderAccountsConfig(home) : options.config;
  const exclude = new Set(options.exclude ?? []);
  const ledger = loadExhaustionLedger(home);

  const allowedCandidates = providerFailoverCandidates({
    provider,
    home,
    config,
    privacyTier: options.privacyTier,
  });
  const preferred =
    options.preferredLabel?.trim() ||
    resolveProviderAccountForSlot({
      slotId: options.slotId,
      provider,
      home,
      config,
    }).label;
  const preferredProfile = config?.nativeProfiles?.[preferred];
  const preferredScope =
    !config?.accounts[preferred] &&
    preferredProfile?.runner === provider &&
    preferredProfile.state === 'active' &&
    isNativeProfileScope(preferredProfile.scope)
      ? preferredProfile.scope
      : undefined;
  const preferredAllowed =
    options.privacyTier === undefined ||
    privacyTierAllows(options.privacyTier, nativeProfileScopeToPrivacyTier(preferredScope));

  const hasExplicitBinding = Boolean(
    options.preferredLabel?.trim() ||
    (config &&
      (resolveSlotBindingForProvider(config, options.slotId, provider) ||
        loadActiveProviderProfiles(home)[provider]?.trim())),
  );
  const unfilteredCandidates =
    options.privacyTier === undefined
      ? allowedCandidates
      : providerFailoverCandidates({ provider, home, config });
  const includePreferred =
    preferredAllowed &&
    (hasExplicitBinding ||
      unfilteredCandidates.length === 0 ||
      unfilteredCandidates.includes(preferred));

  const ordered = [
    ...(includePreferred ? [preferred] : []),
    ...allowedCandidates.filter((l) => l !== preferred),
  ].filter((l) => !exclude.has(l));

  const eligible = filterEligibleLabels(ordered, {
    home,
    now: options.now,
    ledger,
    provider,
    identitiesByLabel: options.identitiesByLabel,
  });

  if (!eligible.length) {
    throw createNoEligibleProviderAccountError({
      triedLabels: ordered.length ? ordered : [preferred],
      earliestExpiry: earliestExhaustionExpiry(ordered, { home, ledger }),
      provider,
    });
  }

  for (const label of eligible) {
    // Guard is advisory: below-threshold skips without ledger write.
    const guard = await consultQuotaGuard({
      provider,
      accountLabel: label,
      config,
      home,
      spawn: options.spawn,
    });
    if (guard.verdict === 'below-threshold') {
      console.log(
        `[dispatch] quota guard skipped account '${label}' for slot ${options.slotId} (below-threshold)`,
      );
      continue;
    }
    return resolveProviderAccountByLabel({
      label,
      slotId: options.slotId,
      provider,
      home,
      config,
    });
  }

  // All eligible were guard-skipped — fall back to first eligible (reactive path remains correctness).
  // Spec: guard must not fail dispatch; if every candidate is below-threshold, still try first eligible.
  return resolveProviderAccountByLabel({
    label: eligible[0]!,
    slotId: options.slotId,
    provider,
    home,
    config,
  });
}

export function nextFailoverLabel(options: {
  slotId: string;
  provider?: string;
  failedLabel: string;
  triedLabels: string[];
  privacyTier?: PrivacyTier;
  identitiesByLabel?: ReadonlyMap<string, readonly string[]>;
  home?: string;
  config?: ProviderAccountsConfig | null;
  now?: Clock;
}): ResolvedProviderAccount | null {
  const provider = options.provider ?? 'codex';
  const config =
    options.config === undefined ? loadProviderAccountsConfig(options.home) : options.config;
  const exclude = new Set(options.triedLabels);
  exclude.add(options.failedLabel);

  const candidates = providerFailoverCandidates({
    provider,
    home: options.home,
    config,
    exclude,
    privacyTier: options.privacyTier,
  }).filter(
    (label) =>
      !isAccountExhausted(label, {
        home: options.home,
        now: options.now,
        provider,
        accountIdentities: options.identitiesByLabel?.get(label),
      }),
  );

  if (!candidates.length) return null;

  try {
    return resolveProviderAccountByLabel({
      label: candidates[0]!,
      slotId: options.slotId,
      provider,
      home: options.home,
      config,
    });
  } catch (err) {
    // Recoverable: caller treats null as "no failover candidate left".
    console.warn(
      `[provider-account-select] nextFailoverLabel resolve failed for slot ${options.slotId}: ${(err as Error).message}`,
    );
    return null;
  }
}

/** The provider a runner and model send work to. An unlisted provider has no tier. */
export function dispatchProvider(
  runner: string,
  model: string | null,
  profileScope?: NativeProfileScope,
): { provider: string | null; tier: PrivacyTier | null } {
  const seat = isKnownRunner(runner) ? getRunnerDefinition(runner).personalSeat : undefined;
  if (seat) {
    return {
      provider: seat.vendor,
      tier: nativeProfileScopeToPrivacyTier(profileScope),
    };
  }
  const slash = model?.indexOf('/') ?? -1;
  if (!model || slash <= 0) return { provider: null, tier: null };
  const provider = model.slice(0, slash);
  return { provider, tier: RUNNER_MODEL_PROVIDERS.get(provider)?.tier ?? null };
}

/**
 * Tiers that bind a fallback. The provider the run asked for counts as one, so work
 * configured for the employer gateway stays off personal seats even with no tier set.
 */
export function resolvePrivacyTier(input: {
  run: PrivacyTier | undefined;
  project: PrivacyTier | undefined;
  requested: { runner: string; model: string | null; profileScope?: NativeProfileScope };
}): PrivacyTierCheck {
  const requestedProvider = dispatchProvider(
    input.requested.runner,
    input.requested.model,
    input.requested.profileScope,
  ).tier;
  const known = Boolean(input.run ?? input.project ?? requestedProvider);
  return {
    run: input.run ?? null,
    project: input.project ?? null,
    requestedProvider,
    outcome: known ? 'resolved' : 'unknown',
  };
}

/**
 * Why a target is held back, or null when every known tier allows it. `privateProviders` are the
 * ones whose address was read from the node and is private; a `local` name alone proves nothing.
 */
export function fallbackRefusal(
  check: PrivacyTierCheck,
  target: Pick<ProviderFallbackTarget, 'runner' | 'model' | 'profileScope'>,
  privateProviders: ReadonlySet<string>,
): ProviderFallbackReceipt['refused'][number]['reason'] | null {
  const { provider, tier } = dispatchProvider(target.runner, target.model, target.profileScope);
  const allowed =
    check.outcome === 'resolved' &&
    [check.run, check.project, check.requestedProvider].every(
      (source) => source === null || privacyTierAllows(source, tier ?? undefined),
    );
  if (!allowed) return 'privacy_tier';
  return tier === 'local' && !(provider && privateProviders.has(provider))
    ? 'unverified_address'
    : null;
}

/**
 * Split candidates into what the operator may pick and what a tier removed.
 * Healthy same-runner backup profiles (distinct seat & canonical identity from the failed seat)
 * are ranked strictly before cross-provider fallbacks.
 */
export function selectProviderFallbacks(input: {
  privacy: PrivacyTierCheck;
  requested: Pick<
    ProviderFallbackRequest,
    'runner' | 'model' | 'accountLabel' | 'accountIdentities' | 'profileScope'
  >;
  candidates: readonly ProviderFallbackTarget[];
  privateProviders: ReadonlySet<string>;
}): { allowed: ProviderFallbackTarget[]; refused: ProviderFallbackReceipt['refused'] } {
  const failed = dispatchProvider(
    input.requested.runner,
    input.requested.model,
    input.requested.profileScope,
  ).provider;
  const failedLabel = input.requested.accountLabel?.trim() || null;
  const failedIdentities = new Set(
    (input.requested.accountIdentities ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
  );
  const sameRunnerAllowed: ProviderFallbackTarget[] = [];
  const crossProviderAllowed: ProviderFallbackTarget[] = [];
  const refused = new Map<string, ProviderFallbackReceipt['refused'][number]>();
  for (const candidate of input.candidates) {
    const { provider, tier } = candidate;
    const isSameRunner = provider === failed;
    if (isSameRunner) {
      const candidateLabel = candidate.accountLabel?.trim() || null;
      const candidateIdentity = candidate.accountIdentity?.trim().toLowerCase() || null;
      // Same-runner fallback is valid only for a distinct seat with a distinct canonical identity.
      if (!candidateLabel || candidateLabel === failedLabel) continue;
      if (candidateIdentity && failedIdentities.has(candidateIdentity)) continue;
    }
    const reason = fallbackRefusal(input.privacy, candidate, input.privateProviders);
    if (reason) refused.set(provider, { provider, tier, reason });
    else if (isSameRunner) sameRunnerAllowed.push(candidate);
    else crossProviderAllowed.push(candidate);
  }
  sameRunnerAllowed.sort(
    (a, b) =>
      (a.failoverPriority ?? Number.MAX_SAFE_INTEGER) -
        (b.failoverPriority ?? Number.MAX_SAFE_INTEGER) ||
      (b.quota?.remainingPercent ?? -1) - (a.quota?.remainingPercent ?? -1),
  );
  return {
    allowed: [...sameRunnerAllowed, ...crossProviderAllowed],
    refused: [...refused.values()],
  };
}

export { AMBIENT_ACCOUNT_LABEL };
