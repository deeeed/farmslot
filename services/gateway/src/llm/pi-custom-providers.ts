// llm/pi-custom-providers.ts: the OpenAI-compatible providers a host declares in pi's `models.json`
// (a local model server, for one), so helper calls can use the same route as its pi workers.
import {
  createProvider,
  envApiKeyAuth,
  type Model,
  type MutableModels,
  type OpenAICompletionsCompat,
  type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';

import { isRecord } from '@farmslot/protocol';
import { readStaticPiProviders } from '@farmslot/slot-config';

import { lazyImport } from '../core/lazy-import.js';

import { CODEX_LB_PROVIDER } from './codex-lb.js';
import { catalogModel, LITELLM_PROVIDER, piConfigEnv } from './litellm.js';

const API = 'openai-completions';

interface PiCustomProvider {
  baseUrl: string;
  models: unknown[];
  entry: Record<string, unknown>;
}

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** pi's own compatibility switches, passed through as pi reads them. */
const isCompat = (value: unknown): value is OpenAICompletionsCompat => isRecord(value);
const isThinkingLevelMap = (value: unknown): value is ThinkingLevelMap =>
  isRecord(value) &&
  Object.values(value).every((level) => level === null || typeof level === 'string');

function customProvider(id: string, entry: unknown): PiCustomProvider | null {
  // These two have their own endpoint and key rules.
  if (id === LITELLM_PROVIDER || id === CODEX_LB_PROVIDER) return null;
  if (!isRecord(entry) || entry.api !== API || !Array.isArray(entry.models)) return null;
  const baseUrl = text(entry.baseUrl)?.replace(/\/+$/, '');
  return baseUrl ? { baseUrl, models: entry.models, entry } : null;
}

function readCustomProvider(id: string, env: NodeJS.ProcessEnv): PiCustomProvider | null {
  const providers = readStaticPiProviders(env);
  return Object.hasOwn(providers, id) ? customProvider(id, providers[id]) : null;
}

function customModels(id: string): Model<typeof API>[] {
  const provider = readCustomProvider(id, piConfigEnv());
  if (!provider) return [];
  const { baseUrl, models, entry } = provider;
  return models.flatMap((spec) => {
    const model = catalogModel(spec, id, baseUrl);
    // A model may override its provider's API; only this one is served here.
    if (!model || !isRecord(spec) || (spec.api ?? API) !== API) return [];
    const compat = {
      ...(isCompat(entry.compat) && entry.compat),
      ...(isCompat(spec.compat) && spec.compat),
    };
    return {
      ...model,
      compat,
      ...(isThinkingLevelMap(spec.thinkingLevelMap) && { thinkingLevelMap: spec.thinkingLevelMap }),
    };
  });
}

const loadBuiltinIds = lazyImport(async () => {
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all');
  return new Set(builtinProviders().map((provider) => provider.id));
});

/**
 * The key pi's `models.json` binds to a custom provider's endpoint: the value of the env variable it
 * names, else the literal; null when it gives none, so no other stored credential reaches that
 * endpoint. Undefined for any other provider: one pi-ai ships is answered before any config is read.
 */
export async function readPiCustomApiKey(
  id: string,
): Promise<{ apiKey: string; source: string } | null | undefined> {
  if ((await loadBuiltinIds()).has(id)) return undefined;
  const env = piConfigEnv();
  const provider = readCustomProvider(id, env);
  if (!provider) return undefined;
  const key = text(provider.entry.apiKey);
  // `!command` is a shell command to pi; the gateway neither runs it nor sends it as a key.
  if (!key || key.startsWith('!')) return null;
  const reference = /^\$(?:\{(\w+)\}|(\w+))$/.exec(key);
  const name = reference?.[1] ?? reference?.[2] ?? key;
  const value = text(env[name]);
  if (value) return { apiKey: value, source: `env:${name}` };
  return reference ? null : { apiKey: key, source: `pi:models.json:${id}` };
}

/**
 * Adds the custom providers `models.json` declares now and the collection does not have. Their
 * models and base URL are read on each lookup, so an edited or removed entry needs no restart.
 */
export function registerPiCustomProviders(models: MutableModels): void {
  for (const [id, entry] of Object.entries(readStaticPiProviders(piConfigEnv()))) {
    if (models.getProvider(id) || !customProvider(id, entry)) continue;
    const provider = createProvider({
      id,
      // `resolveAuth` supplies the key with each call.
      auth: { apiKey: envApiKeyAuth(`${id} API key`, []) },
      models: [],
      api: openAICompletionsApi(),
    });
    models.setProvider({ ...provider, getModels: () => customModels(id) });
  }
}
