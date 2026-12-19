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

/** The identity's copy, or the older browser-wide one, `shared`, until it has its own. */
export function readPersonalCopy(base: string): { raw: string | null; shared: boolean } {
  const key = personalStorageKey(base);
  const raw = safeLsGet(key);
  if (raw !== null) return { raw, shared: key === base };
  // The old key names no generation, so a reissued principal id must not inherit it.
  const reissued = owner.renderMetadata?.scope.principalGeneration;
  return { raw: reissued ? null : safeLsGet(base), shared: true };
}
