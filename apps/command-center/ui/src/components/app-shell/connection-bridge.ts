import {
  type CopilotStatusResult,
  type GatewayStatusResult,
  type GatewayWorkspaceAccess,
  Methods,
  type NativeSessionListResult,
  type SlotStatus,
  type TmuxWorkerListResult,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import {
  getResourceNativeOwnerId,
  getResourceWorkspaceAccess,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { type AppState, getState, isFullyHydrated, subscribe } from '../../state.js';
import {
  FEATURE_FLAGS_CHANGED,
  type FeatureFlagsChangedDetail,
  getFeatureFlags,
} from '../../utils/feature-flags.js';
import { OPEN_COPILOT_OVERLAY_EVENT } from '../../utils/notifications.js';
import {
  copilotSidebarPinIndex,
  listPinnedWorkspaces as listPinnedSlotPreferences,
  PINNED_SLOTS_CHANGED,
} from '../../utils/pinned-slots.js';
import { QUICK_ASKS_CHANGED, type QuickAsksChangedDetail } from '../../utils/quick-asks-events.js';
import { startQuotaStopNotifications } from '../../utils/quota-stop-notification.js';
import { createUiUpdatePoller, getCurrentLoadedEntryAsset } from '../../utils/ui-update-check.js';
import { knownProjectCount } from '../app-shell-nav-model.js';
import { nextSignInSecret } from '../app-shell-sign-in.js';
import type { CopilotPromptRequestDetail } from '../chat/copilot-handoff-prompts.js';
import {
  getGlobalFileTransfers,
  subscribeFileTransferStore,
} from '../shared/file-transfer-progress-store.js';

import { PAIR_COMPANION_EVENT } from './companion-pairing-event.js';
import {
  bindCopilotAlertStatus,
  handleCopilotPromptRequest,
  handleOpenCopilotOverlayEvent,
  stopCopilotAlertSubscription,
} from './copilot-controller.js';
import { preloadShellRoutePanel, shellLazyPanels } from './lazy-panels.js';
import { maybeOpenWhatsNew } from './modals-controller.js';
import {
  applyShellHash,
  createShellKeyHandler,
  dismissPhoneSidebar,
  handleWorkspaceAnchorNavigation,
  navigateShellRoute,
} from './navigation-controller.js';
import { openLazyPairingPanel } from './overlays-renderers.js';
import type { AppShellHost } from './types.js';

const EMPTY_SLOTS: SlotStatus[] = [];

/** The live access level, or the kept workspace's while it reconnects. */
export function resolveShownWorkspaceAccess(): GatewayWorkspaceAccess {
  const s = getState();
  if (s.connection === 'connected') return gateway.workspaceAccess;
  if (s.connection === 'auth_required') return 'none';
  const remembered = getResourceWorkspaceAccess();
  return remembered === 'none' ? s.workspaceAccess : remembered;
}

function syncPinnedPreferences(host: AppShellHost): void {
  const scope = getResourceWorkspaceKey();
  host.pinnedSlots = listPinnedSlotPreferences(scope);
  host.copilotSidebarPinIndex = copilotSidebarPinIndex(scope);
}

export function bindWorkerInventory(host: AppShellHost): void {
  const hasSlotOrRunPins = host.pinnedSlots.some((pin) => !('nativeSessionId' in pin));
  host.workerQuery.setQuery(
    hasSlotOrRunPins
      ? resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {
          includeDisconnected: true,
        })
      : undefined,
  );
  host.tmuxWorkers = host.workerQuery.belongsToWorkspace
    ? (host.workerQuery.state.data?.workers ?? [])
    : [];
}

export function bindPinnedNativeInventory(host: AppShellHost): void {
  // Keep Co-Pilot identity observed for farm workspaces even when the shortcut flag is off
  // so an existing waiting Co-Pilot session cannot leak into standalone waiting counts.
  const observeCopilot = host.shownWorkspaceAccess === 'farm';
  host.pinnedCopilotQuery.setQuery(
    observeCopilot ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}) : undefined,
  );
  if (!observeCopilot) host.pinnedCopilotSession = null;
  const owner = host.shownWorkspaceAccess !== 'none' ? getResourceNativeOwnerId() : null;
  if (!owner) {
    host.pinnedNativeSessionsQuery.setQuery(undefined);
    host.pinnedNativeSessionsByKey = new Map();
    return;
  }
  host.pinnedNativeSessionsQuery.setQuery(
    nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner),
  );
}

