import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useMemo, useState } from 'react';

import {
  companionCopilotWorkspaceKey,
  consumeCompanionCopilotDraft,
  prepareStoredDraftForHandoff,
} from '../../lib/copilot-handoff';
import { nativeConversationStorageKey } from '../../lib/native-conversation-storage';
import { useConnectionStore } from '../../store/connection';

export interface CopilotHandoffSessionTarget {
  sessionId?: string | null;
  executionNodeId?: string | null;
}

export function useCopilotHandoffDraft({
  handoffId,
  legacyDraft,
  nativeSession,
}: {
  handoffId?: string;
  legacyDraft?: string;
  nativeSession?: CopilotHandoffSessionTarget | null;
}): string | undefined {
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const workspaceKey = useMemo(
    () => companionCopilotWorkspaceKey({ profileId, gatewayUrl, principalId }),
    [gatewayUrl, principalId, profileId],
  );
  const [staged, setStaged] = useState<{
    id: string;
    workspaceKey: string;
    draft: string;
  } | null>(null);
  const [readyKey, setReadyKey] = useState<string | null>(null);

  const normalizedLegacy = legacyDraft?.trim() || undefined;
  const sessionId = nativeSession?.sessionId ?? undefined;
  const executionNodeId = nativeSession?.executionNodeId ?? 'local';
  const sessionStorageKey = useMemo(
    () =>
      sessionId
        ? nativeConversationStorageKey({
            profile: profileId,
            gatewayUrl,
            principalId,
            node: executionNodeId,
            sessionId,
          })
        : null,
    [executionNodeId, gatewayUrl, principalId, profileId, sessionId],
  );

  // Consume opaque handoff token scoped to the active workspace.
  useEffect(() => {
    const queued = consumeCompanionCopilotDraft(handoffId, workspaceKey);
    if (queued) {
      setStaged({ id: handoffId ?? queued, workspaceKey, draft: queued });
      setReadyKey(null);
      return;
    }
    if (normalizedLegacy) {
      setStaged({ id: `legacy:${normalizedLegacy}`, workspaceKey, draft: normalizedLegacy });
      setReadyKey(null);
      return;
    }
    setStaged((prev) => (prev && prev.workspaceKey !== workspaceKey ? null : prev));
  }, [handoffId, normalizedLegacy, workspaceKey]);

  const activeStaged = staged && staged.workspaceKey === workspaceKey ? staged : null;
  const targetReadyKey =
    activeStaged && sessionStorageKey ? `${activeStaged.id}:${sessionStorageKey}` : null;

  // Clear any empty saved draft (`draft: ""`) for this session BEFORE passing the draft
  // into NativeConversation so AsyncStorage restore cannot clobber the handoff draft.
  useEffect(() => {
    if (!activeStaged || !sessionStorageKey || !targetReadyKey) return;
    let active = true;
    void prepareStoredDraftForHandoff(AsyncStorage, sessionStorageKey)
      .catch((error: unknown) => {
        console.warn(
          '[copilot-handoff] unable to clear empty stored draft:',
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        if (active) setReadyKey(targetReadyKey);
      });
    return () => {
      active = false;
    };
  }, [activeStaged, sessionStorageKey, targetReadyKey]);

  if (!activeStaged) return undefined;
  if (targetReadyKey && readyKey !== targetReadyKey) return undefined;
  return activeStaged.draft;
}
