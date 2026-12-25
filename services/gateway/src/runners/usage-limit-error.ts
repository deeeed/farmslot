/**
 * Typed provider usage-limit error — not an autoAction keystroke.
 * Parallel to SLOT_CLAIM_REFUSED: orchestrator/DISPATCH can branch without string matching.
 */

export const PROVIDER_USAGE_LIMIT_CODE = 'PROVIDER_USAGE_LIMIT';

export interface ProviderUsageLimitError extends Error {
  code: typeof PROVIDER_USAGE_LIMIT_CODE;
  accountLabel: string;
  provider: string;
  triedLabels?: string[];
  earliestExpiry?: string | null;
  /** True when all candidates were already exhausted during selection (no new launch limit hit). */
  selectionExhausted?: boolean;
}

export function createProviderUsageLimitError(options: {
  accountLabel: string;
  provider?: string;
  summary?: string;
  triedLabels?: string[];
  earliestExpiry?: string | null;
}): ProviderUsageLimitError {
  const provider = options.provider ?? 'codex';
  const tried = options.triedLabels?.length
    ? ` Tried accounts: ${options.triedLabels.join(', ')}.`
    : '';
  const expiry = options.earliestExpiry
    ? ` Earliest cooling expiry: ${options.earliestExpiry}.`
    : '';
  const base =
    options.summary?.trim() ||
    `Provider usage limit for account '${options.accountLabel}' (${provider}).`;
  const err = new Error(`${base}${tried}${expiry}`) as ProviderUsageLimitError;
  err.name = 'ProviderUsageLimitError';
  err.code = PROVIDER_USAGE_LIMIT_CODE;
  err.accountLabel = options.accountLabel;
  err.provider = provider;
  err.triedLabels = options.triedLabels;
  err.earliestExpiry = options.earliestExpiry ?? null;
  return err;
}

export function isProviderUsageLimitError(err: unknown): err is ProviderUsageLimitError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === PROVIDER_USAGE_LIMIT_CODE
  );
}

export function createNoEligibleProviderAccountError(options: {
  triedLabels: string[];
  earliestExpiry?: string | null;
  provider?: string;
}): ProviderUsageLimitError {
  const provider = options.provider ?? 'codex';
  const list = options.triedLabels.length ? options.triedLabels.join(', ') : '(none)';
  const expiry = options.earliestExpiry
    ? ` Earliest cooling expiry: ${options.earliestExpiry}.`
    : '';
  const err = createProviderUsageLimitError({
    accountLabel: options.triedLabels[0] ?? 'none',
    provider,
    summary: `No eligible ${provider} provider account remains. Accounts considered: ${list}.${expiry}`,
    triedLabels: options.triedLabels,
    earliestExpiry: options.earliestExpiry,
  });
  err.selectionExhausted = true;
  return err;
}

/** Translate a structured `no-eligible` host CLI payload into a typed ProviderUsageLimitError. */
export function noEligibleErrorFromHostCli(
  parsed: Record<string, unknown>,
  argvTail: readonly string[],
): ProviderUsageLimitError | null {
  if (parsed.error !== 'no-eligible') return null;
  const providerIdx = argvTail.indexOf('--provider');
  const provider =
    providerIdx >= 0 && typeof argvTail[providerIdx + 1] === 'string'
      ? argvTail[providerIdx + 1]
      : undefined;
  return createNoEligibleProviderAccountError({
    triedLabels: Array.isArray(parsed.triedLabels) ? parsed.triedLabels.map(String) : [],
    earliestExpiry: typeof parsed.earliestExpiry === 'string' ? parsed.earliestExpiry : null,
    provider,
  });
}
