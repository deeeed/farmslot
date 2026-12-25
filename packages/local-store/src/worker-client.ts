import {
  type ResourceStore,
  type ResourceStoreQueryStats,
  type ResourceStoreScope,
  resourceStoreScopeId,
  type StoredResourceContent,
  type StoredResourceQuery,
  type StoredResourceQueryInfo,
  type StoredResourceRows,
} from '@farmslot/protocol/client-cache';

import type {
  BrowserStoreDiagnostics,
  StoreWorkerOperation,
  StoreWorkerPort,
  StoreWorkerResponse,
} from './worker-protocol.js';

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}
interface StoreProxy {
  scopeId: string;
  seal(): void;
}

export class ResourceStoreWorkerClient {
  private nextId = 0;
  private closed = false;
  private failure?: Error;
  private readonly pending = new Map<number, Pending>();
  private readonly stores = new Map<number, StoreProxy>();
  private readonly stopMessages: () => void;
  private readonly stopErrors: () => void;

  constructor(
    private readonly port: StoreWorkerPort,
    private readonly onScopeDeleted?: (scopeId: string) => void,
    private readonly timeoutMs = 10000,
  ) {
    this.stopMessages = port.onMessage((response) => this.receive(response));
    this.stopErrors = port.onError((error) => this.fail(error));
  }

  private receive(response: StoreWorkerResponse): void {
    if ('event' in response) {
      if (response.event === 'deleted') this.stores.get(response.handle)?.seal();
      else {
        this.sealScope(response.scopeId);
        this.onScopeDeleted?.(response.scopeId);
      }
      return;
    }
    const request = this.pending.get(response.id);
    if (!request) return;
    if (!response.ok && response.fatal) {
      this.fail(new Error(response.message));
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(request.timer);
    if (response.ok) request.resolve(response.value);
    else request.reject(new Error(response.message));
  }

  private request<T>(operation: StoreWorkerOperation): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error('Local resource storage did not respond'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try {
        this.port.postMessage({ ...operation, id });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  sealScope(scopeId: string): void {
    for (const store of this.stores.values()) if (store.scopeId === scopeId) store.seal();
  }

  deleteScope(scopeId: string): Promise<void> {
    this.sealScope(scopeId);
    return this.request({ operation: 'deleteScope', scopeId });
  }

  async open(
    scope: ResourceStoreScope,
    databaseName?: string,
    schemaVersion?: number,
  ): Promise<ResourceStore> {
    const handle = await this.request<number>({
      operation: 'open',
      scope,
      databaseName,
      schemaVersion,
    });
    const scopeId = resourceStoreScopeId(scope);
    let deleted = false;
    let closed = false;
    const listeners = new Set<() => void>();
    const seal = () => {
      if (deleted) return;
      deleted = true;
      for (const listener of listeners) listener();
    };
    this.stores.set(handle, { scopeId, seal });
    const available = () => !closed && !deleted;
    const request = <T>(operation: StoreWorkerOperation) => this.request<T>(operation);
    type HandleOp = Exclude<
      StoreWorkerOperation,
      { operation: 'open' | 'deleteScope' | 'diagnostics' }
    >['operation'];
    const callOp = <T>(operation: HandleOp, extra?: Record<string, unknown>): Promise<T> =>
      request<T>({ ...extra, operation, handle } as StoreWorkerOperation);
    const readOp = async <T>(
      operation: HandleOp,
      absent: T,
      extra?: Record<string, unknown>,
    ): Promise<T> => {
      const value = available() ? await callOp<T>(operation, extra) : absent;
      return available() ? value : absent;
    };
    const writeOp = async (operation: HandleOp, extra?: Record<string, unknown>): Promise<void> => {
      if (available()) await callOp<void>(operation, extra);
    };
    return {
      persistent: true,
      get deleted() {
        return deleted;
      },
      onDeleted(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getMetadata: () => readOp('getMetadata', undefined),
      setMetadata: (metadata) => writeOp('setMetadata', { metadata }),
      getQuery: <T>(key: string) =>
        readOp<StoredResourceQuery<T> | undefined>('getQuery', undefined, { key }),
      getQueryInfo: (key: string) =>
        readOp<StoredResourceQueryInfo | undefined>('getQueryInfo', undefined, { key }),
      getQueries: (maxBytes) => readOp<StoredResourceQuery[]>('getQueries', [], { maxBytes }),
      putQuery: (entry) =>
        writeOp('putQuery', {
          entry: entry.serializedData !== undefined ? { ...entry, data: undefined } : entry,
        }),
      touchQuery: (key, accessedAt, origin) => writeOp('touchQuery', { key, accessedAt, origin }),
      deleteQuery: (key) => writeOp('deleteQuery', { key }),
      listQueries: () => readOp('listQueries', []),
      queryCohortStats: (options) =>
        readOp<ResourceStoreQueryStats>('queryCohortStats', { count: 0, bytes: 0 }, { options }),
      getRows: (key) => readOp<StoredResourceRows>('getRows', { rows: [] }, { key }),
      mergeRows: (key, merge) => writeOp('mergeRows', { key, merge }),
      hasContent: (key) => readOp('hasContent', false, { key }),
      putContentAlias: (alias, key) => writeOp('putContentAlias', { alias, key }),
      getContentByAlias: (alias) =>
        readOp<StoredResourceContent | undefined>('getContentByAlias', undefined, { alias }),
      getContent: (key) =>
        readOp<StoredResourceContent | undefined>('getContent', undefined, { key }),
      putContent: (entry) => writeOp('putContent', { entry }),
      touchContent: (key, accessedAt, origin) =>
        writeOp('touchContent', { key, accessedAt, origin }),
      retainContent: (key, accessedAt, placement) =>
        writeOp('retainContent', { key, accessedAt, placement }),
      deleteContent: (key) => writeOp('deleteContent', { key }),
      listContent: () => readOp('listContent', []),
      getAliasedArtifacts: (maxBytes) =>
        readOp<StoredResourceContent[]>('getAliasedArtifacts', [], { maxBytes }),
      byteTotals: () => readOp('byteTotals', { queries: 0, content: 0 }),
      deleteAll: () => {
        if (deleted) return Promise.resolve();
        this.sealScope(scopeId);
        // Only the worker's validated scope-deleted event may broadcast physical deletion.
        return request<void>({ operation: 'deleteAll', handle });
      },
      close: async () => {
        if (closed) return;
        closed = true;
        listeners.clear();
        this.stores.delete(handle);
        // Page teardown already terminated the whole worker. Closing a proxy
        // afterwards releases only its local ownership, with no live port to use.
        if (!this.closed) await request<void>({ operation: 'close', handle });
      },
    };
  }

  diagnostics(databaseName?: string): Promise<BrowserStoreDiagnostics> {
    return this.request({ operation: 'diagnostics', databaseName });
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.port.terminate();
  }

  close(): void {
    this.closed = true;
    this.fail(new Error('Local resource storage worker closed'));
    this.stopMessages();
    this.stopErrors();
  }
}
