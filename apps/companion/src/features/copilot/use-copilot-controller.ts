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
import { getResourceCache } from '../../lib/resource-cache';
import { heldDataUsable, savedForDisplay, visibleReadError } from '../../lib/resource-read-status';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useHeldConnection } from '../../store/held-connection';

import { copilotLiveStatusPill } from './copilot-status';

const runtimeQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

export function useCopilotController(enabled = true) {
  // Connected, or within a short reconnect: the saved status renders and acts silently.
  const connected = useHeldConnection();
  const renderAccess = useWorkspaceRenderAccess();
  const authorityEpoch = useConnectionStore((store) => store.authorityEpoch);
  const state = useResourceQuery(enabled && renderAccess === 'farm' ? runtimeQuery : undefined);
  const [saving, setSaving] = useState(false);
  const [configError, setConfigError] = useState('');
  const [controlsOpen, setControlsOpen] = useState(false);
  const pendingRef = useRef<symbol | null>(null);

  useEffect(() => {
    pendingRef.current = null;
    setSaving(false);
    setConfigError('');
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
  const toggleControls = useCallback(() => {
    setControlsOpen((open) => !open);
  }, []);

  const saved = savedForDisplay(state, connected);
  const ready = heldDataUsable(state, connected);
  const alwaysOn = useMemo(() => copilotAlwaysOnState(runtime), [runtime]);
  const statusPill = useMemo(() => copilotLiveStatusPill(runtime), [runtime]);

  return {
    viewModel: {
      runtime,
      alwaysOn,
      statusPill,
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
      setAutostart,
      applyLocalSparksPreset,
      setSafetyTier,
      setUnavailablePolicy,
    },
  };
}