export function syncShellState(host: AppShellHost, s: AppState): void {
  if (host.shownWorkspaceAccess !== 'farm') {
    if (host.commandPaletteOpen) host.commandPaletteOpen = false;
    if (host.shortcutsOpen) host.shortcutsOpen = false;
    if (host.copilotOverlayOpen) host.copilotOverlayOpen = false;
  }
  const principalId = gateway.authenticatedPrincipalId;
  if (principalId !== host.devicesPrincipalId) {
    host.devicesPrincipalId = principalId;
    host.personDevices = null;
    host.devicesError = '';
  }
  host.summary = s.fleet?.summary ?? null;
  host.fleetSlots = s.fleet?.slots ?? EMPTY_SLOTS;
  const currentGatewayUrl = gateway.gatewayUrl;
  const gatewayUrlChanged = currentGatewayUrl !== host.authDraftGatewayUrl;
  host.authSecret = nextSignInSecret(
    host.authSecret,
    host.connection,
    s.connection,
    gateway.authError?.code,
    host.authDraftGatewayUrl,
    currentGatewayUrl,
  );
  if (gatewayUrlChanged) {
    host.authUsername = '';
    host.authUsernameRequested = false;
    host.authDraftGatewayUrl = currentGatewayUrl;
  }
  // The Setup page exists to establish a connection — once one is live,
  // showing it again only confuses; move the operator to the fleet.
  if (s.connection === 'connected' && host.connection !== 'connected') {
    host.authSaveError = '';
    host.authAttempted = false;
    if (host.route === 'onboarding') navigateShellRoute('home');
  }
  host.connection = s.connection;
  host.hydrated = isFullyHydrated(s.hydrated);
  host.githubQuota = s.githubQuota;
  host.violationCount = s.violations.length;
  host.projectCount = knownProjectCount(s, host.projectCount);
  host.runs = s.runs;
  host.globalFilters = s.globalFilters;
  if (['native', 'member'].includes(host.shownWorkspaceAccess)) preloadShellRoutePanel(host);
}

function syncOperatorLists(): void {
  void import('../../utils/operator-lists.js')
    .then((lists) => lists.startOperatorLists())
    // Pins and Quick Asks then stay on this browser's copy until the next page load.
    .catch((error: unknown) => console.warn('[operator-lists] sync did not load:', error));
}

/** Links inherit the shell's view state; using the page closes a phone's expanded sidebar. */
function bindShellLinks(host: AppShellHost): () => void {
  const onFocusIn = (event: Event) => dismissPhoneSidebar(host, event);
  const onWorkspaceNavigation = (event: Event) => {
    // First, because a link inherits the sidebar state.
    dismissPhoneSidebar(host, event);
    if (event instanceof MouseEvent) handleWorkspaceAnchorNavigation(host, event);
  };
  const pointerEvents = ['click', 'auxclick', 'contextmenu'];
  host.addEventListener('focusin', onFocusIn);
  for (const type of pointerEvents) host.addEventListener(type, onWorkspaceNavigation, true);
  return () => {
    host.removeEventListener('focusin', onFocusIn);
    for (const type of pointerEvents) host.removeEventListener(type, onWorkspaceNavigation, true);
  };
}

