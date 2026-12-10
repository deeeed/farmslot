import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { liteLlmEndpointId } from '@farmslot/agent-runtime/scripts/litellm-endpoint.cjs';

/**
 * Resolve the cryptographic endpoint digest of Pi's configured LiteLLM endpoint on this node:
 * explicit `LITELLM_URL`/`LITELLM_BASE_URL` when set, otherwise static `models.json`
 * `providers.litellm.baseUrl` under `PI_CODING_AGENT_DIR` or `$HOME/.pi/agent`.
 */
export function readStaticPiLiteLlmEndpointId(environment) {
  const envUrl = (environment.LITELLM_URL || environment.LITELLM_BASE_URL)?.trim();
  if (envUrl) return liteLlmEndpointId(envUrl);
  const configuredDir = environment.PI_CODING_AGENT_DIR;
  if (configuredDir === '') return undefined;
  let agentDir;
  if (configuredDir) {
    const home = environment.HOME || os.homedir();
    agentDir = configuredDir.replace(/^~(?=\/|$)/, home);
  } else if (environment.HOME) {
    agentDir = path.join(environment.HOME, '.pi', 'agent');
  }
  if (!agentDir) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path.join(agentDir, 'models.json'), 'utf8'));
    const baseUrl = parsed?.providers?.litellm?.baseUrl;
    return typeof baseUrl === 'string' ? liteLlmEndpointId(baseUrl) : undefined;
  } catch {
    return undefined;
  }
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
