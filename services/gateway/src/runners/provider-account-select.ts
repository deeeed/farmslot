/**
 * Select an eligible provider account for dispatch, applying optional guard skip
 * and exhaustion ledger (without writing ledger on guard below-threshold), and
 * decide which other providers a privacy tier lets an operator fall back to.
 */

import {
  type PrivacyTier,
  privacyTierAllows,
  type PrivacyTierCheck,
  type ProviderFallbackReceipt,
  type ProviderFallbackTarget,
} from '@farmslot/protocol';

import {
  AMBIENT_ACCOUNT_LABEL,
  loadProviderAccountsConfig,
  type ProviderAccountsConfig,
  providerFailoverCandidates,
  type ResolvedProviderAccount,
  resolveProviderAccountByLabel,
  resolveProviderAccountForSlot,
} from './provider-accounts.js';
import { consultQuotaGuard, type GuardSpawnFn } from './quota-guard.js';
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

  const preferred =
    options.preferredLabel?.trim() ||
    resolveProviderAccountForSlot({
      slotId: options.slotId,
      provider,
      home,
      config,
    }).label;

  const ordered = [
    preferred,
    ...providerFailoverCandidates({ provider, home, config }).filter((l) => l !== preferred),
  ].filter((l) => !exclude.has(l));

  const eligible = filterEligibleLabels(ordered, {
    home,
    now: options.now,
    ledger,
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
  }).filter((label) => !isAccountExhausted(label, { home: options.home, now: options.now }));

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

/** Runners whose login is one personal subscription, whatever model they run. */
const PERSONAL_SEAT_RUNNERS: ReadonlySet<string> = new Set([
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'grok',
]);

/** Who operates the `provider/` part of a Pi or OpenCode model id. */
export const MODEL_PROVIDER_TIERS: ReadonlyMap<string, PrivacyTier> = new Map([
  ['localsparks', 'local'],
  ['sparks', 'local'],
  ['omlx', 'local'],
  ['lmstudio', 'local'],
  ['ollama', 'local'],
  ['litellm', 'employer'],
]);

/** The provider a runner and model send work to. An unlisted provider has no tier. */
export function dispatchProvider(
  runner: string,
  model: string | null,
): { provider: string | null; tier: PrivacyTier | null } {
  if (PERSONAL_SEAT_RUNNERS.has(runner)) return { provider: runner, tier: 'personal' };
  const slash = model?.indexOf('/') ?? -1;
  if (!model || slash <= 0) return { provider: null, tier: null };
  const provider = model.slice(0, slash);
  return { provider, tier: MODEL_PROVIDER_TIERS.get(provider) ?? null };
}

/**
 * Tiers that bind a fallback. The provider the run asked for counts as one, so work
 * configured for the employer gateway stays off personal seats even with no tier set.
 * `projectReadable: false` offers nothing: an unread project may have declared a tier.
 */
export function resolvePrivacyTier(input: {
  run: PrivacyTier | undefined;
  project: PrivacyTier | undefined;
  projectReadable: boolean;
  requested: { runner: string; model: string | null };
}): PrivacyTierCheck {
  const requestedProvider = dispatchProvider(input.requested.runner, input.requested.model).tier;
  const known = Boolean(input.run ?? input.project ?? requestedProvider);
  return {
    run: input.run ?? null,
    project: input.project ?? null,
    requestedProvider,
    outcome: input.projectReadable && known ? 'resolved' : 'unknown',
  };
}

/** Every known tier must allow the target; its own tier comes from its runner and model. */
export function privacyAllowsTarget(
  check: PrivacyTierCheck,
  target: Pick<ProviderFallbackTarget, 'runner' | 'model'>,
): boolean {
  if (check.outcome !== 'resolved') return false;
  const { tier } = dispatchProvider(target.runner, target.model);
  return [check.run, check.project, check.requestedProvider].every(
    (source) => source === null || privacyTierAllows(source, tier ?? undefined),
  );
}

/** Split candidates by the privacy check; the provider that just failed is dropped. */
export function selectProviderFallbacks(input: {
  privacy: PrivacyTierCheck;
  requested: { runner: string; model: string | null };
  candidates: readonly ProviderFallbackTarget[];
}): { allowed: ProviderFallbackTarget[]; refused: ProviderFallbackReceipt['refused'] } {
  const failed = dispatchProvider(input.requested.runner, input.requested.model).provider;
  const others = input.candidates.filter((candidate) => candidate.provider !== failed);
  const allowed = others.filter((candidate) => privacyAllowsTarget(input.privacy, candidate));
  return {
    allowed,
    refused: others
      .filter((candidate) => !allowed.includes(candidate))
      .map(({ provider, tier }) => ({ provider, tier })),
  };
}

export { AMBIENT_ACCOUNT_LABEL };
