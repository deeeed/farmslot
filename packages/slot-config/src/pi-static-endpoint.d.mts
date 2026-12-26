export interface StaticPiRouteCheck {
  record: Record<string, unknown>;
  routes: ReadonlyMap<string, { provider: string; model: string; endpoint?: string }>;
  endpointId: string;
  staticEndpointId?: string;
}

export interface StaticPiLiteLlmConfig {
  baseUrl?: string;
  apiKey?: string;
  /** Pi's raw `providers.litellm.models` entries. */
  models: unknown[];
  defaultModel?: string;
}

export function readStaticPiProviders(environment: NodeJS.ProcessEnv): Record<string, unknown>;
export function readStaticPiLiteLlmConfig(environment: NodeJS.ProcessEnv): StaticPiLiteLlmConfig;
export function resolveLiteLlmEndpoint(environment: NodeJS.ProcessEnv): {
  baseUrl?: string;
  apiKey?: string;
  apiKeySource?: 'pi:models.json' | 'env:LITELLM_API_KEY';
};
export function readStaticPiLiteLlmEndpointId(environment: NodeJS.ProcessEnv): string | undefined;
export function resolveRouteStaticEndpointId(
  liteLlmRoute: unknown,
  environment: NodeJS.ProcessEnv,
): string | undefined;
export function matchesPiRouteEndpoint(check: StaticPiRouteCheck): boolean;
