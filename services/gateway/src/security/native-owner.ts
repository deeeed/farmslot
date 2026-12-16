import type { Principal } from '@farmslot/protocol';

import {
  getGatewayListenSnapshot,
  isLoopbackGatewayHost,
  normalizeListenHost,
  shouldTrustProxyHeaders,
} from '../core/listen-address.js';
import { GatewayMethodError } from '../core/method-error.js';

import {
  type CredentialStore,
  credentialStorePath,
  readCredentialStoreSnapshot,
} from './credential-store.js';
import {
  isGenerationZeroPrincipal,
  nativeOwnerAssignedMachines,
  requireGenerationZeroOwner,
} from './native-node.js';
import { currentSessionOriginator } from './work-originator.js';

export type NativeOwnerPosture = 'strict' | 'single-person' | 'single-operator-local';

export interface NativeOwnerPolicyContext {
  env?: NodeJS.ProcessEnv;
  principals?: readonly Principal[];
  listenHost?: string;
  isActivated?: boolean;
}

const NATIVE_OWNER_POSTURE_ENV = 'FARMSLOT_NATIVE_OWNER_POSTURE';

export function configuredLocalNativeOwner(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID?.trim();
  return configured ? configured : undefined;
}

export function resolveNativeOwnerPosture(
  env: NodeJS.ProcessEnv = process.env,
): NativeOwnerPosture {
  const raw = env[NATIVE_OWNER_POSTURE_ENV]?.trim().toLowerCase();
  if (!raw) return 'single-person';
  // Unknown values fail closed.
  return raw === 'single-operator-local' ? 'single-operator-local' : 'strict';
}

function resolveEffectiveListenHost(
  env: NodeJS.ProcessEnv,
  isActivated: boolean,
  context?: Pick<NativeOwnerPolicyContext, 'env' | 'listenHost'>,
): string {
  if (context?.listenHost !== undefined) {
    return normalizeListenHost(context.listenHost);
  }
  if (context?.env === undefined) {
    const listenSnapshot = getGatewayListenSnapshot();
    if (listenSnapshot) {
      return listenSnapshot.remotePairingAllowed ? '0.0.0.0' : listenSnapshot.host;
    }
  }
  const configuredHost = env.GATEWAY_HOST?.trim();
  if (configuredHost) return configuredHost;
  // Mirrors services/gateway/src/index.ts and assertGatewayBindAllowed(): an activated gateway
  // (or an unauthenticated gateway with FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST=1) with
  // unset GATEWAY_HOST binds all interfaces (0.0.0.0).
  if (isActivated || env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST === '1') {
    return '0.0.0.0';
  }
  return '127.0.0.1';
}

/**
 * Single-person default: with no explicit native owner, the sole admin person of an activated
 * gateway owns the local node on any bind address (authentication guards remote callers). An
 * unactivated gateway has no authentication, so its virtual `local-admin` qualifies only on
 * loopback. Only the unset `single-person` posture has a default: explicit `strict` or
 * `single-operator-local` posture, proxy trust, or a second person disables it.
 */
export function defaultLocalNativeOwner(
  principals: readonly Principal[],
  isActivated: boolean,
  env: NodeJS.ProcessEnv = process.env,
  context?: Pick<NativeOwnerPolicyContext, 'env' | 'listenHost'>,
): string | undefined {
  if (resolveNativeOwnerPosture(env) !== 'single-person' || shouldTrustProxyHeaders(env))
    return undefined;
  if (!isActivated && principals.length === 0) {
    const listenHost = resolveEffectiveListenHost(env, false, context);
    return isLoopbackGatewayHost(listenHost) ? 'local-admin' : undefined;
  }
  const [sole, ...others] = principals.filter((principal) => principal.subject.type === 'person');
  if (!sole || others.length > 0 || !nativeOwnerCanUseWorkers(sole)) return undefined;
  return isGenerationZeroPrincipal(principals, sole.id) ? sole.id : undefined;
}

/**
 * Inputs of the local owner besides the credential store; caches key on them. The bind
 * classification changes once the listener binds, so pre-bind entries miss afterwards.
 */
export function localNativeOwnerEnvKey(env: NodeJS.ProcessEnv = process.env): string {
  return [
    configuredLocalNativeOwner(env) ?? '',
    env[NATIVE_OWNER_POSTURE_ENV] ?? '',
    shouldTrustProxyHeaders(env),
    isLoopbackGatewayHost(resolveEffectiveListenHost(env, false)),
  ].join('\n');
}

