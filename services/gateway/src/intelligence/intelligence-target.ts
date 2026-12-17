// intelligence-target.ts: the provider and model ticket grading and task summaries call.
import { resolveAuth } from '../llm/auth-resolve.js';
import { getLLMConfig, hasExplicitGatewayLlmConfig, type LLMConfig } from '../llm/config.js';
import { callLLM, type LLMCallOptions, type LLMCallResult } from '../llm/index.js';
import { LITELLM_PROVIDER, readLiteLlmRoute } from '../llm/litellm.js';

export interface IntelligenceTarget {
  provider: string;
  model: string;
  /** Set on the LiteLLM fallback: it has no CLI to fall back to. */
  allowCliFallback?: false;
}

/**
 * The gateway's own provider and intelligence model, unless a standalone install has no usable
 * gateway provider: no operator choice (`llm-config.json`, `COPILOT_PROVIDER`), no credential for
 * the default provider, and pi configures a LiteLLM default model. Then grading and summaries use
 * that LiteLLM model. Nothing else changes provider.
 */
export async function resolveIntelligenceTarget(cfg: LLMConfig): Promise<IntelligenceTarget> {
  const own = { provider: cfg.defaultProvider, model: cfg.intelligenceModel };
  if (hasExplicitGatewayLlmConfig() || (await resolveAuth(cfg.defaultProvider)) !== null)
    return own;
  const model = readLiteLlmRoute()?.defaultModel;
  return model ? { provider: LITELLM_PROVIDER, model, allowCliFallback: false } : own;
}

/**
 * Calls the intelligence target. The target is resolved inside the returned promise, so a
 * caller's deadline around this call also bounds the credential lookup.
 */
export async function callIntelligenceLLM(options: LLMCallOptions): Promise<LLMCallResult> {
  return callLLM({ ...options, ...(await resolveIntelligenceTarget(getLLMConfig())) });
}
