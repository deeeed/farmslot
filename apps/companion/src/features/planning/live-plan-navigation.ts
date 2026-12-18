import type { useRouter } from 'expo-router';
import { Linking } from 'react-native';

import {
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  type LivePlanTarget,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceCache } from '../../lib/resource-cache';
import { resolveNativePickerSessionRoute } from '../../lib/sessions-screen';

const copilotStatusQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

/** Cached Co-Pilot identity, read at tap time so navigation never starts a status read. */
function cachedCopilot(): Pick<CopilotRuntimeSession, 'nativeSession'> | null {
  return getResourceCache()?.read(copilotStatusQuery).data?.session ?? null;
}

/**
 * Opens a Live Plan / Plan graph target: sessions go to their conversation (the Co-Pilot session
 * to its tab), runs to `/run/[id]`, slots to `/slot/[id]`, graphs (and nodes) to the Plan graph segment,
 * PRs to their URL.
 */
export function openLivePlanTarget(
  router: Pick<ReturnType<typeof useRouter>, 'push'>,
  target: LivePlanTarget,
  onError: (cause: unknown) => void,
): void {
  switch (target.kind) {
    case 'session':
      router.push(
        resolveNativePickerSessionRoute(
          { id: target.sessionId, executionNodeId: target.executionNodeId },
          { copilot: cachedCopilot() },
        ),
      );
      return;
    case 'run':
      router.push({ pathname: '/run/[id]', params: { id: target.runId } });
      return;
    case 'slot':
      router.push({ pathname: '/slot/[id]', params: { id: target.slotId } });
      return;
    case 'graph':
      router.push({
        pathname: '/(tabs)/plan',
        params: {
          tab: 'graph',
          graph: target.graphId,
          ...(target.nodeId ? { node: target.nodeId } : {}),
        },
      });
      return;
    case 'pr':
      // The PR lives on its forge; a failed hand-off is reported to the caller's error banner.
      void Linking.openURL(target.url).catch(onError);
      return;
  }
}