/** The explicitly configured native owner, else the single-person default of `store`. */
export function localNativeOwner(
  store: Pick<CredentialStore, 'principals' | 'activatedAt'> = readCredentialStoreSnapshot(),
): string | undefined {
  const configured = configuredLocalNativeOwner();
  if (configured) return configured;
  const isActivated = store.activatedAt !== null || store.principals.length > 0;
  return defaultLocalNativeOwner(store.principals, isActivated);
}

/**
 * Progressive single-operator local posture: only admits the sole local admin person
 * (or solo loopback `local-admin` when no credentials are activated) when explicitly opted in
 * via `FARMSLOT_NATIVE_OWNER_POSTURE=single-operator-local` on a loopback-only gateway with no
 * reverse-proxy trust and no multi-user / enterprise principals.
 */
export function isSingleOperatorLocalNativeOwner(
  principalId: string,
  configured: string,
  principals: readonly Principal[],
  env: NodeJS.ProcessEnv = process.env,
  context?: Pick<NativeOwnerPolicyContext, 'env' | 'listenHost' | 'isActivated'>,
): boolean {
  if (resolveNativeOwnerPosture(env) !== 'single-operator-local') return false;
  const isActivated =
    context?.isActivated ??
    (principals.length > 0 ||
      readCredentialStoreSnapshot(credentialStorePath(env)).activatedAt !== null);
  const listenHost = resolveEffectiveListenHost(env, isActivated, context);
  if (!isLoopbackGatewayHost(listenHost) || shouldTrustProxyHeaders(env)) {
    return false;
  }
  const nonNodePrincipals = principals.filter((principal) => principal.subject.type !== 'node');
  if (nonNodePrincipals.length === 0) {
    // True unactivated solo loopback mode: only the virtual local-admin principal qualifies.
    return !isActivated && principals.length === 0 && principalId === 'local-admin';
  }
  const personPrincipals = nonNodePrincipals.filter(
    (principal) => principal.subject.type === 'person',
  );
  // Multi-user deployment (>1 person): strictly fail closed.
  if (personPrincipals.length > 1) return false;
  // Enterprise / role-restricted deployment (any non-admin non-node principal): strictly fail closed.
  if (nonNodePrincipals.some((principal) => !nativeOwnerCanUseWorkers(principal))) return false;
  // Extra service principals beyond the configured native owner: strictly fail closed.
  if (
    nonNodePrincipals.some(
      (principal) => principal.subject.type === 'service' && principal.id !== configured,
    )
  ) {
    return false;
  }
  const matchedPerson = personPrincipals.find((principal) => principal.id === principalId);
  if (!matchedPerson) return false;
  return isGenerationZeroPrincipal(principals, principalId);
}

/** Fills policy inputs the caller did not pass from the credential store. */
export function resolveNativeOwnerPolicy(context?: NativeOwnerPolicyContext): {
  env: NodeJS.ProcessEnv;
  principals: readonly Principal[];
  isActivated: boolean;
} {
  const env = context?.env ?? process.env;
  const storeSnapshot =
    context?.principals === undefined || context?.isActivated === undefined
      ? readCredentialStoreSnapshot(credentialStorePath(env))
      : undefined;
  const principals = context?.principals ?? storeSnapshot!.principals;
  const isActivated =
    context?.isActivated ?? (storeSnapshot!.activatedAt !== null || principals.length > 0);
  return { env, principals, isActivated };
}

export function ownsLocalNativeProfile(owner: string, context?: NativeOwnerPolicyContext): boolean {
  if (!owner) return false;
  const { env, principals, isActivated } = resolveNativeOwnerPolicy(context);
  const configured = configuredLocalNativeOwner(env);
  if (!isGenerationZeroPrincipal(principals, owner)) return false;
  if (!configured) return owner === defaultLocalNativeOwner(principals, isActivated, env, context);
  if (owner === configured) return true;
  return isSingleOperatorLocalNativeOwner(owner, configured, principals, env, {
    env: context?.env,
    listenHost: context?.listenHost,
    isActivated,
  });
}

/** Enrollment allows entering native RPCs; each requested execution target is checked separately. */
export function hasNativeWorkspaceAccess(
  principal: Principal,
  principals: readonly Principal[],
): boolean {
  return (
    principal.subject.type !== 'node' &&
    (ownsLocalNativeProfile(principal.id) ||
      nativeOwnerAssignedMachines(principals, principal.id).size > 0)
  );
}

export function requireNativeSessionOwner(): string {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native workspace requires an authenticated owner',
    );
  return requireGenerationZeroOwner(originator.principalId);
}

/** Worker/run APIs still require farm administration; standalone enrollment does not grant it. */
export function nativeOwnerCanUseWorkers(principal: Principal): boolean {
  return Boolean(
    principal.subject.type !== 'node' &&
    principal.roles.some((binding) => binding.role === 'admin' && binding.scope.kind === 'global'),
  );
}
