import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type CopilotConfigureParams,
  type CopilotConfigureResult,
  type CopilotStatusResult,
  type CopilotUnavailablePolicy,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { currentFarmConnection } from '../../lib/connection-authority';
import {
  buildLocalSparksPresetParams,
  buildSafetyTierParams,
  buildToggleAutostartParams,
  buildUnavailablePolicyParams,
  copilotAlwaysOnState,
  type CopilotAutostartSafetyTier,
} from '../../lib/copilot-always-on';
import { pruneCompanionCopilotDraftsForAuthority } from '../../lib/copilot-handoff';
import {
  buildCompanionCopilotOpsDock,
  buildOpsDockAskPrompt,
  clearCompanionCopilotDraft,
  type CompanionOpsDockDecisionItem,
  type CompanionOpsDockRunItem,
  queueCompanionCopilotDraft,
} from '../../lib/copilot-ops-dock';
import { nativeActiveRunsQuery } from '../../lib/gateway-run-sync';
import { getResourceCache } from '../../lib/resource-cache';
import { heldDataUsable, savedForDisplay, visibleReadError } from '../../lib/resource-read-status';
import {
  clearCopilotShares,
  peekCopilotShares,
  pruneCopilotSharesForAuthority,
  subscribeCopilotShareQueue,
} from '../../lib/share-intake';
import { deleteLocalTempFile } from '../../lib/share-intake-fs';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useDecisionStore } from '../../store/decisions';
import { useHeldConnection } from '../../store/held-connection';

import { copilotLiveStatusPill } from './copilot-status';

const runtimeQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

/** One-line summary of shares waiting for Co-Pilot, or why they could not be attached. */
function pendingShareSummaryText(queued: ReturnType<typeof peekCopilotShares>): string {
  if (queued.length === 0) return '';
  const fileCount = queued.reduce((sum, entry) => sum + entry.files.length, 0);
  const hasText = queued.some((entry) => Boolean(entry.text?.trim()));
  const parts: string[] = [];
  if (fileCount > 0) parts.push(`${fileCount} ${fileCount === 1 ? 'file' : 'files'}`);
  if (hasText) parts.push('text');
  if (parts.length > 0) {
    return `Shared ${parts.join(' and ')} ready once Co-Pilot is running.`;
  }
  const rejectedReason = queued.find((entry) => entry.skippedReason)?.skippedReason;
  if (rejectedReason) return rejectedReason;
  const skippedTotal = queued.reduce((sum, entry) => sum + (entry.skippedCount ?? 0), 0);
  return skippedTotal > 0 ? `${skippedTotal} shared file(s) could not be attached.` : '';
}

