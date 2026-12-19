import { normalizeResourceStoreScope, type ResourceStoreScope } from './client-cache/store.js';
import type { SelfPrincipalSummary } from './rpc/principal.js';
import {
  applyOperatorListChange,
  type OperatorListChange,
  operatorListChange,
  type OperatorListSpec,
  parseOperatorListRecord,
} from './operator-lists.js';

export interface OperatorListConnection<E> {
  /** Names this connection and identity; a new key means the record must be read again. */
  key: string;
  principal: Pick<SelfPrincipalSummary, 'id' | 'generation'>;
  get(): Promise<unknown>;
  set(change: OperatorListChange<E>): Promise<unknown>;
}

/**
 * Whether the device's rendered scope already names this connection's gateway and identity. It can
 * lag behind a sign-in, and every solo gateway has the same `local-admin`.
 */
export function rendersConnection(
  scope: ResourceStoreScope | undefined,
  gatewayUrl: string,
  principal: OperatorListConnection<unknown>['principal'],
): boolean {
  return (
    scope !== undefined &&
    scope.gatewayUrl === normalizeResourceStoreScope({ gatewayUrl }).gatewayUrl &&
    (scope.principalId === undefined ||
      (scope.principalId === principal.id &&
        (scope.principalGeneration ?? 0) === (principal.generation ?? 0)))
  );
}

/** The device's copy of the signed-in identity's list. */
export interface OperatorListCopy<E> {
  /** What the device shows, including edits the gateway has not confirmed. */
  entries: E[];
  /** The gateway record `entries` started from; undefined before the first sync. */
  base?: E[];
}

export interface OperatorListClientHost<E> {
  /** The signed-in connection, or undefined while offline or on a gateway without this feature. */
  connection(): OperatorListConnection<E> | undefined;
  copy(): OperatorListCopy<E>;
  /** Show and keep both lists together; throws when the device cannot keep them. */
  store(copy: Required<OperatorListCopy<E>>): void;
  /** Why syncing stopped, or empty once it works again. The device's copy stays in use. */
  report(error: string): void;
}

/**
 * Keeps one device's copy of a personal list equal to the gateway's. Edits change the copy first and
 * are sent as the difference from the last gateway record, so edits made offline or while another
 * device writes are merged per entry. Command Center and Companion share it.
 */
export class OperatorListClient<E> {
  private syncedKey = '';
  private readKey = '';
  private runningKey = '';
  private error = '';

  constructor(
    private readonly spec: OperatorListSpec<E>,
    private readonly host: OperatorListClientHost<E>,
  ) {}

  /** The connection or identity may have changed; reads once per connection and identity. */
  async sync(): Promise<void> {
    const key = this.host.connection()?.key;
    if (key === undefined || key === this.syncedKey) return;
    this.syncedKey = key;
    await this.push();
  }

  /** The device's copy was edited. Also retries after a failure. */
  async push(): Promise<void> {
    const connection = this.host.connection();
    if (!connection || this.runningKey === connection.key) return;
    const { key } = connection;
    this.runningKey = key;
    let error = '';
    try {
      await this.exchange(connection);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (this.runningKey === key) this.runningKey = '';
    }
    this.settle(key, error);
  }

  /** An `updated` event. Before the first read the reply to that read is newer. */
  receive(payload: unknown): void {
    const connection = this.host.connection();
    if (!connection) return;
    if (this.error) {
      // The last exchange failed, so this event alone may not be enough to catch up.
      this.readKey = '';
      void this.push();
      return;
    }
    if (this.readKey !== connection.key) return;
    try {
      const entries = this.accept(connection, payload);
      const { base } = this.host.copy();
      if (entries && base) this.show(entries, base);
    } catch (cause) {
      this.settle(connection.key, cause instanceof Error ? cause.message : String(cause));
    }
  }

  private settle(key: string, error: string): void {
    // A failure on a connection that was since replaced says nothing about the current one.
    if (!this.live(key) || this.error === error) return;
    this.error = error;
    this.host.report(error);
  }

  private live(key: string): boolean {
    return this.host.connection()?.key === key;
  }

  private async exchange(connection: OperatorListConnection<E>): Promise<void> {
    if (this.readKey !== connection.key) {
      const saved = this.accept(connection, await connection.get());
      if (!saved) return;
      const { entries: own, base } = this.host.copy();
      let record: E[] | undefined = saved;
      if (!base) {
        const entries = this.spec.handOver(own, saved);
        if (entries.length > 0)
          record = this.accept(connection, await connection.set({ entries, onlyIfUnset: true }));
      }
      if (!record) return;
      this.show(record, base ?? own);
      this.readKey = connection.key;
    }
    for (;;) {
      const { entries: sent, base } = this.host.copy();
      const change = base && operatorListChange(this.spec, base, sent);
      if (!change) return;
      const record = this.accept(connection, await connection.set(change));
      if (!record) return;
      this.show(record, sent);
    }
  }

  /** Shows a gateway record with the edits made to the copy since it equalled `from` on top. */
  private show(record: E[], from: readonly E[]): void {
    const edits = operatorListChange(this.spec, from, this.host.copy().entries);
    const entries = edits ? applyOperatorListChange(this.spec, record, edits) : record;
    // Storing a list that is too long would drop an edit the gateway never got.
    if (!this.spec.fits(entries)) throw new Error('Too many entries. Remove some to sync again.');
    this.host.store({ base: record, entries });
  }

  /** The record's entries, unless this client is no longer on that connection and identity. */
  private accept(connection: OperatorListConnection<E>, payload: unknown): E[] | undefined {
    const record = parseOperatorListRecord(this.spec, payload);
    if (!record) throw new Error('The gateway returned an invalid list.');
    return this.live(connection.key) &&
      connection.principal.id === record.principalId &&
      (connection.principal.generation ?? 0) === record.principalGeneration
      ? record.entries
      : undefined;
  }
}
