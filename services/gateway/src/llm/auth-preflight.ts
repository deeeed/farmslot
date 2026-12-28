import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { normalizeRunner } from '@farmslot/protocol';

import { isGatewayTestProcess } from '../core/isolated-test-path.js';

import { getProviderEnvVars } from './auth-resolve.js';
import {
  extractRawAccessToken,
  getFarmslotStorePath,
  getOpenClawStorePath,
  listProfilesForProvider,
  loadAuthProfileStore,
} from './auth-store.js';
import { CODEX_LB_PROVIDER } from './codex-lb.js';
import { getLLMConfig, type LLMConfig } from './config.js';
import { LITELLM_PROVIDER, readLiteLlmApiKey } from './litellm.js';

const ENV_ONLY_PROVIDERS = new Set<string>([CODEX_LB_PROVIDER, LITELLM_PROVIDER]);

export interface ProviderAuthIssue {
  provider: string;
  requiredEnvVars: readonly string[];
  severity: 'error' | 'warn';
  detail: string;
  hint: string;
  contexts: string[];
}

export interface ProviderAuthPreflightResult {
  ok: boolean;
  defaultProvider: string;
  checkedProviders: string[];
  issues: ProviderAuthIssue[];
}

export interface ReviewProviderSpec {
  project?: string;
  enabled?: boolean;
  runner?: string | null;
  model?: string | null;
}

export interface GatewayProviderAuthCheckOptions {
  env?: NodeJS.ProcessEnv;
  llmConfig?: Pick<LLMConfig, 'defaultProvider'>;
  reviewConfigs?: readonly ReviewProviderSpec[];
  hasStoredAuth?: (provider: string) => Promise<boolean>;
}

export interface DispatchProviderAuthInput {
  runner: string;
  model?: string | null;
  review?: ReviewProviderSpec | null;
  isLocalSlot?: boolean;
  /** Override detection of whether a local Codex CLI routes through codex-lb. */
  codexUsesLb?: boolean;
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  llmConfig?: Pick<LLMConfig, 'defaultProvider'>;
  /** Test seam: enforce fail-fast checks even when running inside a test runner. */
  enforceInTests?: boolean;
}

export interface DispatchProviderAuthResult {
  ok: boolean;
  skippedInTest: boolean;
  blockingIssue: ProviderAuthIssue | null;
  warnings: ProviderAuthIssue[];
}

/**
 * A provider key in `env`. With `allowHostLiteLlm` (the caller passed no env of its own), LiteLLM's
 * key may also come from the host pool.env or pi's models.json (readLiteLlmApiKey).
 */
function hasProviderKey(
  env: NodeJS.ProcessEnv,
  provider: string,
  allowHostLiteLlm: boolean,
): boolean {
  if (requiredEnvVarsForProvider(provider).some((name) => hasEnvVarSet(env, name))) return true;
  return provider === LITELLM_PROVIDER && allowHostLiteLlm && readLiteLlmApiKey() !== null;
}

/** Check env var presence without ever reading, returning, or logging secret values. */
export function hasEnvVarSet(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name];
  return typeof raw === 'string' && raw.trim().length > 0;
}

export function requiredEnvVarsForProvider(provider: string): readonly string[] {
  return getProviderEnvVars()[provider] ?? [];
}

export function inferModelProvider(model?: string | null): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(`${LITELLM_PROVIDER}/`)) return LITELLM_PROVIDER;
  if (trimmed.startsWith(`${CODEX_LB_PROVIDER}/`)) return CODEX_LB_PROVIDER;
  return null;
}

export function missingProviderAuthHint(
  provider: string,
  requiredEnvVars: readonly string[],
): string {
  if (ENV_ONLY_PROVIDERS.has(provider) && requiredEnvVars.length > 0) {
    const names = requiredEnvVars.join(' or ');
    return `${names} missing in gateway environment; add to ~/dev/farmslot/.env or $FARMSLOT_HOME/.env and restart gateway`;
  }
  if (requiredEnvVars.length > 0) {
    const names = requiredEnvVars.join(' or ');
    return `${names} missing in gateway environment (and no auth profile found for ${provider}); add to ~/dev/farmslot/.env or $FARMSLOT_HOME/.env or configure llm.auth.add and restart gateway`;
  }
  if (provider === 'openai-codex') {
    return 'No valid openai-codex OAuth credential found; run llm.auth.login for openai-codex or `codex auth`.';
  }
  return `No credentials configured for provider ${provider}; add an auth profile or environment key and restart gateway.`;
}

