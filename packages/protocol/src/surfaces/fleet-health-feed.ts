// The one live copy of fleet health a client keeps: read on connect, replaced by each
// `fleet.health.updated`. Command Center and Companion supply their own gateway connection.
import {
  FLEET_HEALTH_REFRESH_TIMEOUT_MS,
  FLEET_HEALTH_UPDATED,
  type FleetHealthGetResult,
  type FleetHealthRefreshParams,
  type FleetHealthRefreshResult,
  type FleetHealthSnapshot,
  type FleetHealthUpdatedPayload,
} from '../rpc/fleet-health.js';

export interface FleetHealthConnection {
  /** `fleet.health.get`. */
  get(): Promise<FleetHealthGetResult>;
  /** `fleet.health.refresh`, allowed `timeoutMs` because it runs the checks. */
  refresh(params: FleetHealthRefreshParams, timeoutMs: number): Promise<FleetHealthRefreshResult>;
  onUpdated(event: string, listener: (payload: FleetHealthUpdatedPayload) => void): () => void;
  isConnected(): boolean;
  /** Called on every change of the connection, including to a new gateway. */
  onConnectionChange(listener: () => void): () => void;
}

export interface FleetHealthFeedState {
  snapshot?: FleetHealthSnapshot;
  connected: boolean;
  /** A `fleet.health.refresh` this client asked for is running. */
  refreshing: boolean;
  /** Why the last read or refresh failed. */
  error: string;
}

/** How often an open health view re-reads the cached snapshot, whose times move without events. */
const REREAD_MS = 60_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class FleetHealthFeed {
  private current: FleetHealthFeedState = { connected: false, refreshing: false, error: '' };
  private readonly listeners = new Set<() => void>();
  private detach: (() => void) | undefined;
  /** Advances with each connection change, so an answer from an earlier one is dropped. */
  private generation = 0;

  constructor(private readonly connection: FleetHealthConnection) {}

  /** The same object until something changed. */
  readonly state = (): FleetHealthFeedState => this.current;

  /** Follows the gateway while anyone listens. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.detach) this.attach();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.detach?.();
      this.detach = undefined;
      this.generation += 1;
    };
  };

  /**
   * `subscribe` for a view that shows uptimes and check times: events only report changes, so an
   * uneventful fleet would otherwise look unchecked. Reads the gateway's cache, never runs a check.
   */
  readonly follow = (listener: () => void): (() => void) => {
    const stop = this.subscribe(listener);
    const timer = setInterval(() => {
      if (this.current.connected) void this.load(this.generation, true);
    }, REREAD_MS);
    return () => {
      clearInterval(timer);
      stop();
    };
  };

  async refresh(params: FleetHealthRefreshParams = { tier: 'parity' }): Promise<void> {
    if (this.current.refreshing) return;
    const generation = this.generation;
    this.patch({ refreshing: true, error: '' });
    try {
      const { snapshot } = await this.connection.refresh(params, FLEET_HEALTH_REFRESH_TIMEOUT_MS);
      if (generation === this.generation) this.accept(snapshot);
    } catch (error) {
      if (generation === this.generation) this.patch({ error: message(error) });
    } finally {
      this.patch({ refreshing: false });
    }
  }

  private attach(): void {
    const stops = [
      this.connection.onUpdated(FLEET_HEALTH_UPDATED, ({ snapshot }) => this.accept(snapshot)),
      this.connection.onConnectionChange(() => this.connectionChanged()),
    ];
    this.detach = () => stops.forEach((stop) => stop());
    this.connectionChanged();
  }

  private connectionChanged(): void {
    this.generation += 1;
    const connected = this.connection.isConnected();
    this.patch({ connected });
    if (connected) void this.load(this.generation);
  }

  private async load(generation: number, reread = false): Promise<void> {
    try {
      const { snapshot } = await this.connection.get();
      if (generation !== this.generation) return;
      this.accept(snapshot);
      if (!reread) this.patch({ error: '' });
    } catch (error) {
      // The connection may lead to another gateway now: what an earlier one said is not its answer.
      if (generation === this.generation)
        this.patch({ ...(reread ? {} : { snapshot: undefined }), error: message(error) });
    }
  }

  /** A reply can arrive after a newer event from the same gateway process. */
  private accept(snapshot: FleetHealthSnapshot): void {
    const held = this.current.snapshot;
    if (held && held.epoch === snapshot.epoch && held.revision > snapshot.revision) return;
    this.patch({ snapshot });
  }

  private patch(change: Partial<FleetHealthFeedState>): void {
    this.current = { ...this.current, ...change };
    for (const listener of this.listeners) listener();
  }
}