export function connectShellSubscriptions(host: AppShellHost): () => void {
  const onHashChange = () => {
    applyShellHash(host);
    if (host.copilotOverlayOpen) host.requestUpdate();
  };
  const onGlobalKeyDown = createShellKeyHandler(host);
  const onCopilotPrompt = (event: Event) =>
    handleCopilotPromptRequest(host, event as CustomEvent<CopilotPromptRequestDetail>);
  const onPairCompanion = () => openLazyPairingPanel(host);
  const onOpenCopilotOverlay = () => handleOpenCopilotOverlayEvent(host);
  const onPinnedSlotsChanged = () => {
    syncPinnedPreferences(host);
    bindWorkerInventory(host);
    bindPinnedNativeInventory(host);
  };
  const onFeatureFlagsChanged = (event: Event) => {
    const detail = (event as CustomEvent<FeatureFlagsChangedDetail>).detail;
    host.featureFlags = detail?.flags ?? getFeatureFlags();
    if (!host.featureFlags.copilotOverlay && host.copilotOverlayOpen) {
      host.copilotOverlayOpen = false;
    }
    bindCopilotAlertStatus(host);
    bindPinnedNativeInventory(host);
    // Re-run the route guard: if the operator just disabled a surface while sitting
    // on its route, bounce them to fleet immediately, not on next nav.
    applyShellHash(host);
  };
  const onQuickAsksChanged = (event: Event) => {
    const detail = (event as CustomEvent<QuickAsksChangedDetail>).detail;
    host.quickAskConfig = detail?.config;
  };

  applyShellHash(host);
  window.addEventListener('hashchange', onHashChange);
  const unbindLinks = bindShellLinks(host);
  window.addEventListener('keydown', onGlobalKeyDown);
  window.addEventListener('pointermove', host.onSidebarResizeMove);
  window.addEventListener('pointerup', host.onSidebarResizeEnd);
  window.addEventListener('copilot-prompt-request', onCopilotPrompt);
  window.addEventListener(PAIR_COMPANION_EVENT, onPairCompanion);
  window.addEventListener(OPEN_COPILOT_OVERLAY_EVENT, onOpenCopilotOverlay);
  window.addEventListener(PINNED_SLOTS_CHANGED, onPinnedSlotsChanged);
  window.addEventListener(FEATURE_FLAGS_CHANGED, onFeatureFlagsChanged);
  window.addEventListener(QUICK_ASKS_CHANGED, onQuickAsksChanged);

  syncPinnedPreferences(host);
  bindWorkerInventory(host);
  bindPinnedNativeInventory(host);
  bindCopilotAlertStatus(host);
  host.updateQuery.setQuery(resourceQuery<GatewayStatusResult>(Methods.GATEWAY_STATUS));
  syncShellState(host, getState());

  const unsub = subscribe((state) => syncShellState(host, state));
  const unsubLazyPanels = shellLazyPanels.subscribe(() => host.requestUpdate());
  const syncTransferBanner = () => {
    if (
      getGlobalFileTransfers().length > 0 &&
      shellLazyPanels.getState('file-transfer-banner').status === 'idle'
    ) {
      void shellLazyPanels.load('file-transfer-banner');
    }
  };
  const unsubQuotaStops = startQuotaStopNotifications();
  const unsubTransfers = subscribeFileTransferStore(syncTransferBanner);
  syncTransferBanner();
  const unsubResourceCache = subscribeResourceCache(() => {
    applyShellHash(host);
    syncPinnedPreferences(host);
    bindWorkerInventory(host);
    bindPinnedNativeInventory(host);
    bindCopilotAlertStatus(host);
    host.requestUpdate();
  });

  syncOperatorLists();
  maybeOpenWhatsNew(host);
  host.uiUpdatePoller = createUiUpdatePoller({
    currentAsset: getCurrentLoadedEntryAsset(),
    onUpdateAvailable: (nextAsset) => {
      host.uiUpdateNextAsset = nextAsset;
    },
    // Background index.html checks are best-effort; log recoverable network/parse failures without disrupting the shell.
    onError: (error) => {
      console.warn('[ui-update-check]', error);
    },
  });

  return () => {
    host.uiUpdatePoller?.dispose();
    host.uiUpdatePoller = undefined;
    window.removeEventListener('hashchange', onHashChange);
    unbindLinks();
    window.removeEventListener('keydown', onGlobalKeyDown);
    window.removeEventListener('pointermove', host.onSidebarResizeMove);
    window.removeEventListener('pointerup', host.onSidebarResizeEnd);
    window.removeEventListener('copilot-prompt-request', onCopilotPrompt);
    window.removeEventListener(PAIR_COMPANION_EVENT, onPairCompanion);
    window.removeEventListener(OPEN_COPILOT_OVERLAY_EVENT, onOpenCopilotOverlay);
    window.removeEventListener(PINNED_SLOTS_CHANGED, onPinnedSlotsChanged);
    window.removeEventListener(FEATURE_FLAGS_CHANGED, onFeatureFlagsChanged);
    window.removeEventListener(QUICK_ASKS_CHANGED, onQuickAsksChanged);
    stopCopilotAlertSubscription(host);
    clearInterval(host.workerAgeTimer);
    host.workerAgeTimer = undefined;
    host.workerReadDelay.clear();
    clearInterval(host.updateAgeTimer);
    host.updateAgeTimer = undefined;
    clearTimeout(host.copilotOverlayCopyTimer);
    host.copilotOverlayCopyTimer = undefined;
    unsub();
    unsubLazyPanels();
    unsubTransfers();
    unsubQuotaStops();
    unsubResourceCache();
  };
}
