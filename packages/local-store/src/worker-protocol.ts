import type {
  ContentKey,
  ResourceContentOrigin,
  ResourceContentPlacement,
  ResourceRowsMerge,
  ResourceStoreMetadata,
  ResourceStoreQueryStatsOptions,
  ResourceStoreScope,
  StoredResourceContent,
  StoredResourceQuery,
} from '@farmslot/protocol/client-cache';

import { SqliteTransactionError } from './sqlite-transaction.js';

export type StoreWorkerRequest =
  | {
      id: number;
      operation: 'open';
      scope: ResourceStoreScope;
      databaseName?: string;
      schemaVersion?: number;
    }
  | { id: number; operation: 'diagnostics'; databaseName?: string }
  | { id: number; operation: 'deleteScope'; scopeId: string; databaseName?: string }
  | {
      id: number;
      operation:
        | 'getMetadata'
        | 'listQueries'
        | 'listContent'
        | 'byteTotals'
        | 'deleteAll'
        | 'close';
      handle: number;
    }
  | {
      id: number;
      operation: 'getQuery' | 'getQueryInfo' | 'deleteQuery';
      handle: number;
      key: string;
    }
  | {
      id: number;
      operation: 'getQueries' | 'getAliasedArtifacts';
      handle: number;
      maxBytes: number;
    }
  | {
      id: number;
      operation: 'queryCohortStats';
      handle: number;
      options: ResourceStoreQueryStatsOptions;
    }
  | {
      id: number;
      operation: 'touchQuery';
      handle: number;
      key: string;
      accessedAt: number;
      origin?: ResourceContentOrigin;
    }
  | { id: number; operation: 'setMetadata'; handle: number; metadata: ResourceStoreMetadata }
  | { id: number; operation: 'putQuery'; handle: number; entry: StoredResourceQuery }
  | { id: number; operation: 'getRows'; handle: number; key: string }
  | { id: number; operation: 'mergeRows'; handle: number; key: string; merge: ResourceRowsMerge }
  | {
      id: number;
      operation: 'hasContent' | 'getContent' | 'deleteContent';
      handle: number;
      key: ContentKey;
    }
  | { id: number; operation: 'putContentAlias'; handle: number; alias: string; key: ContentKey }
  | { id: number; operation: 'getContentByAlias'; handle: number; alias: string }
  | {
      id: number;
      operation: 'touchContent';
      handle: number;
      key: ContentKey;
      accessedAt: number;
      origin?: ResourceContentOrigin;
    }
  | { id: number; operation: 'putContent'; handle: number; entry: StoredResourceContent }
  | {
      id: number;
      operation: 'retainContent';
      handle: number;
      key: ContentKey;
      accessedAt: number;
      placement: ResourceContentPlacement;
    };

export type StoreWorkerResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; message: string; fatal?: boolean; resultCode?: number }
  | { event: 'deleted'; handle: number }
  | { event: 'scope-deleted'; scopeId: string };

export interface StoreWorkerPort {
  postMessage(request: StoreWorkerRequest): void;
  onMessage(listener: (response: StoreWorkerResponse) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  terminate(): void;
}

export interface BrowserStoreDiagnostics {
  storage: 'opfs-sahpool' | 'memory-test';
  databaseName: string;
  integrity: string;
  schemaVersion: number;
  storeCount: number;
}

export type StoreWorkerOperation = StoreWorkerRequest extends infer Request
  ? Request extends StoreWorkerRequest
    ? Omit<Request, 'id'>
    : never
  : never;

/** SQLite extended codes keep the primary code in the low byte. */
export function storeWorkerFailure(id: number, error: unknown, fatal = false): StoreWorkerResponse {
  const code = error && typeof error === 'object' ? Reflect.get(error, 'resultCode') : undefined;
  const resultCode = typeof code === 'number' ? code : undefined;
  return {
    id,
    ok: false,
    message: error instanceof Error ? error.message : String(error),
    ...(resultCode === undefined ? {} : { resultCode }),
    fatal:
      fatal ||
      error instanceof SqliteTransactionError ||
      (resultCode !== undefined && [10, 11, 26].includes(resultCode & 0xff)),
  };
}
