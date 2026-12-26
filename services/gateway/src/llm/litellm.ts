// llm/litellm.ts: the gateway's LiteLLM route, read from the configuration a standalone install
// already gives its pi workers, so helper calls (ticket grading, summaries) need no personal login.
// Endpoint and key: the gateway env and host pool.env, else pi's `models.json`; models and the
// default one: pi's catalog and `settings.json`.
import {
  createProvider,
  envApiKeyAuth,
  type Model,
  type MutableModels,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';

import { readStaticPiLiteLlmConfig, resolveLiteLlmEndpoint } from '@farmslot/slot-config';

import { isGatewayTestProcess } from '../core/isolated-test-path.js';
import { readGatewayPools, supportEnv } from '../host-services/pool-env.js';

export const LITELLM_PROVIDER = 'litellm';

export interface LiteLlmRoute {
  baseUrl: string;
  apiKey: string;
  apiKeySource: string;
  /** pi's default model, only when pi's `settings.json` picks a LiteLLM model in its catalog. */
  defaultModel: string | undefined;
  models: Model<'openai-completions'>[];
}

const positive = (value: unknown, fallback: number) =>
  typeof value === 'number' && value > 0 ? value : fallback;
const rate = (value: unknown) => (typeof value === 'number' && value >= 0 ? value : 0);

/** One `models.json` model entry of an OpenAI-compatible provider, or null without an id. */
export function catalogModel(
  entry: unknown,
  provider: string,
  baseUrl: string,
): Model<'openai-completions'> | null {
  if (!entry || typeof entry !== 'object' || !('id' in entry) || typeof entry.id !== 'string')
    return null;
  const spec: Record<string, unknown> = { ...entry };
  const cost: Record<string, unknown> =
    spec.cost && typeof spec.cost === 'object' ? { ...spec.cost } : {};
  return {
    id: entry.id,
    name: typeof spec.name === 'string' ? spec.name : entry.id,
    api: 'openai-completions',
    provider,
    baseUrl,
    reasoning: spec.reasoning === true,
    input: ['text'],
    contextWindow: positive(spec.contextWindow, 128_000),
    maxTokens: positive(spec.maxTokens, 16_384),
    cost: {
      input: rate(cost.input),
      output: rate(cost.output),
      cacheRead: rate(cost.cacheRead),
      cacheWrite: rate(cost.cacheWrite),
    },
  };
}

/** A test process reads pi's config only from an explicit `PI_CODING_AGENT_DIR`, never `$HOME`. */
export function piConfigEnv(): NodeJS.ProcessEnv {
  const env = supportEnv({ readPools: readGatewayPools, env: () => process.env });
  const isolated = env.PI_CODING_AGENT_DIR === undefined && isGatewayTestProcess(env, process.argv);
  return isolated ? { ...env, PI_CODING_AGENT_DIR: '' } : env;
}

/** The key `resolveLiteLlmEndpoint` binds to the endpoint, so selection and requests agree. */
export function readLiteLlmApiKey(): { apiKey: string; source: string } | null {
  const { apiKey, apiKeySource } = resolveLiteLlmEndpoint(piConfigEnv());
  return apiKey && apiKeySource ? { apiKey, source: apiKeySource } : null;
}

/** The route, or null when the endpoint, its key or pi's LiteLLM catalog is missing. */
export function readLiteLlmRoute(): LiteLlmRoute | null {
  const env = piConfigEnv();
  const { baseUrl, apiKey, apiKeySource } = resolveLiteLlmEndpoint(env);
  if (!baseUrl || !apiKey || !apiKeySource) return null;
  const pi = readStaticPiLiteLlmConfig(env);
  const models = pi.models.flatMap((entry) => catalogModel(entry, LITELLM_PROVIDER, baseUrl) ?? []);
  if (models.length === 0) return null;
  const defaultModel = models.find((model) => model.id === pi.defaultModel)?.id;
  return { baseUrl, apiKey, apiKeySource, defaultModel, models };
}

/** OpenAI-compatible LiteLLM provider; its models and base URL are read on each lookup. */
export function registerLiteLlm(models: MutableModels): void {
  if (models.getProvider(LITELLM_PROVIDER)) return;
  const provider = createProvider({
    id: LITELLM_PROVIDER,
    name: 'LiteLLM',
    auth: { apiKey: envApiKeyAuth('LiteLLM API key', ['LITELLM_API_KEY']) },
    models: [],
    api: openAICompletionsApi(),
  });
  models.setProvider({ ...provider, getModels: () => readLiteLlmRoute()?.models ?? [] });
}
