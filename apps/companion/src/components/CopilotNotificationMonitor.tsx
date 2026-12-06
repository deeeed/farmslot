import { usePathname } from 'expo-router';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { type CopilotStatusResult, Methods } from '@farmslot/protocol';
import { observeNativeConversation, resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../hooks/useResourceQuery';
import {
  CompanionCopilotAlertTracker,
  shouldNotifyCopilotForAppContext,
} from '../lib/copilot-notification-monitor';
import { notifyCopilotReply } from '../lib/notifications';
import {
  getResourceCache,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../lib/resource-cache';
import { useConnectionStore } from '../store/connection';

const copilotStatusQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

/**
 * Observes the singleton Co-Pilot native conversation while connected to a farm
 * and schedules local reply/card notifications when the app is backgrounded or
 * viewing another tab.
 */
export function CopilotNotificationMonitor() {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const trackerRef = useRef<CompanionCopilotAlertTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = new CompanionCopilotAlertTracker();
  }

  const cache = useSyncExternalStore(subscribeResourceCache, getResourceCache, getResourceCache);
  const workspaceKey = useSyncExternalStore(
    subscribeResourceCache,
    getResourceWorkspaceKey,
    getResourceWorkspaceKey,
  );

  const statusState = useResourceQuery(copilotStatusQuery);
  const target = statusState.data?.session?.nativeSession;
  const sessionId = target?.sessionId;
  const executionNodeId = target?.executionNodeId;

  useEffect(() => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    tracker.reset();

    if (!cache || !sessionId) return;

    const sessionTarget = {
      sessionId,
      ...(executionNodeId ? { executionNodeId } : {}),
    };

    const stop = observeNativeConversation(cache, sessionTarget, (convState) => {
      if (!convState.data) return;
      const alerts = tracker.observe(convState.data, convState.status === 'ready');
      if (alerts.length === 0) return;
      if (
        !shouldNotifyCopilotForAppContext({
          appState: AppState.currentState ?? 'unknown',
          pathname: pathnameRef.current,
        })
      ) {
        return;
      }
      for (const alert of alerts) {
        void notifyCopilotReply({
          title: alert.title,
          body: alert.body,
          sessionId: alert.sessionId,
          eventId: alert.id,
          route: '/(tabs)/copilot',
        }).catch((error: unknown) => {
          useConnectionStore.setState({
            lastSyncError: `Co-Pilot notification failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        });
      }
    });

    return () => {
      stop();
      tracker.reset();
    };
  }, [cache, workspaceKey, sessionId, executionNodeId]);

  return null;
}
