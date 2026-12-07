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

  function forget(key: ContentKey): void {
    residentVersion++;
    for (const [alias, value] of entries) {
      if (value.key.kind === key.kind && value.key.id === key.id) entries.delete(alias);
    }
  }

  async function removeStoredContent(target: ResourceStore, key: ContentKey): Promise<void> {
    forget(key);
    await target.deleteContent(key);
    forget(key);
  }

  function remember(alias: string, key: ContentKey, data: Uint8Array): void {
    entries.delete(alias);
    if (data.byteLength > limit) return;
    entries.set(alias, { key, data: data.slice() });
    let bytes = [...entries.values()].reduce((sum, value) => sum + value.data.byteLength, 0);
    for (const [old, value] of entries) {
      if (bytes <= limit) break;
      entries.delete(old);
      bytes -= value.data.byteLength;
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
    },
    peek: (alias) => entries.get(alias)?.data.slice(),
  };
}
