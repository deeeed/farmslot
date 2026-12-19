import { useCallback, useEffect, useState } from 'react';

import {
  Events,
  Methods,
  type NativeSessionInfo,
  type NativeSessionWatch,
  type NativeSessionWatchCancelParams,
  type NativeSessionWatchCancelResult,
  type NativeSessionWatchListParams,
  type NativeSessionWatchListResult,
} from '@farmslot/protocol';

import type { GatewayClient } from './native-conversation-controller.types';

const NO_WATCHES: readonly NativeSessionWatch[] = [];

const UNSUPPORTED_CODES = new Set(['METHOD_NOT_FOUND', 'UNKNOWN_METHOD']);

export interface NativeSessionWatchesModel {
  /** Watches for the open session; empty offline or on a gateway without watch support. */
  watches: readonly NativeSessionWatch[];
  error: string;
  cancellingId: string | null;
  cancel: (watchId: string) => void;
}

function errorCode(error: unknown): string {
  return error && typeof error === 'object' ? String(Reflect.get(error, 'code')) : '';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function changedFor(payload: unknown, sessionId: string, executionNodeId: string): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return (
    Reflect.get(payload, 'sessionId') === sessionId &&
    Reflect.get(payload, 'executionNodeId') === executionNodeId
  );
}

/**
 * Gateway-owned wake watches for one native session: listed once per connection and re-listed on
 * `native.session.watches.changed`, never polled.
 */
export function useNativeSessionWatches(
  client: GatewayClient,
  connected: boolean,
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'> | undefined,
): NativeSessionWatchesModel {
  const sessionId = session?.id;
  const nodeId = session?.executionNodeId;
  const scope = sessionId && nodeId ? `${nodeId}:${sessionId}` : '';
  const [listed, setListed] = useState({ scope: '', watches: NO_WATCHES, error: '' });
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  useEffect(() => {
    if (!client || !connected || !sessionId || !nodeId) return;
    const listScope = `${nodeId}:${sessionId}`;
    let live = true;
    let latest = 0;
    const load = () => {
      const request = ++latest;
      const params: NativeSessionWatchListParams = { sessionId, executionNodeId: nodeId };
      client.request<NativeSessionWatchListResult>(Methods.NATIVE_SESSION_WATCH_LIST, params).then(
        (result) => {
          if (live && request === latest)
            setListed({ scope: listScope, watches: result.watches, error: '' });
        },
        (error: unknown) => {
          if (!live || request !== latest) return;
          // A gateway that predates session watches has none to show; that is not a failure.
          const unsupported = UNSUPPORTED_CODES.has(errorCode(error));
          setListed({
            scope: listScope,
            watches: NO_WATCHES,
            error: unsupported ? '' : `Watches unavailable: ${messageOf(error)}`,
          });
        },
      );
    };
    load();
    const unsubscribe = client.subscribe(Events.NATIVE_SESSION_WATCHES_CHANGED, (payload) => {
      if (changedFor(payload, sessionId, nodeId)) load();
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [client, connected, sessionId, nodeId]);

  const cancel = useCallback(
    (watchId: string) => {
      if (!client) return;
      setCancellingId(watchId);
      const params: NativeSessionWatchCancelParams = { watchId };
      client
        .request<NativeSessionWatchCancelResult>(Methods.NATIVE_SESSION_WATCH_CANCEL, params)
        .then(
          ({ watch }) =>
            setListed((prev) => ({
              ...prev,
              watches: prev.watches.map((entry) => (entry.id === watch.id ? watch : entry)),
              error: '',
            })),
          (error: unknown) =>
            setListed((prev) => ({ ...prev, error: `Cancel failed: ${messageOf(error)}` })),
        )
        .finally(() => setCancellingId(null));
    },
    [client],
  );

  const current = connected && listed.scope === scope && scope !== '';
  return {
    watches: current ? listed.watches : NO_WATCHES,
    error: current ? listed.error : '',
    cancellingId,
    cancel,
  };
}
