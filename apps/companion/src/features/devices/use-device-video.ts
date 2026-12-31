import { useCallback, useEffect, useRef, useState } from 'react';
import type WebView from 'react-native-webview';

import type { ScreenStreamTier } from '@farmslot/protocol';

import type { GatewayClient } from '../../lib/gateway-client';
import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';
import { captureLiveSlotScreenshot } from '../../lib/slot-live-screenshot';

import { DeviceLiveSession, type DeviceLiveState } from './device-live-session';
import { nativeVideo } from './device-player';
import type { StreamTarget } from './device-stream-socket';
import { runSnapshotLoop } from './snapshot-loop';

const STARTING: DeviceLiveState = { phase: 'starting', player: 'webview', fps: 0 };
const SNAPSHOT_MAX_WIDTH = 720;

export interface DeviceSnapshot {
  uri?: string;
  /** Why the latest capture has no image; the last good image stays on screen. */
  error?: string;
}

/**
 * Live video of one device while `client` is set, then one snapshot a second if live video does
 * not work out. Clearing `client` (background, blur, offline) or unmounting stops both.
 */
export function useDeviceVideo(
  client: GatewayClient | null,
  headers: GatewayHttpAuthHeaders,
  target: StreamTarget | undefined,
  tier: ScreenStreamTier,
) {
  const slotId = target?.slotId;
  const resourceId = target?.resourceId;
  const webView = useRef<WebView<object>>(null);
  const session = useRef<DeviceLiveSession | null>(null);
  const latest = useRef({ headers, tier });
  latest.current = { headers, tier };
  const [live, setLive] = useState(STARTING);
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>({});
  const [attempt, setAttempt] = useState(0);
  // Each attempt gets its own page: it waits for that page's `ready` and for a fresh decoder.
  const pages = useRef(0);
  const [page, setPage] = useState<number | null>(null);

  useEffect(() => {
    setLive(STARTING);
    setSnapshot({});
    if (!client || !slotId || !resourceId) return;
    const attempted = new DeviceLiveSession({
      url: client.gatewayUrl,
      ...latest.current,
      authenticate: client.authenticateSocket,
      target: { slotId, resourceId },
      native: nativeVideo(),
      inject: (script) => webView.current?.injectJavaScript(script),
      onChange: setLive,
    });
    session.current = attempted;
    setPage(++pages.current);
    return () => {
      setPage(null);
      session.current = null;
      attempted.close();
    };
  }, [client, slotId, resourceId, attempt]);

  useEffect(() => session.current?.setTier(tier), [tier]);
  useEffect(() => session.current?.setHeaders(headers), [headers]);

  const snapshots = live.phase === 'snapshot';
  useEffect(() => {
    if (!snapshots || !client || !slotId || !resourceId) return;
    const stop = new AbortController();
    void runSnapshotLoop(
      () =>
        captureLiveSlotScreenshot({
          client,
          connected: client.connectionState === 'connected',
          slotId,
          resourceId,
          maxWidth: SNAPSHOT_MAX_WIDTH,
        }),
      (outcome) =>
        setSnapshot((shown) =>
          outcome.ok
            ? { uri: outcome.capture.uri }
            : { ...shown, error: outcome.unavailableReason },
        ),
      stop.signal,
    );
    return () => stop.abort();
  }, [snapshots, client, slotId, resourceId]);

  return {
    live,
    snapshot,
    webView,
    page,
    /** The frame a touch or key may name; none while the picture is changing. */
    inputFrame: live.inputSuspended ? undefined : live.painted,
    setTouching: useCallback((touching: boolean) => session.current?.setTouching(touching), []),
    onPlayerMessage: useCallback((from: number, raw: string) => {
      if (from === pages.current) session.current?.playerMessage(raw);
    }, []),
    onPlayerLost: useCallback((from: number, reason: string) => {
      if (from === pages.current) session.current?.fallBack(reason);
    }, []),
    retryLive: useCallback(() => setAttempt((count) => count + 1), []),
  };
}

export type DeviceVideo = ReturnType<typeof useDeviceVideo>;
