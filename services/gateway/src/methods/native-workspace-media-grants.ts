import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { Principal } from '@farmslot/protocol';

import type { GatewayAuthRuntime } from '../security/auth.js';
import { hasNativeWorkspaceAccess } from '../security/native-owner.js';

export const NATIVE_WORKSPACE_MEDIA_GRANT_PARAM = 'mediaGrant';
const MEDIA_GRANT_LIFETIME_MS = 15 * 60 * 1000;

export interface NativeWorkspaceMediaGrantClaims {
  principalId: string;
  generation: number;
}

export function createNativeWorkspaceMediaGrants(now = Date.now) {
  const key = randomBytes(32);
  const sign = (url: URL, claims: string) =>
    createHmac('sha256', key).update(`${url.pathname}?${url.searchParams}\n${claims}`).digest();

  return {
    issue(source: URL, principal: Pick<Principal, 'id' | 'generation'>): { url: string } {
      const url = new URL(source);
      url.searchParams.delete('token');
      url.searchParams.delete('password');
      url.searchParams.delete(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM);
      const encodedPrincipal = Buffer.from(principal.id, 'utf8').toString('base64url');
      const claims = `${now() + MEDIA_GRANT_LIFETIME_MS}.${principal.generation ?? 0}.${encodedPrincipal}`;
      const mac = sign(url, claims).toString('base64url');
      url.searchParams.set(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM, `${claims}.${mac}`);
      return { url: `${url.pathname}${url.search}` };
    },

    verify(source: URL): NativeWorkspaceMediaGrantClaims | undefined {
      const url = new URL(source);
      const grants = url.searchParams.getAll(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM);
      if (grants.length !== 1) return undefined;
      const match = /^(\d{1,16})\.(\d{1,10})\.([\w-]{1,256})\.([\w-]{43})$/u.exec(grants[0]!);
      if (!match) return undefined;
      const [, expires, generationRaw, encodedPrincipal, encodedMac] = match;
      if (Number(expires) <= now()) return undefined;
      url.searchParams.delete(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM);
      const mac = Buffer.from(encodedMac!, 'base64url');
      if (mac.toString('base64url') !== encodedMac) return undefined;
      const claims = `${expires}.${generationRaw}.${encodedPrincipal}`;
      if (!timingSafeEqual(sign(url, claims), mac)) return undefined;
      const principalId = Buffer.from(encodedPrincipal!, 'base64url').toString('utf8');
      if (!principalId) return undefined;
      return { principalId, generation: Number(generationRaw) };
    },
  };
}

export const nativeWorkspaceMediaGrants = createNativeWorkspaceMediaGrants();

export function resolveNativeWorkspaceGrantPrincipal(
  runtime: GatewayAuthRuntime,
  url: URL,
  grants: ReturnType<typeof createNativeWorkspaceMediaGrants>,
): Principal | null {
  const claims = grants.verify(url);
  if (!claims) return null;
  if (runtime.resolver.isSoloMode()) {
    const solo = runtime.resolver.resolveSessionPrincipal({
      authenticated: true,
      clientKind: 'companion',
    });
    return solo.ok && solo.principal.id === claims.principalId ? solo.principal : null;
  }
  runtime.store.ensureFresh();
  const snapshot = runtime.store.snapshot();
  const principal = snapshot.principals.find(
    (record) => record.id === claims.principalId && (record.generation ?? 0) === claims.generation,
  );
  if (!principal || principal.subject.type === 'node') return null;
  const isAdmin = principal.roles.some((r) => r.role === 'admin' && r.scope.kind === 'global');
  if (!isAdmin && !hasNativeWorkspaceAccess(principal, snapshot.principals)) return null;
  return principal;
}
