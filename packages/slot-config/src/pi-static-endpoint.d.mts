export interface StaticPiRouteCheck {
  record: Record<string, unknown>;
  routes: ReadonlyMap<string, { provider: string; model: string; endpoint?: string }>;
  endpointId: string;
  staticEndpointId?: string;
}

export function readStaticPiLiteLlmEndpointId(environment: NodeJS.ProcessEnv): string | undefined;
export function resolveRouteStaticEndpointId(
  liteLlmRoute: unknown,
  environment: NodeJS.ProcessEnv,
): string | undefined;
export function matchesPiRouteEndpoint(check: StaticPiRouteCheck): boolean;
