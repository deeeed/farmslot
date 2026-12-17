import { useMemo } from 'react';

import { type DropListResult, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { companionCopilotWorkspaceKey } from '../../lib/copilot-handoff';
import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';

/** The farm's drops, newest first; gateway notices keep it current. */
export function useDrops() {
  const access = useWorkspaceRenderAccess();
  const query = useMemo(
    () => (access === 'farm' ? resourceQuery<DropListResult>(Methods.DROP_LIST, {}) : undefined),
    [access],
  );
  return useResourceQuery(query);
}

export interface DropOpenContext {
  workspaceKey: string;
  authorityEpoch: number;
  gatewayUrl?: string;
  authHeaders?: GatewayHttpAuthHeaders;
}

/** Active workspace identity, gateway URL, and HTTP auth headers for opening drop links and artifacts. */
export function useDropOpenContext(): DropOpenContext {
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const authHeaders = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const workspaceKey = useMemo(
    () => companionCopilotWorkspaceKey({ profileId, gatewayUrl, principalId, authorityEpoch }),
    [authorityEpoch, gatewayUrl, principalId, profileId],
  );
  return { workspaceKey, authorityEpoch, gatewayUrl, authHeaders };
}
