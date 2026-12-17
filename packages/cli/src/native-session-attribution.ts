import type { NativeSessionAttributionClaim } from '@farmslot/protocol';

/**
 * The session this process runs in, from the env the native host injects into every agent child
 * (ADR-079). Advisory only: the gateway checks it against the authenticated principal and rejects
 * a claim on another principal's session. Outside a native session there is no claim.
 */
export function nativeSessionClaimFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): NativeSessionAttributionClaim | undefined {
  const sessionId = env.FARMSLOT_NATIVE_SESSION_ID?.trim();
  if (!sessionId) return undefined;
  const executionNodeId = env.FARMSLOT_NATIVE_EXECUTION_NODE_ID?.trim() || 'local';
  return { sessionId, executionNodeId };
}

/** Adds the env claim unless the params already carry an explicit `nativeSession`. */
export function withNativeSessionClaim<T extends { nativeSession?: NativeSessionAttributionClaim }>(
  params: T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (params.nativeSession !== undefined) return params;
  const claim = nativeSessionClaimFromEnv(env);
  return claim ? { ...params, nativeSession: claim } : params;
}