export function useCopilotController(enabled = true) {
  // Connected, or within a short reconnect: the saved status renders and acts silently.
  const connected = useHeldConnection();
  const renderAccess = useWorkspaceRenderAccess();
  const authorityEpoch = useConnectionStore((store) => store.authorityEpoch);
  const observeFarm = enabled && renderAccess === 'farm';
  const activeRunsState = useResourceQuery(observeFarm ? nativeActiveRunsQuery : undefined);
  const activeRuns = activeRunsState.data?.runs;
  const decisions = useDecisionStore((store) => store.decisions);
  const state = useResourceQuery(observeFarm ? runtimeQuery : undefined);
  const [saving, setSaving] = useState(false);
  const [configError, setConfigError] = useState('');
  const [controlsOpen, setControlsOpen] = useState(false);
  const [opsDockOpen, setOpsDockOpen] = useState(false);
  const [draftRequest, setDraftRequest] = useState<
    { text: string; seq: number; preserveExisting?: boolean } | undefined
  >(undefined);
  const [shareQueueVersion, setShareQueueVersion] = useState(0);
  const draftSeqRef = useRef(0);
  const pendingRef = useRef<symbol | null>(null);
  const prevAuthorityEpochRef = useRef(authorityEpoch);

  useEffect(() => subscribeCopilotShareQueue(() => setShareQueueVersion((v) => v + 1)), []);

  useEffect(() => {
    pruneCompanionCopilotDraftsForAuthority(authorityEpoch);
    pruneCopilotSharesForAuthority(authorityEpoch, deleteLocalTempFile);
    if (prevAuthorityEpochRef.current === authorityEpoch) return;
    prevAuthorityEpochRef.current = authorityEpoch;
    pendingRef.current = null;
    setSaving(false);
    setConfigError('');
    setOpsDockOpen(false);
    setDraftRequest(undefined);
    clearCompanionCopilotDraft();
  }, [authorityEpoch]);

  const runtime = state.data?.session ?? null;
  const refresh = useCallback(async () => {
    if (!state.error || useConnectionStore.getState().status !== 'connected') return;
    if (useConnectionStore.getState().workspaceAccess !== 'farm') return;
    await getResourceCache()?.retry(runtimeQuery);
  }, [state.error]);

  const configure = useCallback(async (params: CopilotConfigureParams) => {
    const store = useConnectionStore.getState();
    const client = store.client;
    if (!client) {
      setConfigError('Connect to the farm before updating Co-Pilot settings.');
      return;
    }
    const owns = currentFarmConnection(client, () => useConnectionStore.getState());
    if (!owns()) {
      setConfigError('Connect to the farm before updating Co-Pilot settings.');
      return;
    }
    const ticket = Symbol();
    pendingRef.current = ticket;
    setSaving(true);
    setConfigError('');
    try {
      await client.request<CopilotConfigureResult>(Methods.COPILOT_CONFIGURE, params);
      if (!owns()) return;
      await getResourceCache()?.retry(runtimeQuery);
    } catch (error) {
      if (owns()) {
        setConfigError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (pendingRef.current === ticket) {
        pendingRef.current = null;
        setSaving(false);
      }
    }
  }, []);

  const setAutostart = useCallback(
    (enabled: boolean) => void configure(buildToggleAutostartParams(runtime, enabled)),
    [configure, runtime],
  );
  const applyLocalSparksPreset = useCallback(
    () => void configure(buildLocalSparksPresetParams()),
    [configure],
  );
  const setSafetyTier = useCallback(
    (tier: CopilotAutostartSafetyTier) => void configure(buildSafetyTierParams(tier)),
    [configure],
  );
  const setUnavailablePolicy = useCallback(
    (policy: CopilotUnavailablePolicy) =>
      void configure(buildUnavailablePolicyParams(runtime, policy)),
    [configure, runtime],
  );
  const savePersona = useCallback(
    (update: Pick<CopilotConfigureParams, 'displayName' | 'pinnedSkills'>) =>
      void configure(update),
    [configure],
  );
  const toggleControls = useCallback(() => {
    setControlsOpen((open) => !open);
  }, []);
  const toggleOpsDock = useCallback(() => {
    setOpsDockOpen((open) => !open);
  }, []);
  const applyDraftRequest = useCallback(
    (text: string, options?: { preserveExisting?: boolean }) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const seq = ++draftSeqRef.current;
      setDraftRequest({
        text: trimmed,
        seq,
        ...(options?.preserveExisting ? { preserveExisting: true } : {}),
      });
      setOpsDockOpen(false);
    },
    [],
  );
  const askAboutDecision = useCallback((decision: CompanionOpsDockDecisionItem) => {
    const seq = ++draftSeqRef.current;
    setDraftRequest({
      text: buildOpsDockAskPrompt({ kind: 'decision', decision }),
      seq,
    });
    setOpsDockOpen(false);
  }, []);
  const askAboutRun = useCallback((run: CompanionOpsDockRunItem) => {
    const seq = ++draftSeqRef.current;
    setDraftRequest({
      text: buildOpsDockAskPrompt({ kind: 'run', run }),
      seq,
    });
    setOpsDockOpen(false);
  }, []);
  const prepareNativeHandoff = useCallback(
    (fallbackDraft?: string, options?: { preserveExisting?: boolean }) => {
      const text = draftRequest?.text || fallbackDraft;
      const preserveExisting = draftRequest?.text
        ? Boolean(draftRequest.preserveExisting)
        : Boolean(options?.preserveExisting);
      if (text) queueCompanionCopilotDraft(text, String(authorityEpoch), { preserveExisting });
    },
    [authorityEpoch, draftRequest?.preserveExisting, draftRequest?.text],
  );

  const dismissPendingShares = useCallback(() => {
    clearCopilotShares(deleteLocalTempFile);
  }, []);

  const pendingShareSummary = useMemo(() => {
    void shareQueueVersion;
    return pendingShareSummaryText(peekCopilotShares(authorityEpoch));
  }, [authorityEpoch, shareQueueVersion]);

  const saved = savedForDisplay(state, connected);
  const ready = heldDataUsable(state, connected);
  const alwaysOn = useMemo(() => copilotAlwaysOnState(runtime), [runtime]);
  const statusPill = useMemo(() => copilotLiveStatusPill(runtime), [runtime]);
  const opsDock = useMemo(
    () =>
      observeFarm ? buildCompanionCopilotOpsDock({ runs: activeRuns ?? [], decisions }) : null,
    [observeFarm, activeRuns, decisions],
  );

  return {
    viewModel: {
      runtime,
      alwaysOn,
      statusPill,
      opsDock,
      opsDockOpen,
      draftRequest,
      pendingShareSummary,
      controlsOpen,
      saving,
      configError,
      canConfigure: connected && ready && Boolean(runtime),
      loading: state.status === 'loading',
      // A read outcome on this connection, never a saved row still awaiting its read.
      settled: state.status === 'ready' || state.status === 'unsupported' || Boolean(state.error),
      // Offline, the connection banner already says why the read failed.
      error: (connected && visibleReadError(state, saved)?.message) || '',
      connected,
      ready,
      saved,
      observedAt: state.observedAt,
    },
    actions: {
      refresh,
      toggleControls,
      toggleOpsDock,
      applyDraftRequest,
      dismissPendingShares,
      askAboutDecision,
      askAboutRun,
      prepareNativeHandoff,
      setAutostart,
      applyLocalSparksPreset,
      setSafetyTier,
      setUnavailablePolicy,
      savePersona,
    },
  };
}
