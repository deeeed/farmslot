import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  Events,
  Methods,
  type NativeSessionInfo,
  type NativeSessionQuotaStop,
  type NativeSessionWatch,
  type NativeSessionWatchesChangedPayload,
  type NativeSessionWatchListResult,
} from '@farmslot/protocol';
import { nativeQuotaReadKey } from '@farmslot/protocol/native-session-models';

import { gateway } from '../../../gateway-client.js';
import type { NativeSessionApi } from '../native-workspace.js';

export interface NativeSessionWatchesHost extends ReactiveControllerHost {
  api: NativeSessionApi;
  session?: NativeSessionInfo;
  connected: boolean;
}

const UNSUPPORTED_CODES = new Set(['METHOD_NOT_FOUND', 'UNKNOWN_METHOD']);

/** A gateway that predates session watches rejects the read; that means no watches, not a fault. */
function isUnsupportedWatchRead(error: unknown): boolean {
  const code = error instanceof Error ? Reflect.get(error, 'code') : undefined;
  if (typeof code === 'string' && UNSUPPORTED_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /unknown method|method not found/i.test(message);
}

function watchTargetKey(host: NativeSessionWatchesHost): string {
  const session = host.session;
  return host.connected && session ? `${session.executionNodeId}\u0000${session.id}` : '';
}

/**
 * Sole owner of the selected session's active watches. Lists once per session (and reconnect),
 * then again only on `native.session.watches.changed` for that session; it never polls.
 */
export class NativeSessionWatchesController implements ReactiveController {
  watches: readonly NativeSessionWatch[] = [];
  /** Read failure other than an older gateway; shown in the Activity drawer, never as a banner. */
  error = '';
  /** Set while the chat's last turn failed on a spent account. */
  quotaStop?: NativeSessionQuotaStop;
  private key = '';
  private quotaKey = '';
  private sequence = 0;
  private stopEvents?: () => void;

  constructor(private readonly host: NativeSessionWatchesHost) {
    host.addController(this);
  }

  hostConnected(): void {
    this.stopEvents = gateway.subscribe<NativeSessionWatchesChangedPayload>(
      Events.NATIVE_SESSION_WATCHES_CHANGED,
      (payload) => {
        const session = this.host.session;
        if (
          session &&
          payload?.sessionId === session.id &&
          payload.executionNodeId === session.executionNodeId
        ) {
          void this.refresh();
        }
      },
    );
  }

  hostDisconnected(): void {
    this.stopEvents?.();
    this.stopEvents = undefined;
    this.key = '';
    this.quotaKey = '';
    this.sequence++;
  }

  hostUpdated(): void {
    const key = watchTargetKey(this.host);
    const quotaKey = key && nativeQuotaReadKey(this.host.session);
    const sameTarget = key === this.key;
    if (sameTarget && quotaKey === this.quotaKey) return;
    this.key = key;
    this.quotaKey = quotaKey;
    if (!sameTarget || !quotaKey) this.quotaStop = undefined;
    if (!sameTarget && (this.watches.length || this.error)) {
      this.watches = [];
      this.error = '';
      this.host.requestUpdate();
    }
    if (key) void this.refresh();
  }

  async refresh(): Promise<void> {
    const session = this.host.session;
    if (!session || !this.key) return;
    const sequence = ++this.sequence;
    let watches: readonly NativeSessionWatch[] = [];
    let error = '';
    let quotaStop: NativeSessionQuotaStop | undefined;
    try {
      const result = await this.host.api.request<NativeSessionWatchListResult>(
        Methods.NATIVE_SESSION_WATCH_LIST,
        {
          sessionId: session.id,
          executionNodeId: session.executionNodeId,
          ...(this.quotaKey ? { includeQuota: true } : {}),
        },
      );
      watches = result?.watches ?? [];
      quotaStop = result?.quotaStop;
    } catch (cause) {
      if (!isUnsupportedWatchRead(cause)) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
    }
    if (sequence !== this.sequence) return;
    this.watches = watches;
    this.quotaStop = quotaStop;
    this.error = error;
    this.host.requestUpdate();
  }

  /** Asks the gateway to resume the chat once its account's limit resets. */
  async resumeAtReset(failedCommandId: string): Promise<void> {
    const session = this.host.session;
    if (!session) return;
    await this.host.api.request(Methods.NATIVE_SESSION_WATCH_CREATE, {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      watch: { kind: 'quota', failedCommandId },
    });
    await this.refresh();
  }

  /**
   * Cancels one watch, then re-lists. A failed cancel leaves the list unchanged and keeps its
   * error visible; a re-list would clear it while the watch stays active.
   */
  async cancel(watchId: string): Promise<void> {
    try {
      await this.host.api.request(Methods.NATIVE_SESSION_WATCH_CANCEL, { watchId });
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : String(cause);
      this.host.requestUpdate();
      return;
    }
    await this.refresh();
  }
}
