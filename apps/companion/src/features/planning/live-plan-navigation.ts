import type { useRouter } from 'expo-router';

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
 * to its tab), runs to `/run/[id]`, slots to `/slot/[id]`, graphs to the Plan graph segment.
 */
export function openLivePlanTarget(
  router: Pick<ReturnType<typeof useRouter>, 'push'>,
  target: LivePlanTarget,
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
      router.push({ pathname: '/(tabs)/plan', params: { tab: 'graph', graph: target.graphId } });
      return;
  }
}
