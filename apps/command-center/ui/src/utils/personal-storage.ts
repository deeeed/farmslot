import { type ResourceStoreMetadata, resourceStoreScopeId } from '@farmslot/protocol/client-cache';

import { safeLsGet, safeLsSet } from './storage.js';

/** The signed-in identity on this gateway, as the resource cache renders it. */
interface PersonalOwner {
  readonly renderKey?: string;
  readonly renderMetadata?: ResourceStoreMetadata;
}

const LAST_SCOPE_KEY = 'farmslot:personal-scope';
let owner: PersonalOwner = {};
let lastScope: string | null | undefined;

/** Called by the resource cache, so reading a list loads neither it nor the gateway client. */
export function bindPersonalOwner(next: PersonalOwner): void {
  owner = next;
}

export function personalWorkspaceKey(): string | undefined {
  return owner.renderKey;
}

/** Where this browser keeps its copy of a list the gateway syncs per identity. */
export function personalStorageKey(base: string): string {
  const metadata = owner.renderMetadata;
  if (metadata) {
    const scope = resourceStoreScopeId(metadata.scope);
    if (scope !== lastScope) safeLsSet(LAST_SCOPE_KEY, (lastScope = scope));
  }
  // First paint comes before the identity is known; it is nearly always the previous one.
  lastScope ??= safeLsGet(LAST_SCOPE_KEY);
  return lastScope ? `${base}:${lastScope}` : base;
}

/**
 * The identity's copy, or the older browser-wide one, `shared`, until it has its own. Only the first
 * identity on a gateway address takes over (`claimed`) what the older copy ties to nobody.
 */
export function readPersonalCopy(base: string): {
  raw: string | null;
  shared: boolean;
  claimed: boolean;
} {
  const key = personalStorageKey(base);
  const own = safeLsGet(key);
  if (own !== null) return { raw: own, shared: key === base, claimed: true };
  const scope = owner.renderMetadata?.scope;
  // The old key names no generation, so a reissued principal id must not inherit it.
  const raw = scope?.principalGeneration ? null : safeLsGet(base);
  if (raw === null || !scope) return { raw, shared: true, claimed: true };
  const claimKey = `farmslot:personal-claim:${scope.gatewayUrl}`;
  const claim = safeLsGet(claimKey);
  if (claim === null) safeLsSet(claimKey, key.slice(base.length));
  return { raw, shared: true, claimed: claim === null || claim === key.slice(base.length) };
}
