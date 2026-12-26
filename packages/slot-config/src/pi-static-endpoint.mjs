import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { liteLlmEndpointId } from '@farmslot/agent-runtime/scripts/litellm-endpoint.cjs';

function readAgentJson(agentDir, file) {
  try {
    return JSON.parse(readFileSync(path.join(agentDir, file), 'utf8'));
  } catch {
    return undefined;
  }
}

/** Pi's agent directory: `PI_CODING_AGENT_DIR` (empty means none) or `$HOME/.pi/agent`. */
function piAgentDir(environment) {
  const configuredDir = environment.PI_CODING_AGENT_DIR;
  if (configuredDir === '') return undefined;
  if (configuredDir) return configuredDir.replace(/^~(?=\/|$)/, environment.HOME || os.homedir());
  return environment.HOME ? path.join(environment.HOME, '.pi', 'agent') : undefined;
}

/** Pi's raw `models.json` `providers` entries on this node; empty when it declares none. */
export function readStaticPiProviders(environment) {
  const agentDir = piAgentDir(environment);
  const providers = agentDir && readAgentJson(agentDir, 'models.json')?.providers;
  return providers && typeof providers === 'object' && !Array.isArray(providers) ? providers : {};
}

/**
 * Pi's static LiteLLM provider on this node: `models.json` `providers.litellm` (and the
 * `settings.json` default model when its provider is litellm) under `PI_CODING_AGENT_DIR` or
 * `$HOME/.pi/agent`. Its `apiKey` is a literal or, as Pi reads it, an env variable name.
 */
export function readStaticPiLiteLlmConfig(environment) {
  const agentDir = piAgentDir(environment);
  if (!agentDir) return { models: [] };
  const provider = readAgentJson(agentDir, 'models.json')?.providers?.litellm;
  const settings = readAgentJson(agentDir, 'settings.json');
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const key = text(provider?.apiKey);
  return {
    baseUrl: text(provider?.baseUrl),
    apiKey: key && /^[A-Z][A-Z0-9_]*$/.test(key) ? text(environment[key]) : key,
    models: Array.isArray(provider?.models) ? provider.models : [],
    defaultModel: settings?.defaultProvider === 'litellm' ? text(settings.defaultModel) : undefined,
  };
}

/**
 * The LiteLLM endpoint this node uses: `LITELLM_URL`/`LITELLM_BASE_URL` with `LITELLM_API_KEY`,
 * else Pi's static provider with its own key (or `LITELLM_API_KEY` when it names none, as Pi's
 * `apiKey: "LITELLM_API_KEY"` does). `apiKeySource` names the branch that supplied the key.
 */
export function resolveLiteLlmEndpoint(environment) {
  const envUrl = (environment.LITELLM_URL || environment.LITELLM_BASE_URL)?.trim();
  const pi = envUrl ? undefined : readStaticPiLiteLlmConfig(environment);
  const baseUrl = envUrl ?? pi?.baseUrl;
  const envKey = environment.LITELLM_API_KEY?.trim() || undefined;
  const [apiKey, apiKeySource] = pi?.apiKey
    ? [pi.apiKey, 'pi:models.json']
    : envKey
      ? [envKey, 'env:LITELLM_API_KEY']
      : [undefined, undefined];
  return { baseUrl: baseUrl?.trim().replace(/\/+$/, '') || undefined, apiKey, apiKeySource };
}

/**
 * Resolve the cryptographic endpoint digest of Pi's configured LiteLLM endpoint on this node:
 * explicit `LITELLM_URL`/`LITELLM_BASE_URL` when set, otherwise Pi's static `models.json` one.
 */
export function readStaticPiLiteLlmEndpointId(environment) {
  const { baseUrl } = resolveLiteLlmEndpoint(environment);
  return baseUrl ? liteLlmEndpointId(baseUrl) : undefined;
}

export function resolveRouteStaticEndpointId(liteLlmRoute, environment) {
  return liteLlmRoute ? readStaticPiLiteLlmEndpointId(environment) : undefined;
}

/** True when a route-bound Pi turn matches either its request entry or verified node LiteLLM endpoint. */
export function matchesPiRouteEndpoint({ record, routes, endpointId, staticEndpointId }) {
  const message = record.message;
  if (
    !message ||
    typeof message !== 'object' ||
    Array.isArray(message) ||
    !['stop', 'length', 'toolUse'].includes(String(message.stopReason))
  )
    return false;
  const request = typeof record.parentId === 'string' ? routes.get(record.parentId) : undefined;
  if (request) {
    return (
      request.endpoint === endpointId &&
      message.provider === request.provider &&
      message.model === request.model
    );
  }
  if (staticEndpointId !== endpointId || message.provider !== 'litellm') return false;
  for (const entry of routes.values()) {
    if (entry.provider === 'litellm' && entry.endpoint && entry.endpoint !== endpointId)
      return false;
  }
  return true;
}
