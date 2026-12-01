import { useEffect, useMemo, useRef } from 'react';

import {
  companionCopilotWorkspaceKey,
  consumeCompanionCopilotDraft,
} from '../../lib/copilot-handoff';
import { useConnectionStore } from '../../store/connection';

/**
 * Consumes a one-shot opaque `handoffId` scoped to the active workspace (or a legacy `draft`
 * route param once per distinct value) and routes it through `applyDraftRequest` with
 * `preserveExisting: true`, using the restore-safe `draftRequest` barrier inside
 * `useNativeConversationController`.
 */
export function useCopilotHandoffDraft({
  handoffId,
  legacyDraft,
  applyDraftRequest,
}: {
  handoffId?: string;
  legacyDraft?: string;
  applyDraftRequest: (text: string, options?: { preserveExisting?: boolean }) => void;
}): void {
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const workspaceKey = useMemo(
    () => companionCopilotWorkspaceKey({ profileId, gatewayUrl, principalId, authorityEpoch }),
    [authorityEpoch, gatewayUrl, principalId, profileId],
  );
  const lastAppliedLegacyRef = useRef<{ workspaceKey: string; draft: string } | null>(null);

  useEffect(() => {
    if (handoffId) {
      const queued = consumeCompanionCopilotDraft(handoffId, workspaceKey);
      if (queued) {
        applyDraftRequest(queued, { preserveExisting: true });
        return;
      }
    }
    const normalizedLegacy = legacyDraft?.trim();
    if (!normalizedLegacy) return;
    const prev = lastAppliedLegacyRef.current;
    if (prev && prev.workspaceKey === workspaceKey && prev.draft === normalizedLegacy) return;
    lastAppliedLegacyRef.current = { workspaceKey, draft: normalizedLegacy };
    applyDraftRequest(normalizedLegacy, { preserveExisting: true });
  }, [applyDraftRequest, handoffId, legacyDraft, workspaceKey]);
}