function hasValidCodexCliOAuth(): boolean {
  const authPath = path.join(homedir(), '.codex', 'auth.json');
  try {
    if (!existsSync(authPath)) return false;
    const raw = JSON.parse(readFileSync(authPath, 'utf8'));
    const token = raw?.tokens?.access_token;
    if (typeof token !== 'string' || token.length < 50) return false;
    const parts = token.split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine whether the local Codex CLI routes through `codex-lb` rather than native OAuth.
 * Reads only the provider name from `~/.codex/config.toml` (never secrets).
 */
export function localCodexCliUsesLb(): boolean {
  const configPath = path.join(homedir(), '.codex', 'config.toml');
  try {
    if (existsSync(configPath)) {
      const raw = readFileSync(configPath, 'utf8');
      if (/^\s*model_provider\s*=\s*["']codex-lb["']/m.test(raw)) return true;
    }
  } catch {
    // Fall through to OAuth presence check.
  }
  return !hasValidCodexCliOAuth();
}

/**
 * Read-only credential presence check (never triggers network refresh or returns secret material).
 */
export async function hasStoredProviderAuth(provider: string): Promise<boolean> {
  if (ENV_ONLY_PROVIDERS.has(provider)) return false;

  const farmslotStore = await loadAuthProfileStore(getFarmslotStorePath());
  if (
    farmslotStore &&
    listProfilesForProvider(farmslotStore, provider).some(({ credential }) =>
      Boolean(extractRawAccessToken(credential)),
    )
  ) {
    return true;
  }

  const openclawStore = await loadAuthProfileStore(getOpenClawStorePath());
  if (
    openclawStore &&
    listProfilesForProvider(openclawStore, provider).some(({ credential }) =>
      Boolean(extractRawAccessToken(credential)),
    )
  ) {
    return true;
  }

  if (provider === 'openai-codex') {
    return hasValidCodexCliOAuth();
  }

  return false;
}

function buildMissingIssue(
  provider: string,
  severity: 'error' | 'warn',
  contexts: string[],
): ProviderAuthIssue {
  const requiredEnvVars = requiredEnvVarsForProvider(provider);
  const envLabel = requiredEnvVars.length > 0 ? requiredEnvVars.join('/') : provider;
  return {
    provider,
    requiredEnvVars,
    severity,
    detail:
      requiredEnvVars.length > 0
        ? `${envLabel} missing in gateway environment (${contexts.join('; ')})`
        : `no valid ${provider} credentials found (${contexts.join('; ')})`,
    hint: missingProviderAuthHint(provider, requiredEnvVars),
    contexts,
  };
}

/**
 * Check configured gateway LLM provider and any enabled review providers for auth presence.
 * Safe for Gateway Doctor: never reads or prints secret values and makes no network requests.
 */
export async function checkGatewayProviderAuth(
  options: GatewayProviderAuthCheckOptions = {},
): Promise<ProviderAuthPreflightResult> {
  const env = options.env ?? process.env;
  const defaultProvider = (options.llmConfig ?? getLLMConfig()).defaultProvider;
  const checkStored = options.hasStoredAuth ?? hasStoredProviderAuth;

  const requirements = new Map<string, { contexts: string[]; strict: boolean }>();
  const addRequirement = (provider: string, context: string, strict: boolean) => {
    const existing = requirements.get(provider);
    if (existing) {
      if (!existing.contexts.includes(context)) existing.contexts.push(context);
      existing.strict ||= strict;
      return;
    }
    requirements.set(provider, { contexts: [context], strict });
  };

  addRequirement(
    defaultProvider,
    `gateway default LLM (${defaultProvider})`,
    ENV_ONLY_PROVIDERS.has(defaultProvider),
  );

  for (const review of options.reviewConfigs ?? []) {
    if (review.enabled !== true) continue;
    const reviewRunner = normalizeRunner(review.runner?.trim() || 'codex');
    const reviewModel = review.model?.trim();
    const label = review.project ? `${review.project} review` : 'review';
    const modelProvider = inferModelProvider(reviewModel);
    if (modelProvider === CODEX_LB_PROVIDER) {
      addRequirement(CODEX_LB_PROVIDER, `${label} (${reviewRunner}/${reviewModel})`, true);
    } else if (modelProvider === LITELLM_PROVIDER) {
      addRequirement(
        LITELLM_PROVIDER,
        `${label} (${reviewRunner}/${reviewModel})`,
        defaultProvider === LITELLM_PROVIDER,
      );
    } else if (reviewRunner === 'codex' && defaultProvider === CODEX_LB_PROVIDER) {
      addRequirement(CODEX_LB_PROVIDER, `${label} (codex via codex-lb)`, true);
    }
  }

  const issues: ProviderAuthIssue[] = [];
  for (const [provider, { contexts, strict }] of requirements) {
    if (hasProviderKey(env, provider, options.env === undefined)) continue;

    if (!ENV_ONLY_PROVIDERS.has(provider) && (await checkStored(provider))) {
      continue;
    }

    issues.push(buildMissingIssue(provider, strict ? 'error' : 'warn', contexts));
  }

  return {
    ok: !issues.some((issue) => issue.severity === 'error'),
    defaultProvider,
    checkedProviders: [...requirements.keys()],
    issues,
  };
}

/**
 * Lightweight synchronous dispatch-time provider auth preflight.
 *
 * - Skips cleanly in test processes unless `enforceInTests` is explicitly set so hermetic unit
 *   tests without live API keys never regress.
 * - Fails fast ONLY when a live dispatch explicitly requires a configured gateway-side
 *   env-only provider (`codex-lb` / `litellm`) whose API key is missing in `process.env`.
 * - Never blocks remote slots (whose runners authenticate via their own remote host environment
 *   / `CODEX_HOME`) or local Codex workers authenticated via native OAuth; emits a non-blocking
 *   warning instead when the gateway's own `defaultProvider` lacks credentials.
 */
export function evaluateDispatchProviderAuth(
  input: DispatchProviderAuthInput,
): DispatchProviderAuthResult {
  const env = input.env ?? process.env;
  const argv = input.argv ?? process.argv;
  if (!input.enforceInTests && isGatewayTestProcess(env, argv)) {
    return { ok: true, skippedInTest: true, blockingIssue: null, warnings: [] };
  }

  const defaultProvider = (input.llmConfig ?? getLLMConfig()).defaultProvider;
  const normalizedRunner = normalizeRunner(input.runner);
  const workerModelProvider = inferModelProvider(input.model);
  const localSlot = input.isLocalSlot !== false;

  const reviewEnabled = input.review?.enabled === true;
  const normalizedReviewRunner = reviewEnabled
    ? normalizeRunner(input.review?.runner?.trim() || 'codex')
    : null;
  const reviewModelProvider = reviewEnabled ? inferModelProvider(input.review?.model) : null;

  let blockingIssue: ProviderAuthIssue | null = null;
  const warnings: ProviderAuthIssue[] = [];

  // 1. codex-lb check
  const codexLbContexts: string[] = [];
  const checkLocalCodexUsesLb = () => input.codexUsesLb ?? localCodexCliUsesLb();
  if (localSlot && workerModelProvider === CODEX_LB_PROVIDER) {
    codexLbContexts.push(`worker (${normalizedRunner}/${input.model})`);
  } else if (
    localSlot &&
    defaultProvider === CODEX_LB_PROVIDER &&
    normalizedRunner === 'codex' &&
    checkLocalCodexUsesLb()
  ) {
    codexLbContexts.push('codex worker with codex-lb configured');
  }
  if (localSlot && reviewEnabled && reviewModelProvider === CODEX_LB_PROVIDER) {
    codexLbContexts.push(`review (${normalizedReviewRunner}/${input.review?.model})`);
  } else if (
    localSlot &&
    reviewEnabled &&
    defaultProvider === CODEX_LB_PROVIDER &&
    normalizedReviewRunner === 'codex' &&
    checkLocalCodexUsesLb()
  ) {
    codexLbContexts.push('codex reviewer with codex-lb configured');
  }

  if (!hasEnvVarSet(env, 'CODEX_LB_API_KEY')) {
    if (codexLbContexts.length > 0) {
      blockingIssue = buildMissingIssue(CODEX_LB_PROVIDER, 'error', codexLbContexts);
    } else if (defaultProvider === CODEX_LB_PROVIDER) {
      warnings.push(
        buildMissingIssue(CODEX_LB_PROVIDER, 'warn', ['gateway default LLM (codex-lb)']),
      );
    }
  }

  // 2. litellm check
  const litellmContexts: string[] = [];
  if (localSlot && workerModelProvider === LITELLM_PROVIDER) {
    litellmContexts.push(`worker (${normalizedRunner}/${input.model})`);
  }
  if (localSlot && reviewEnabled && reviewModelProvider === LITELLM_PROVIDER) {
    litellmContexts.push(`review (${normalizedReviewRunner}/${input.review?.model})`);
  }

  if (!hasProviderKey(env, LITELLM_PROVIDER, input.env === undefined)) {
    if (defaultProvider === LITELLM_PROVIDER && litellmContexts.length > 0) {
      const issue = buildMissingIssue(LITELLM_PROVIDER, 'error', litellmContexts);
      if (!blockingIssue) blockingIssue = issue;
      else warnings.push(issue);
    } else if (defaultProvider === LITELLM_PROVIDER) {
      warnings.push(buildMissingIssue(LITELLM_PROVIDER, 'warn', ['gateway default LLM (litellm)']));
    } else if (litellmContexts.length > 0) {
      warnings.push(buildMissingIssue(LITELLM_PROVIDER, 'warn', litellmContexts));
    }
  }

  return {
    ok: blockingIssue === null,
    skippedInTest: false,
    blockingIssue,
    warnings,
  };
}

export function assertDispatchProviderAuth(
  input: DispatchProviderAuthInput,
  onWarn?: (warning: ProviderAuthIssue) => void,
): DispatchProviderAuthResult {
  const result = evaluateDispatchProviderAuth(input);
  for (const warning of result.warnings) {
    onWarn?.(warning);
  }
  if (result.blockingIssue) {
    throw new Error(
      `Provider auth preflight failed before dispatch: ${result.blockingIssue.hint} (${result.blockingIssue.contexts.join('; ')})`,
    );
  }
  return result;
}
