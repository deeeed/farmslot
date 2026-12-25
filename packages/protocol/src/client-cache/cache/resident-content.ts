import type { ContentKey, ResourceStore } from '../store.js';

import { DEFAULT_CONTENT_BUDGET_BYTES } from './types.js';

export interface ResidentContentCache {
  readonly limit: number;
  getVersion(): number;
  forget(key: ContentKey): void;
  removeStoredContent(target: ResourceStore, key: ContentKey): Promise<void>;
  remember(alias: string, key: ContentKey, data: Uint8Array): void;
  clear(): void;
  peek(alias: string): Uint8Array | undefined;
}

/**
 * A bounded working set of the store's aliased bytes, for synchronous cached paint.
 * Eviction and authority changes invalidate it with the durable rows.
 */
export function createResidentContentCache(contentBudgetBytes?: number): ResidentContentCache {
  const entries = new Map<string, { key: ContentKey; data: Uint8Array }>();
  const limit = Math.min(contentBudgetBytes ?? DEFAULT_CONTENT_BUDGET_BYTES, 8 * 1024 * 1024);
  let residentVersion = 0;
  // Kept by `drop`, `remember` and `clear`: recounting on every insert made startup quadratic.
  let bytes = 0;

  function drop(alias: string): void {
    bytes -= entries.get(alias)?.data.byteLength ?? 0;
    entries.delete(alias);
  }

  function forget(key: ContentKey): void {
    residentVersion++;
    for (const [alias, value] of entries) {
      if (value.key.kind === key.kind && value.key.id === key.id) drop(alias);
    }
  }

  async function removeStoredContent(target: ResourceStore, key: ContentKey): Promise<void> {
    forget(key);
    await target.deleteContent(key);
    forget(key);
  }

  function remember(alias: string, key: ContentKey, data: Uint8Array): void {
    drop(alias);
    if (data.byteLength > limit) return;
    entries.set(alias, { key, data: data.slice() });
    bytes += data.byteLength;
    for (const old of entries.keys()) {
      if (bytes <= limit) break;
      drop(old);
    }
  }

  return {
    limit,
    getVersion: () => residentVersion,
    forget,
    removeStoredContent,
    remember,
    clear: () => {
      entries.clear();
      bytes = 0;
    },
    peek: (alias) => entries.get(alias)?.data.slice(),
  };
}
