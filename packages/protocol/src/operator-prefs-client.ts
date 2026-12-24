import type { SelfPrincipalSummary } from './rpc/principal.js';
import {
  isOperatorPrefChange,
  type OperatorPrefChange,
  type OperatorPrefsRecord,
  type OperatorPrefsSetParams,
  operatorPrefUpdate,
  type OperatorUiPreferences,
  parseOperatorPrefsRecord,
} from './operator-prefs.js';

export interface OperatorPrefsConnection {
  /** Names this connection and identity; a new key means the record must be read again. */
  key: string;
  principal: Pick<SelfPrincipalSummary, 'id' | 'generation'>;
  get(): Promise<unknown>;
  set(params: OperatorPrefsSetParams): Promise<unknown>;
}

export interface OperatorPrefsClientHost {
  /** The signed-in connection, or undefined while offline or on a gateway without this feature. */
  connection(): OperatorPrefsConnection | undefined;
  /** Choices this device saved before the gateway kept them; empty once they were handed over. */
  unsynced(): Partial<OperatorUiPreferences>;
  current(): OperatorUiPreferences;
  /** Show the gateway's record and keep it as the offline copy. */
  store(preferences: OperatorUiPreferences): void;
  /** Re-render: `syncError` changed. */
  changed(): void;
}

/** What a `client-setting` card shows; `undo` is offered only while the applied value still holds. */
export type ClientSettingState = 'proposed' | 'applied' | 'already-set';

/**
 * Keeps one client's personal preferences equal to the gateway record of the identity it is signed
 * in as. Command Center and Companion share it and supply their own connection and storage.
 */
export class OperatorPrefsClient {
  /** What Undo restores, per applied card. It belongs to the identity that applied it. */
  private readonly undoByCard = new Map<string, { owner: string; previous: OperatorPrefChange }>();

  private syncedKey = '';
  private syncing: Promise<void> = Promise.resolve();
  /** Why the last sync failed; the client then shows its own copy. */
  syncError = '';

  constructor(private readonly host: OperatorPrefsClientHost) {}

  /**
   * Hydrates once per connection and identity, however often a surface asks. Every caller waits
   * for that one read, so afterwards the shown preferences are the gateway's, or `syncError` is set.
   */
  sync(): Promise<void> {
    const key = this.host.connection()?.key;
    if (key !== undefined && key !== this.syncedKey) {
      this.syncedKey = key;
      this.syncing = this.syncAs(key);
    }
    return this.syncing;
  }

  private async syncAs(key: string): Promise<void> {
    let error = '';
    try {
      await this.hydrate();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    // A reply on a connection that was since replaced says nothing about the current one.
    if (this.syncedKey !== key || this.syncError === error) return;
    this.syncError = error;
    this.host.changed();
  }

  /** Read the record, first handing over the device's own choices for settings never saved there. */
  async hydrate(): Promise<void> {
    const connection = this.host.connection();
    if (!connection) return;
    const stored = this.accept(await connection.get());
    if (!stored) return;
    const preferences = Object.fromEntries(
      Object.entries(this.host.unsynced()).filter(
        ([key]) => !stored.configured.some((configured) => configured === key),
      ),
    );
    if (Object.keys(preferences).length === 0) return this.show(stored);
    const merged = this.accept(await connection.set({ preferences, onlyIfUnset: true }));
    if (merged) this.show(merged);
  }

  /** An `operator.prefs.updated` event. */
  receive(payload: unknown): void {
    const record = this.accept(payload);
    if (record) this.show(record);
  }

  save(preferences: Partial<OperatorUiPreferences>): Promise<void> {
    return this.change({ preferences });
  }

  async change(params: OperatorPrefsSetParams): Promise<void> {
    const connection = this.host.connection();
    if (!connection) throw new Error('Connect to the gateway to change this setting.');
    const record = this.accept(await connection.set(params));
    if (!record) throw new Error('The signed-in account changed. Check the setting and try again.');
    this.show(record);
  }

  cardState(cardKey: string, change: OperatorPrefChange): ClientSettingState {
    if (this.host.current()[change.setting] !== change.value) return 'proposed';
    return this.undoFor(cardKey) ? 'applied' : 'already-set';
  }

  async applyCard(cardKey: string, change: OperatorPrefChange): Promise<void> {
    // Undo restores the saved value, not this device's possibly older copy.
    await this.hydrate();
    const owner = this.owner();
    const previous = currentChange(this.host.current(), change);
    await this.save(operatorPrefUpdate(change));
    if (owner) this.undoByCard.set(cardKey, { owner, previous });
  }

  async undoCard(cardKey: string): Promise<void> {
    const previous = this.undoFor(cardKey);
    if (!previous) throw new Error('This change can no longer be undone here.');
    await this.save(operatorPrefUpdate(previous));
    this.undoByCard.delete(cardKey);
  }

  /** A record from the gateway also ends an earlier sync failure. */
  private show(record: OperatorPrefsRecord): void {
    this.syncError = '';
    this.host.store(record.preferences);
  }

  private undoFor(cardKey: string): OperatorPrefChange | undefined {
    const undo = this.undoByCard.get(cardKey);
    return undo && undo.owner === this.owner() ? undo.previous : undefined;
  }

  private owner(): string | undefined {
    const principal = this.host.connection()?.principal;
    return principal && JSON.stringify([principal.id, principal.generation ?? 0]);
  }

  /** The record, unless it belongs to an identity this client is no longer signed in as. */
  private accept(payload: unknown): OperatorPrefsRecord | undefined {
    const record = parseOperatorPrefsRecord(payload);
    if (!record) throw new Error('The gateway returned invalid preferences.');
    const principal = this.host.connection()?.principal;
    return principal?.id === record.principalId &&
      (principal.generation ?? 0) === record.principalGeneration
      ? record
      : undefined;
  }
}

function currentChange(
  preferences: OperatorUiPreferences,
  { setting }: OperatorPrefChange,
): OperatorPrefChange {
  const current = { setting, value: preferences[setting] };
  if (!isOperatorPrefChange(current)) throw new Error(`Invalid saved value for ${setting}`);
  return current;
}
