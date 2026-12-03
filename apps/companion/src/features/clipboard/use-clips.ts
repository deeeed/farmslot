import { useMemo } from 'react';

import { type ClipListResult, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { companionCopilotWorkspaceKey } from '../../lib/copilot-handoff';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';

/** The farm's clips, newest first; gateway notices keep it current. */
export function useClips() {
  const access = useWorkspaceRenderAccess();
  const query = useMemo(
    () => (access === 'farm' ? resourceQuery<ClipListResult>(Methods.CLIP_LIST, {}) : undefined),
    [access],
  );
  return useResourceQuery(query);
}

/** Active workspace identity and authority epoch used to scope queued draft handoffs from clip links. */
export function useClipOpenContext(): { workspaceKey: string; authorityEpoch: number } {
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const workspaceKey = useMemo(
    () => companionCopilotWorkspaceKey({ profileId, gatewayUrl, principalId, authorityEpoch }),
    [authorityEpoch, gatewayUrl, principalId, profileId],
  );
  return { workspaceKey, authorityEpoch };
}
