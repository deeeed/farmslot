import {
  type ContentKey,
  readAliasedArtifacts,
  readStoredQueryBatch,
  type ResourceStore,
  type StoredResourceContent,
} from '@farmslot/protocol/client-cache';

import {
  createSqliteResourceStore,
  deleteSqliteResourceStoreScope,
  readSqliteStoreDiagnostics,
  type ResourceSqliteDatabase,
} from './sqlite-store.js';
import {
  type BrowserStoreDiagnostics,
  storeWorkerFailure,
  type StoreWorkerRequest,
  type StoreWorkerResponse,
} from './worker-protocol.js';

export interface WorkerDatabase {
  database: ResourceSqliteDatabase;
  storage: BrowserStoreDiagnostics['storage'];
}

type ContentRequest = Extract<
  StoreWorkerRequest,
  { key: ContentKey } | { alias: string } | { entry: StoredResourceContent }
>;

async function dispatchContentOperation(
  store: ResourceStore,
  request: ContentRequest,
): Promise<unknown> {
  switch (request.operation) {
    case 'hasContent':
      return store.hasContent(request.key);
    case 'getContent':
      return store.getContent(request.key);
    case 'putContentAlias':
      return store.putContentAlias(request.alias, request.key);
    case 'getContentByAlias':
      return store.getContentByAlias(request.alias);
    case 'putContent':
      return store.putContent(request.entry);
    case 'touchContent':
      return store.touchContent(request.key, request.accessedAt, request.origin);
    case 'retainContent':
      return store.retainContent(request.key, request.accessedAt, request.placement);
    case 'deleteContent':
      return store.deleteContent(request.key);
  }
}

async function dispatchStoreOperation(
  store: ResourceStore,
  stores: Map<number, ResourceStore>,
  request: Exclude<StoreWorkerRequest, { operation: 'open' | 'deleteScope' | 'diagnostics' }>,
): Promise<unknown> {
  switch (request.operation) {
    case 'getMetadata':
      return store.getMetadata();
    case 'setMetadata':
      return store.setMetadata(request.metadata);
    case 'getQuery':
      return store.getQuery(request.key);
    case 'getQueryInfo':
      return store.getQueryInfo?.(request.key);
    case 'getQueries':
      return readStoredQueryBatch(store, request.maxBytes);
    case 'putQuery':
      return store.putQuery(request.entry);
    case 'touchQuery':
      return store.touchQuery?.(request.key, request.accessedAt, request.origin);
    case 'deleteQuery':
      return store.deleteQuery(request.key);
    case 'listQueries':
      return store.listQueries();
    case 'queryCohortStats':
      return store.queryCohortStats?.(request.options);
    case 'getRows':
      return store.getRows?.(request.key);
    case 'mergeRows':
      return store.mergeRows?.(request.key, request.merge);
    case 'listContent':
      return store.listContent();
    case 'getAliasedArtifacts':
      return readAliasedArtifacts(store, request.maxBytes);
    case 'byteTotals':
      return store.byteTotals();
    case 'deleteAll':
      return store.deleteAll();
    case 'close': {
      const result = await store.close();
      stores.delete(request.handle);
      return result;
    }
    default:
      return dispatchContentOperation(store, request);
  }
}

/** The browser worker and the Node worker conformance fixture use the same dispatcher. */
export function createStoreWorkerHandler(
  openDatabase: (filename: string) => Promise<WorkerDatabase>,
  send: (response: StoreWorkerResponse) => void,
) {
  let nextHandle = 0;
  const stores = new Map<number, ResourceStore>();
  return async (request: StoreWorkerRequest): Promise<void> => {
    try {
      let value: unknown;
      if (request.operation === 'open') {
        const opened = await openDatabase(request.databaseName ?? '/resources.sqlite');
        const store = await createSqliteResourceStore({
          database: opened.database,
          scope: request.scope,
          schemaVersion: request.schemaVersion,
          onDeleted: (scopeId) => send({ event: 'scope-deleted', scopeId }),
        });
        const handle = ++nextHandle;
        stores.set(handle, store);
        store.onDeleted(() => send({ event: 'deleted', handle }));
        value = handle;
      } else if (request.operation === 'deleteScope') {
        const opened = await openDatabase(request.databaseName ?? '/resources.sqlite');
        await deleteSqliteResourceStoreScope(opened.database, request.scopeId);
      } else if (request.operation === 'diagnostics') {
        const filename = request.databaseName ?? '/resources.sqlite';
        const opened = await openDatabase(filename);
        value = {
          storage: opened.storage,
          databaseName: filename,
          ...(await readSqliteStoreDiagnostics(opened.database)),
        } satisfies BrowserStoreDiagnostics;
      } else {
        const store = stores.get(request.handle);
        if (!store) throw new Error('Resource store worker handle is closed');
        value = await dispatchStoreOperation(store, stores, request);
      }
      send({ id: request.id, ok: true, value });
    } catch (error) {
      send(storeWorkerFailure(request.id, error));
    }
  };
}
