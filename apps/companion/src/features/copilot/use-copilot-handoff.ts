import { useEffect, useMemo } from 'react';

import {
  companionCopilotWorkspaceKey,
  consumeCompanionCopilotDraft,
} from '../../lib/copilot-handoff';
import { useConnectionStore } from '../../store/connection';

/**
 * Consumes a one-shot opaque `handoffId` scoped to the active workspace and routes it
 * through `useCopilotController.actions.applyDraftRequest`, which uses the restore-safe
 * `draftRequest` barrier inside `useNativeConversationController`.
 */
export function useCopilotHandoffDraft({
  handoffId,
  applyDraftRequest,
}: {
  handoffId?: string;
  applyDraftRequest: (text: string) => void;
}): void {
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const workspaceKey = useMemo(
    () => companionCopilotWorkspaceKey({ profileId, gatewayUrl, principalId, authorityEpoch }),
    [authorityEpoch, gatewayUrl, principalId, profileId],
  );

  useEffect(() => {
    if (!handoffId) return;
    const queued = consumeCompanionCopilotDraft(handoffId, workspaceKey);
    if (queued) applyDraftRequest(queued);
  }, [applyDraftRequest, handoffId, workspaceKey]);
}
