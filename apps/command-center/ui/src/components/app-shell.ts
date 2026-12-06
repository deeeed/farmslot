import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { guard } from 'lit/directives/guard.js';
import { repeat } from 'lit/directives/repeat.js';
import QRCode from 'qrcode';

import {
  ACCOUNT_SESSION_CONTROL,
  buildGatewayPairingLink,
  buildGatewayPairingQrPayload,
  type ChatClientContext,
  COMPANION_APP_SCHEMES,
  type CompanionAppScheme,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  type CredentialListResult,
  type FeatureFlagsMap,
  type FleetSummary,
  type GatewayListenInfo,
  type GatewayPairingQrPayload,
  type GatewayStatusResult,
  type GatewayUpdateStatus,
  type GitHubRateLimitPayload,
  hasUnsettledRunExecution,
  isTerminalRunStatus,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NodeInfo,
  type NodesListResult,
  type PairingAuthority,
  type PairingCandidate,
  type PairingCandidatesResult,
  type PairingCreateResult,
  type PersonDeviceSession,
  personSessionCaption,
  type PrincipalListResult,
  type RunListRow,
  SIGN_IN_FIELD_PLACEHOLDER,
  type SlotStatus,
  sourceObservationAge,
  type TmuxWorkerListResult,
  type TmuxWorkerSummary,
  viewIntegerField,
} from '@farmslot/protocol';
import {
  nativeObservationQuery,
  resourceQuery,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';
import {
  accountSignOutConfirmation,
  confirmAccountSignOut,
  evidenceOnlyDecisionIds,
} from '@farmslot/review-dispatch';

import './shared/gateway-connection-indicator.js';
import './shared/summary-bar.js';
import './shared/global-filter-bar.js';
import './shared/hydrating-placeholder.js';
import './shared/update-banner.js';
import './shared/ui-update-pill.js';
import './shared/notification-tray.js';
import './shared/whats-new-modal.js';
import './shared/command-palette.js';
import './shared/file-transfer-progress-banner.js';
import './fleet-map/fleet-canvas.js';
import './terminal/split-view.js';
import './terminal/terminal-launch-view.js';
import './dispatch/dispatch-wizard.js';
import './plan/execution-plan-panel.js';
import './backlog/backlog-panel.js';
import './roadmap/roadmap-panel.js';
import './work-graph/work-graph-panel.js';
import './pr-dashboard/pr-board.js';
import './decisions/decision-inbox.js';
import './slot-view/slot-view.js';
import './runs/run-list.js';
import './runs/run-detail.js';
import './runs/run-pipeline-mini.js';
import './runs/run-compare.js';
import './runs/family-observability.js';
import './intelligence-audit/intelligence-incidents-panel.js';
import './analytics/analytics-panel.js';
import './evals/eval-cockpit.js';
import './finetune/finetune-page.js';
import './device-grid/device-grid.js';
import './chat/chat-panel.js';
import './config/config-panel.js';
import './clipboard/clipboard-panel.js';
import './doctor/gateway-doctor.js';

import {
  COMMAND_CENTER_APP_VERSION,
  COMMAND_CENTER_RELEASE_NOTES,
  isVersionNewer,
} from '../build-info.js';
import { getDesktopConnection, isDesktopClient } from '../desktop-connection.js';
import { retireDraftScope } from '../draft-scopes.js';
import { type ConnectionState, gateway } from '../gateway-client.js';
import {
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
  normalizeGatewayWebSocketUrl,
  readGatewayAuth,
  resolveGatewayConnectionSource,
} from '../gateway-url.js';
import {
  dismissDeletedDraftNotice,
  getDeletedDraftCount,
  getEditorDrafts,
  getEditorDraftScopeId,
  getResourceIsGlobalAdmin,
  getResourceNativeOwnerId,
  getResourceWorkspaceAccess,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../resource-cache.js';
import {
  type AppState,
  getState,
  type GlobalFilters,
  isFullyHydrated,
  subscribe,
} from '../state.js';
import { copyTextToClipboard } from '../utils/clipboard.js';
import { CopilotConversationAlertTracker } from '../utils/copilot-notification-monitor.js';
import {
  FEATURE_FLAGS_CHANGED,
  type FeatureFlagsChangedDetail,
  getFeatureFlags,
} from '../utils/feature-flags.js';
import {
  isUpdateNoticeOpen,
  publishActivityNotice,
  publishUpdateNotice,
  updateNoticeKey,
} from '../utils/notification-tray.js';
import { OPEN_COPILOT_OVERLAY_EVENT } from '../utils/notifications.js';
import {
  listPinnedWorkspaces as listPinnedSlotPreferences,
  PINNED_SLOTS_CHANGED,
  type PinnedNativeSessionPreference,
  type PinnedWorkspacePreference,
  unpinWorkspace,
} from '../utils/pinned-slots.js';
import {
  getQuickAskConfig,
  QUICK_ASKS_CHANGED,
  type QuickAsksChangedDetail,
} from '../utils/quick-asks.js';
import { resourcePresentationChanged } from '../utils/resource-presentation.js';
import {
  createUiUpdatePoller,
  getCurrentLoadedEntryAsset,
  type UiUpdatePoller,
} from '../utils/ui-update-check.js';
import {
  buildHash,
  hashParams,
  navigateHash,
  type NavigationLinkState,
  prepareNavigationLink,
} from '../utils/url-state.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../utils/view-state.js';

import { buildChatClientContext } from './chat/chat-client-context.js';
import type { ChatPanel } from './chat/chat-panel.js';
import {
  type CopilotPromptRequestDetail,
  deliverCopilotPromptToPanel,
} from './chat/copilot-handoff-prompts.js';
import {
  buildCommandCenterOverlayContext,
  type CommandCenterOverlayContext,
  type CopilotOverlayQuickAsk,
  formatOverlayPromptWithContext,
  isCopilotOverlayShortcutKey,
  shouldShowCopilotOverlayTrigger,
} from './chat/copilot-overlay-context.js';
import { observeNativeConversationResource } from './chat/native-session-observation.js';
import { runStatusColor } from './runs/run-utils.js';
import {
  buildCommandPaletteItems,
  type CommandPaletteItem,
  isCommandPaletteShortcutKey,
} from './shared/command-palette-model.js';
import { ReadNoticeDelay } from './shared/read-notice-delay.js';
import { heldDataIsSaved, ResourceQueryController } from './shared/resource-query-controller.js';
import { renderRunTitle } from './shared/run-title.js';
import { resolveLocalGatewayMachine } from './terminal/split-view-model.js';
import {
  activeSidebarRuns,
  clampSidebarWidth,
  contentClassForRoute,
  DEFAULT_SIDEBAR_WIDTH,
  indexNativeSessions,
  isPinnedNativeSessionVisible,
  isShellRouteEnabled,
  navItemTitle,
  normalizeShellHashPath,
  pinnedWorkerReadError,
  resolvePinnedNativeSessionDisplay,
  SHELL_NAV_ITEMS,
  type ShellRoute,
  SIDEBAR_PANEL_FIELD,
} from './app-shell-nav-model.js';
import {
  pairingAuthorityFromSelection,
  type PairingAuthorityKind,
  type PairingAuthorityRole,
  pairingCandidatePort,
  pairingCandidateRank,
  pairingTargetNeedsRemoteListen,
  resolveRefreshedPairingSelection,
} from './app-shell-pairing-model.js';
import { nextSignInSecret, showSignInUsername, visibleSignInError } from './app-shell-sign-in.js';
import {
  renderAppShellAuthStyles,
  renderAppShellNoAccessStyles,
  renderAppShellOnboardingStyles,
  renderAppShellStyles,
} from './app-shell-styles.js';

type Route = ShellRoute;

interface ImportMetaWithEnv extends ImportMeta {
  env: Record<string, string | undefined>;
}

const NAV_ITEMS = SHELL_NAV_ITEMS;

// Remembers which remote SHA the operator dismissed, so a newer update re-shows.
const UPDATE_DISMISS_KEY = 'farmslot:update-banner-dismissed-sha';
const WHATS_NEW_SEEN_VERSION_KEY = 'farmslot:whats-new-seen-version';
const ALPHA_COPY = 'Alpha surface — early, under-tested, and subject to change.';
type PairingTarget = Pick<
  PairingCandidate,
  'gatewayUrl' | 'kind' | 'profileName' | 'viaProxy' | 'directTls'
>;

const DEFAULT_PAIRING_PROFILE_NAME = 'Farmslot Remote';
const COMPANION_BUILD_LABELS: Record<CompanionAppScheme, string> = {
  farmslot: 'Production',
  'farmslot-preview': 'Preview',
  'farmslot-development': 'Development',
};
const DEFAULT_LAN_PAIRING_PROFILE_NAME = 'Local LAN';

@customElement('farm-app')
export class FarmApp extends LitElement {
  @state() private route: Route = 'fleet';
  @state() private slotParam = '';
  @state() private runParam = '';
  @state() private familyParam = '';
  @state() private familyRunParam = '';
  @state() private configParam = '';
  @state() private compareIdA = '';
  @state() private compareIdB = '';
  @state() private summary: FleetSummary | null = null;
  @state() private fleetSlots: SlotStatus[] = [];
  @state() private connection: ConnectionState = 'disconnected';
  get gatewayUrl(): string {
    return gateway.gatewayUrl;
  }
  get personSessionId(): string | null {
    return gateway.personSession?.id ?? null;
  }
  @state() private hydrated = false;
  @state() private githubQuota: GitHubRateLimitPayload | null = null;
  @state() private updateStatus: GatewayUpdateStatus | null = null;
  @state() private versionDetailsOpen = false;
  @state() private versionDetailsLoading = false;
  @state() private versionDetailsError = '';
  @state() private versionDetailsStatus: GatewayStatusResult | null = null;
  private updateAgeTimer?: ReturnType<typeof setInterval>;
  private readonly updateQuery = new ResourceQueryController<GatewayStatusResult>(
    this,
    (result) => {
      this.versionDetailsStatus = this.updateQuery.belongsToWorkspace
        ? (result.data ?? null)
        : null;
      this.updateStatus = this.versionDetailsStatus?.update ?? null;
      publishUpdateNotice(getResourceWorkspaceKey(), this.updateStatus, this.updateDismissedSha);
      if (result.status === 'stale' && result.data && !this.updateAgeTimer)
        this.updateAgeTimer = setInterval(() => this.requestUpdate(), 1000);
      else if (result.status !== 'stale' || !result.data) {
        clearInterval(this.updateAgeTimer);
        this.updateAgeTimer = undefined;
      }
    },
  );
  @state() private versionDetailsNodes: NodesListResult | null = null;
  private readonly nodeQuery = new ResourceQueryController<NodesListResult>(this, (result) => {
    this.versionDetailsNodes = result.data ?? null;
  });
  @state() private versionDetailsCopied = false;
  @state() private whatsNewOpen = false;
  @state() private commandPaletteOpen = false;
  @state() private copilotOverlayOpen = false;
  @state() private copilotOverlayIncludeContext = true;
  @state() private copilotOverlayCopyState: 'idle' | 'copied' | 'failed' = 'idle';
  private copilotOverlayCopyTimer?: ReturnType<typeof setTimeout>;
  @state() private updateDismissedSha: string | null = localStorage.getItem(UPDATE_DISMISS_KEY);
  @state() private uiUpdateNextAsset: string | null = null;
  @state() private uiUpdateDismissedAsset: string | null = null;
  private uiUpdatePoller?: UiUpdatePoller;
  @state() private featureFlags: FeatureFlagsMap = getFeatureFlags();
  @state() private quickAskConfig = getQuickAskConfig();
  @state() private decisionCount = 0;
  @state() private violationCount = 0;
  @state() private runs: RunListRow[] = [];
  @state() private terminalRunParam = '';
  @state() private terminalLaunchParam = '';
  @state() private decisionGateParam = '';
  @state() private nativeSessionParam = '';
  @state() private nativeNodeParam = '';
  @state() private pinnedSlots: PinnedWorkspacePreference[] = [];
  @state() private pinnedNativeSessionsByKey: ReadonlyMap<string, NativeSessionInfo> = new Map();
  @state() private pinnedCopilotSession: CopilotRuntimeSession | null = null;
  @state() private globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() private tmuxWorkers: TmuxWorkerSummary[] = [];
  private readonly pinnedNativeSessionsQuery = new ResourceQueryController<NativeSessionListResult>(
    this,
    (state) => {
      this.pinnedNativeSessionsByKey = this.pinnedNativeSessionsQuery.belongsToWorkspace
        ? indexNativeSessions(state.data?.sessions ?? [])
        : new Map();
    },
  );
  private readonly pinnedCopilotQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (state) => {
      this.pinnedCopilotSession = this.pinnedCopilotQuery.belongsToWorkspace
        ? (state.data?.session ?? null)
        : null;
    },
  );
  private readonly copilotAlertTracker = new CopilotConversationAlertTracker();
  private copilotAlertTargetKey = '';
  private stopCopilotAlertStream?: () => void;
  private readonly copilotAlertStatusQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (state) => {
      this.syncCopilotAlertSubscription(
        this.copilotAlertStatusQuery.belongsToWorkspace ? state.data?.session : undefined,
      );
    },
  );
  @state({ hasChanged: resourcePresentationChanged })
  private workerObservation: ResourceQueryState<TmuxWorkerListResult> = {
    status: 'loading',
  };
  private workerAgeTimer?: ReturnType<typeof setInterval>;
  private readonly workerReadDelay = new ReadNoticeDelay(() => this.requestUpdate());
  private readonly workerQuery = new ResourceQueryController<TmuxWorkerListResult>(
    this,
    (state) => {
      this.workerObservation = state;
      this.workerReadDelay.update(
        state.status !== 'ready' && state.data
          ? { kind: 'saved', text: `Saved workers, ${sourceObservationAge(state.observedAt)}.` }
          : undefined,
      );
      this.tmuxWorkers =
        state.data?.workers ?? state.data?.nodes.flatMap((node) => node.workers) ?? [];
      if (state.data && state.status !== 'ready' && !this.workerAgeTimer)
        this.workerAgeTimer = setInterval(() => this.requestUpdate(), 60_000);
      else if (!state.data || state.status === 'ready') {
        clearInterval(this.workerAgeTimer);
        this.workerAgeTimer = undefined;
      }
    },
  );
  @state() private _sidebarExpanded = false;
  @state() private _sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  @state() private _sidebarResizing = false;
  @state() private devHarnessLoaded = false;
  @state() private devCaptureMode = false;
  @state() private authSecret = '';
  @state() private authUsername = '';
  @state() private authUsernameRequested = false;
  private authDraftGatewayUrl = gateway.gatewayUrl;
  /** Errors show only after the person submits; a first visit has presented nothing. */
  @state() private authAttempted = false;
  @state() private authSaving = false;
  @state() private personDevices: PersonDeviceSession[] | null = null;
  @state() private devicesLoading = false;
  @state() private devicesError = '';
  @state() private revokeTarget: PersonDeviceSession | null = null;
  @state() private authRememberMe = getDesktopConnection()?.rememberMe !== false;
  @state() private authSaveError = '';
  @state() private signingOut = false;
  /** Unsaved editor drafts the sign-out confirmation names; signing out deletes them. */
  @state() private signOutUnsavedDrafts = 0;
  @state() private pairingOpen = false;
  @state() private pairingBusy = false;
  @state() private pairingProfileName = DEFAULT_PAIRING_PROFILE_NAME;
  @state() private pairingAuthorityKind: PairingAuthorityKind = '';
  @state() private pairingExistingPrincipalId = '';
  @state() private pairingExistingPrincipals: PrincipalListResult['principals'] = [];
  @state() private pairingManagedPrincipals: PrincipalListResult['principals'] = [];
  @state() private pairingCredentials: CredentialListResult['credentials'] = [];
  @state() private pairingAccessBusyCredentialId = '';
  @state() private pairingPrincipalStatus = '';
  @state() private pairingNewServiceName = '';
  @state() private pairingNewServiceRole: PairingAuthorityRole = '';
  @state() private pairingLanGatewayUrl = resolveDefaultPairingGatewayUrl();
  @state() private pairingRemoteGatewayUrl = resolveDefaultRemotePairingGatewayUrl();
  @state() private pairingDetectedTargets: PairingTarget[] = [];
  @state() private pairingSelectedTargetUrls: string[] = [];
  @state() private pairingIncludeLanGateway = false;
  @state() private pairingIncludeRemoteGateway = false;
  private pairingSelectionTouched = false;
  private pairingLanUrlTouched = false;
  @state() private pairingCandidateStatus = '';
  @state() private pairingQrDataUrl = '';
  @state() private pairingPayload: GatewayPairingQrPayload | null = null;
  @state() private pairingLinkScheme: CompanionAppScheme = 'farmslot';
  @state() private pairingLinkStatus = '';
  @state() private pairingExpiresAt = '';
  @state() private pairingProfileCount = 0;
  @state() private pairingError = '';
  @state() private pairingListenWarning = '';
  @state() private pairingListenLoading = false;
  @state() private onboardingConnectInput = '';
  @state() private onboardingError = '';
  private unsub?: () => void;
  private unsubResourceCache?: () => void;
  private sidebarResizeStartX = 0;
  private sidebarResizeStartWidth = DEFAULT_SIDEBAR_WIDTH;
  private readonly navigationLinks = new WeakMap<HTMLAnchorElement, NavigationLinkState>();

  constructor() {
    super();
    const auth = readGatewayAuth();
    this.authSecret = auth.token ?? auth.password ?? '';
  }

  // Light DOM so Monaco/diff2html CSS from document.head reaches all children
  protected override createRenderRoot() {
    return this;
  }

  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      SIDEBAR_PANEL_FIELD,
      () => this._sidebarExpanded,
      (value) => {
        this._sidebarExpanded = value;
      },
    ),
    viewBinding(
      viewIntegerField('sidebarWidth', DEFAULT_SIDEBAR_WIDTH),
      () => this._sidebarWidth,
      (value) => {
        this._sidebarWidth = clampSidebarWidth(value);
      },
    ),
  ]);

  connectedCallback() {
    super.connectedCallback();
    this.route = this.getRouteFromHash();
    window.addEventListener('hashchange', this.onHashChange);
    this.addEventListener('click', this.onWorkspaceNavigation, true);
    this.addEventListener('auxclick', this.onWorkspaceNavigation, true);
    this.addEventListener('contextmenu', this.onWorkspaceNavigation, true);
    window.addEventListener('keydown', this.onGlobalKeyDown);
    window.addEventListener('pointermove', this.onSidebarResizeMove);
    window.addEventListener('pointerup', this.onSidebarResizeEnd);
    window.addEventListener('copilot-prompt-request', this.onCopilotPromptRequest as EventListener);
    window.addEventListener(OPEN_COPILOT_OVERLAY_EVENT, this.onOpenCopilotOverlayEvent);
    window.addEventListener(PINNED_SLOTS_CHANGED, this.onPinnedSlotsChanged as EventListener);
    window.addEventListener(FEATURE_FLAGS_CHANGED, this.onFeatureFlagsChanged as EventListener);
    window.addEventListener(QUICK_ASKS_CHANGED, this.onQuickAsksChanged as EventListener);
    this.pinnedSlots = listPinnedSlotPreferences(getResourceWorkspaceKey());
    this.bindWorkerInventory();
    this.bindPinnedNativeInventory();
    this.bindCopilotAlertStatus();
    this.updateQuery.setQuery(resourceQuery<GatewayStatusResult>(Methods.GATEWAY_STATUS));
    this.syncState(getState());
    this.unsub = subscribe((s) => this.syncState(s));
    this.unsubResourceCache = subscribeResourceCache(() => {
      this.parseHash();
      this.pinnedSlots = listPinnedSlotPreferences(getResourceWorkspaceKey());
      this.bindWorkerInventory();
      this.bindPinnedNativeInventory();
      this.bindCopilotAlertStatus();
      this.requestUpdate();
    });
    this.maybeOpenWhatsNew();
    this.uiUpdatePoller = createUiUpdatePoller({
      currentAsset: getCurrentLoadedEntryAsset(),
      onUpdateAvailable: (nextAsset) => {
        this.uiUpdateNextAsset = nextAsset;
      },
      // Background index.html checks are best-effort; log recoverable network/parse failures without disrupting the shell.
      onError: (error) => {
        console.warn('[ui-update-check]', error);
      },
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.uiUpdatePoller?.dispose();
    this.uiUpdatePoller = undefined;
    window.removeEventListener('hashchange', this.onHashChange);
    this.removeEventListener('click', this.onWorkspaceNavigation, true);
    this.removeEventListener('auxclick', this.onWorkspaceNavigation, true);
    this.removeEventListener('contextmenu', this.onWorkspaceNavigation, true);
    window.removeEventListener('keydown', this.onGlobalKeyDown);
    window.removeEventListener('pointermove', this.onSidebarResizeMove);
    window.removeEventListener('pointerup', this.onSidebarResizeEnd);
    window.removeEventListener(
      'copilot-prompt-request',
      this.onCopilotPromptRequest as EventListener,
    );
    window.removeEventListener(OPEN_COPILOT_OVERLAY_EVENT, this.onOpenCopilotOverlayEvent);
    window.removeEventListener(PINNED_SLOTS_CHANGED, this.onPinnedSlotsChanged as EventListener);
    window.removeEventListener(FEATURE_FLAGS_CHANGED, this.onFeatureFlagsChanged as EventListener);
    window.removeEventListener(QUICK_ASKS_CHANGED, this.onQuickAsksChanged as EventListener);
    this.stopCopilotAlertSubscription();
    clearInterval(this.workerAgeTimer);
    this.workerAgeTimer = undefined;
    this.workerReadDelay.clear();
    clearInterval(this.updateAgeTimer);
    this.updateAgeTimer = undefined;
    clearTimeout(this.copilotOverlayCopyTimer);
    this.copilotOverlayCopyTimer = undefined;
    this.unsub?.();
    this.unsubResourceCache?.();
  }

  private onPinnedSlotsChanged = () => {
    this.pinnedSlots = listPinnedSlotPreferences(getResourceWorkspaceKey());
    this.bindWorkerInventory();
    this.bindPinnedNativeInventory();
  };

  private onOpenCopilotOverlayEvent = () => {
    if (this.featureFlags.copilotOverlay) {
      this.setCopilotOverlayOpen(true);
      return;
    }
    if (this.featureFlags.copilot) {
      navigateHash('#copilot');
    }
  };

  private onFeatureFlagsChanged = (event: CustomEvent<FeatureFlagsChangedDetail>) => {
    this.featureFlags = event.detail?.flags ?? getFeatureFlags();
    if (!this.featureFlags.copilotOverlay && this.copilotOverlayOpen) {
      this.copilotOverlayOpen = false;
    }
    this.bindCopilotAlertStatus();
    // Re-run the route guard: if the operator just disabled a surface while sitting
    // on its route, bounce them to fleet immediately, not on next nav.
    this.parseHash();
  };

  private stopCopilotAlertSubscription(): void {
    this.stopCopilotAlertStream?.();
    this.stopCopilotAlertStream = undefined;
    this.copilotAlertTargetKey = '';
    this.copilotAlertTracker.reset();
  }

  private bindCopilotAlertStatus(): void {
    if (this.shownWorkspaceAccess === 'farm' && this.featureFlags.copilot) {
      this.copilotAlertStatusQuery.setQuery(
        resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}),
      );
      return;
    }
    this.copilotAlertStatusQuery.setQuery(undefined);
    this.stopCopilotAlertSubscription();
  }

  private syncCopilotAlertSubscription(session?: CopilotRuntimeSession): void {
    const target = session?.nativeSession;
    if (
      !target ||
      !target.sessionId ||
      !this.featureFlags.copilot ||
      this.shownWorkspaceAccess !== 'farm'
    ) {
      this.stopCopilotAlertSubscription();
      return;
    }
    const key = `${target.executionNodeId ?? 'local'}:${target.sessionId}`;
    if (key === this.copilotAlertTargetKey && this.stopCopilotAlertStream) {
      return;
    }
    this.stopCopilotAlertSubscription();
    this.copilotAlertTargetKey = key;
    this.stopCopilotAlertStream = observeNativeConversationResource(target, (convState) => {
      if (!convState.data) return;
      const alerts = this.copilotAlertTracker.observe(convState.data, convState.status === 'ready');
      if (alerts.length === 0) return;
      const viewingCopilot =
        typeof document !== 'undefined' &&
        document.hasFocus() &&
        (this.route === 'copilot' || this.copilotOverlayOpen);
      if (viewingCopilot) return;
      const owner = getResourceWorkspaceKey();
      for (const alert of alerts) {
        publishActivityNotice(owner, {
          id: alert.id,
          category: 'copilot',
          title: alert.title,
          body: alert.body,
          route: '#copilot',
          openCopilotOverlay: true,
        });
      }
    });
  }

  private onQuickAsksChanged = (event: CustomEvent<QuickAsksChangedDetail>) => {
    this.quickAskConfig = event.detail?.config ?? getQuickAskConfig();
  };

  private bindWorkerInventory(): void {
    const hasSlotOrRunPins = this.pinnedSlots.some((pin) => !('nativeSessionId' in pin));
    this.workerQuery.setQuery(
      hasSlotOrRunPins
        ? resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {
            includeDisconnected: true,
          })
        : undefined,
    );
    this.tmuxWorkers = this.workerQuery.belongsToWorkspace
      ? (this.workerQuery.state.data?.workers ?? [])
      : [];
  }

  private bindPinnedNativeInventory(): void {
    const hasNativePins = this.pinnedSlots.some((pin) => 'nativeSessionId' in pin);
    if (!hasNativePins) {
      this.pinnedNativeSessionsQuery.setQuery(undefined);
      this.pinnedCopilotQuery.setQuery(undefined);
      this.pinnedNativeSessionsByKey = new Map();
      this.pinnedCopilotSession = null;
      return;
    }
    const owner = getResourceNativeOwnerId();
    this.pinnedNativeSessionsQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
    this.pinnedCopilotQuery.setQuery(
      this.shownWorkspaceAccess === 'farm'
        ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {})
        : undefined,
    );
  }

  private renderWorkerReadStatus() {
    const state = this.workerObservation;
    if (
      !this.pinnedSlots.some((pin) => !('nativeSessionId' in pin)) ||
      !this.workerQuery.belongsToWorkspace
    )
      return nothing;
    const error = pinnedWorkerReadError(state);
    return html`
      ${this.workerReadDelay.visible
        ? html`<p data-pinned-workers-freshness="stale">${this.workerReadDelay.visible.text}</p>`
        : nothing}
      ${state.status === 'unsupported'
        ? html`<p>Worker updates are unavailable on this gateway.</p>`
        : nothing}
      ${error
        ? html`<p role="alert" data-pinned-workers-error>
            ${error}
            <button
              ?disabled=${gateway.connectionState !== 'connected'}
              @click=${() => this.workerQuery.retry()}
            >
              Retry reading workers
            </button>
          </p>`
        : nothing}
    `;
  }

  private async recheckUpdateSource(): Promise<void> {
    if (
      gateway.workspaceAccess !== 'farm' ||
      gateway.connectionState !== 'connected' ||
      this.versionDetailsLoading
    )
      return;
    const owner = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    this.versionDetailsLoading = true;
    this.versionDetailsError = '';
    try {
      // Explicit remote recheck. Its source notification owns the canonical result.
      await gateway.request<GatewayStatusResult>(Methods.GATEWAY_STATUS, { refresh: true }, 30_000);
    } catch (err) {
      if (owner === getResourceWorkspaceKey() && connection === gateway.resourceConnectionId)
        this.versionDetailsError = err instanceof Error ? err.message : String(err);
    } finally {
      this.versionDetailsLoading = false;
    }
  }

  private renderUpdateBanner() {
    const s = this.updateStatus;
    if (!s || !isUpdateNoticeOpen(s, this.updateDismissedSha)) return nothing;
    return html`<update-banner
      .status=${s}
      .current=${this.updateQuery.ready &&
      this.updateQuery.state.sourceObservation?.status === 'ready'}
      .checking=${this.versionDetailsLoading}
      .age=${heldDataIsSaved(this.updateQuery.state)
        ? sourceObservationAge(this.updateQuery.state.sourceObservation?.observedAt)
        : ''}
      .readError=${this.updateQuery.state.error?.message ?? this.versionDetailsError}
      @recheck=${() => void this.recheckUpdateSource()}
      @retry=${() => void this.updateQuery.retry()}
      @dismiss=${() => this.dismissUpdateBanner()}
    ></update-banner>`;
  }

  private maybeOpenWhatsNew(force = false) {
    // Dev harness routes must stay unobstructed for recipe/CDP proof screenshots.
    if (!force && location.hash.startsWith('#dev/')) return;
    const notes = COMMAND_CENTER_RELEASE_NOTES;
    if (!notes.items.length) return;
    const seenVersion = localStorage.getItem(WHATS_NEW_SEEN_VERSION_KEY);
    if (!force && !isVersionNewer(notes.version, seenVersion)) return;
    this.whatsNewOpen = true;
  }

  private dismissWhatsNew() {
    localStorage.setItem(WHATS_NEW_SEEN_VERSION_KEY, COMMAND_CENTER_RELEASE_NOTES.version);
    this.whatsNewOpen = false;
  }

  private renderWhatsNewModal() {
    return html`
      <whats-new-modal
        .open=${this.whatsNewOpen}
        .notes=${COMMAND_CENTER_RELEASE_NOTES}
        @dismiss=${() => this.dismissWhatsNew()}
      ></whats-new-modal>
    `;
  }

  private dismissUpdateBanner() {
    const status = this.updateStatus;
    const sha = status ? updateNoticeKey(status) : null;
    if (sha) {
      this.updateDismissedSha = sha;
      localStorage.setItem(UPDATE_DISMISS_KEY, sha);
      publishUpdateNotice(getResourceWorkspaceKey(), status, sha);
    } else {
      // No remote SHA to key dismissal on — hide for this session only.
      this.updateStatus = null;
    }
  }

  private renderVersionFooter() {
    const version = COMMAND_CENTER_APP_VERSION;
    const sha = this.updateStatus?.localSha;
    const branch = this.updateStatus?.branch;
    const identity = sha ? `${sha}${branch ? ` · ${branch}` : ''}` : '…';
    const title = `Command Center v${version}${sha ? ` · ${identity}` : ''}. Open version details.`;
    const line = this._sidebarExpanded ? `v${version} · ${identity}` : `v${version}`;

    return html`
      <button
        class="fa-version-footer ${this._sidebarExpanded ? '' : 'fa-version-footer--compact'}"
        title=${title}
        @click=${() => this.openVersionDetails()}
      >
        ${line}
      </button>
    `;
  }

  private openVersionDetails(): void {
    this.versionDetailsOpen = true;
    this.versionDetailsError = '';
    this.nodeQuery.setQuery(resourceQuery<NodesListResult>(Methods.NODES_LIST));
  }

  protected override updated(changed: Map<string, unknown>): void {
    if (changed.has('versionDetailsOpen') && !this.versionDetailsOpen)
      this.nodeQuery.setQuery(undefined);
  }

  private async retryVersionReadErrors(): Promise<void> {
    if (gateway.connectionState !== 'connected') return;
    await Promise.all(
      [this.updateQuery, this.nodeQuery]
        .filter((query) => query.state.error)
        .map((query) => query.retry()),
    );
  }

  private async copyVersionDiagnostics(): Promise<void> {
    const diagnostics = {
      commandCenter: {
        version: COMMAND_CENTER_APP_VERSION,
      },
      gateway: {
        url: gateway.gatewayUrl,
        status: this.versionDetailsStatus,
      },
      nodes: this.versionDetailsNodes,
      capturedAt: new Date().toISOString(),
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
      this.versionDetailsCopied = true;
      this.versionDetailsError = '';
    } catch (error) {
      this.versionDetailsError = `Copy failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private renderVersionDetailsModal() {
    if (!this.versionDetailsOpen) return nothing;
    const status = this.versionDetailsStatus;
    const nodes = this.versionDetailsNodes;
    const update = status?.update ?? this.updateStatus;
    const releaseState = resolveReleaseState(update);

    return html`
      <div class="fa-modal-backdrop" @click=${() => (this.versionDetailsOpen = false)}>
        <section class="fa-version-modal" @click=${(event: Event) => event.stopPropagation()}>
          <div class="fa-version-modal-head">
            <div>
              <div class="fa-version-kicker">Farmslot diagnostics</div>
              <h2>Version details</h2>
            </div>
            <button class="fa-modal-close" @click=${() => (this.versionDetailsOpen = false)}>
              Close
            </button>
          </div>
          <div class="fa-version-actions">
            <button
              @click=${() => this.recheckUpdateSource()}
              ?disabled=${this.versionDetailsLoading || gateway.connectionState !== 'connected'}
            >
              ${this.versionDetailsLoading ? 'Checking upstream…' : 'Recheck upstream'}
            </button>
            ${this.updateQuery.state.error || this.nodeQuery.state.error
              ? html`<button
                  @click=${() => void this.retryVersionReadErrors()}
                  ?disabled=${gateway.connectionState !== 'connected'}
                >
                  Retry failed read
                </button>`
              : nothing}
            <button
              @click=${() => this.copyVersionDiagnostics()}
              ?disabled=${this.versionDetailsLoading}
            >
              ${this.versionDetailsCopied ? 'Copied' : 'Copy diagnostics JSON'}
            </button>
            <a href="#doctor" @click=${() => (this.versionDetailsOpen = false)}>Open Doctor</a>
            ${COMMAND_CENTER_RELEASE_NOTES.items.length
              ? html`<button
                  @click=${() => {
                    this.versionDetailsOpen = false;
                    this.maybeOpenWhatsNew(true);
                  }}
                >
                  What's new
                </button>`
              : nothing}
          </div>
          ${this.nodeQuery.state.status === 'stale' && this.nodeQuery.state.data
            ? html`<p>Saved nodes, ${sourceObservationAge(this.nodeQuery.state.observedAt)}.</p>`
            : nothing}
          ${heldDataIsSaved(this.updateQuery.state)
            ? html`<p>
                Saved gateway update,
                ${sourceObservationAge(this.updateQuery.state.sourceObservation?.observedAt)}.
                Updating waits for a current source check.
              </p>`
            : nothing}
          ${this.updateQuery.state.error
            ? html`<p role="alert">
                Could not check gateway updates: ${this.updateQuery.state.error.message}
              </p>`
            : nothing}
          ${this.nodeQuery.state.error
            ? html`<p role="alert">Could not read nodes: ${this.nodeQuery.state.error.message}</p>`
            : nothing}
          ${this.versionDetailsError
            ? html`<div class="fa-version-error">${this.versionDetailsError}</div>`
            : nothing}
          <div class="fa-version-grid">
            ${this.renderVersionCard('Command Center UI', [
              ['version', COMMAND_CENTER_APP_VERSION],
              ['channel', releaseState],
              ['gateway', gateway.gatewayUrl],
            ])}
            ${this.renderVersionCard('Gateway', [
              ['version', status?.version ?? '…'],
              ['branch', update?.branch ?? '…'],
              ['local sha', update?.localSha || 'unknown'],
              ['remote sha', update?.remoteSha ?? 'unknown'],
              ['freshness', update?.error ?? updateFreshnessLabel(update)],
            ])}
            ${this.renderVersionCard('Protocol', [
              ['gateway protocol', nodes?.gatewayProtocolVersion ?? '…'],
              ['connected nodes', String(nodes?.nodes.length ?? 0)],
            ])}
          </div>
          <section class="fa-version-node-section">
            <h3>Connected nodes</h3>
            ${nodes?.nodes.length
              ? nodes.nodes.map((node) =>
                  this.renderNodeVersionRow(node, nodes.gatewayProtocolVersion),
                )
              : html`<div class="fa-version-empty">No connected nodes.</div>`}
          </section>
        </section>
      </div>
    `;
  }

  private renderVersionCard(title: string, rows: Array<[string, string]>) {
    return html`
      <section class="fa-version-card">
        <h3>${title}</h3>
        ${rows.map(
          ([label, value]) => html`
            <div class="fa-version-row">
              <span>${label}</span>
              <strong>${value}</strong>
            </div>
          `,
        )}
      </section>
    `;
  }

  private renderNodeVersionRow(node: NodeInfo, gatewayProtocolVersion: string) {
    const match = node.versionMatch;
    return html`
      <div class="fa-node-version-row">
        <div>
          <strong>${node.machine}</strong>
          <span
            >pid ${node.pid} · connected ${new Date(node.connectedAt).toLocaleTimeString()}</span
          >
        </div>
        <span
          class="fa-node-version-pill ${match ? 'ok' : 'warn'}"
          title=${node.compatibilityReason ??
          (match
            ? 'Declared peer versions are compatible.'
            : 'Peer version compatibility is unverified.')}
        >
          node ${node.protocolVersion ?? 'unknown'} / gateway ${gatewayProtocolVersion}
        </span>
      </div>
    `;
  }

  private onGlobalKeyDown = (e: KeyboardEvent) => {
    if (gateway.workspaceAccess !== 'farm') return;
    if (e.key === 'Escape' && this.commandPaletteOpen) {
      e.preventDefault();
      this.commandPaletteOpen = false;
      return;
    }
    if (e.key === 'Escape' && this.versionDetailsOpen) {
      this.versionDetailsOpen = false;
      return;
    }
    if (e.key === 'Escape' && this.copilotOverlayOpen) {
      if (
        e.defaultPrevented ||
        this.querySelector(
          '.fa-copilot-overlay-drawer copilot-soul-modal[open], .fa-copilot-overlay-drawer .ss-modal-backdrop',
        )
      ) {
        return;
      }
      e.preventDefault();
      this.setCopilotOverlayOpen(false);
      return;
    }
    if (isCommandPaletteShortcutKey(e)) {
      e.preventDefault();
      this.commandPaletteOpen = !this.commandPaletteOpen;
      return;
    }
    if (
      isCopilotOverlayShortcutKey(e) &&
      shouldShowCopilotOverlayTrigger({
        workspaceAccess: this.shownWorkspaceAccess,
        route: this.route,
        devCaptureMode: this.devCaptureMode,
        copilotOverlayEnabled: this.featureFlags.copilotOverlay,
      })
    ) {
      e.preventDefault();
      this.setCopilotOverlayOpen(!this.copilotOverlayOpen);
    }
  };

  private handleCommandPaletteSelect(item: CommandPaletteItem) {
    this.commandPaletteOpen = false;
    if (item.actionId === 'open-copilot') {
      if (!this.featureFlags.copilot) return;
      this.openCopilot();
      return;
    }
    if (item.actionId === 'toggle-copilot-overlay') {
      if (
        !shouldShowCopilotOverlayTrigger({
          workspaceAccess: this.shownWorkspaceAccess,
          route: this.route,
          devCaptureMode: this.devCaptureMode,
          copilotOverlayEnabled: this.featureFlags.copilotOverlay,
        })
      ) {
        return;
      }
      this.setCopilotOverlayOpen(!this.copilotOverlayOpen);
      return;
    }
    navigateHash(item.href);
    this.parseHash();
  }

  private renderCommandPalette() {
    const items = this.commandPaletteOpen
      ? buildCommandPaletteItems({
          route: this.route,
          featureFlags: this.featureFlags,
          runs: this.runs,
          slots: this.fleetSlots,
          decisionCount: this.decisionCount,
          connection: this.connection,
        })
      : [];
    return html`
      <command-palette
        .open=${this.commandPaletteOpen}
        .items=${items}
        @palette-close=${() => {
          this.commandPaletteOpen = false;
        }}
        @palette-select=${(event: CustomEvent<CommandPaletteItem>) => {
          this.handleCommandPaletteSelect(event.detail);
        }}
      ></command-palette>
    `;
  }

  private setCopilotOverlayOpen(open: boolean) {
    if (this.copilotOverlayOpen === open) return;
    this.copilotOverlayOpen = open;
    void this.updateComplete.then(() => {
      if (open) {
        const nativeView = this.querySelector<HTMLElement>(
          '.fa-copilot-overlay-drawer native-session-view',
        );
        const focusTarget =
          nativeView?.shadowRoot?.querySelector<HTMLElement>('textarea') ??
          this.querySelector<HTMLElement>('.fa-copilot-overlay-drawer textarea') ??
          this.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-close"]');
        focusTarget?.focus();
      } else {
        this.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-trigger"]')?.focus();
      }
    });
  }

  private openCopilot() {
    this.copilotOverlayOpen = false;
    if (!this.featureFlags.copilot) return;
    navigateHash('#copilot?copilotTarget=copilot');
    this.parseHash();
  }

  private async copyCopilotOverlayLink(href: string): Promise<void> {
    if (!href) return;
    try {
      await copyTextToClipboard(href);
      this.copilotOverlayCopyState = 'copied';
    } catch {
      // Surface the failure state on the button so the user knows the link was not copied.
      this.copilotOverlayCopyState = 'failed';
    }
    clearTimeout(this.copilotOverlayCopyTimer);
    this.copilotOverlayCopyTimer = setTimeout(() => {
      this.copilotOverlayCopyState = 'idle';
    }, 1800);
  }

  private sendCopilotOverlayQuickAsk(
    chip: CopilotOverlayQuickAsk,
    overlayContext: CommandCenterOverlayContext,
  ): void {
    const panel = this.querySelector<ChatPanel>('.fa-copilot-overlay-drawer chat-panel');
    if (!panel) return;
    if (this.copilotOverlayIncludeContext) {
      const prompt = formatOverlayPromptWithContext(chip.prompt, overlayContext, true);
      deliverCopilotPromptToPanel(panel, { prompt, submit: true }, buildChatClientContext());
      return;
    }
    void panel.submitPrompt(chip.prompt, undefined, 'general');
  }

  private openQuickAsksSettings() {
    this.copilotOverlayOpen = false;
    navigateHash('#config/settings?section=quick-asks');
    this.parseHash();
  }

  private renderCopilotOverlay() {
    const canShowTrigger = shouldShowCopilotOverlayTrigger({
      workspaceAccess: this.shownWorkspaceAccess,
      route: this.route,
      devCaptureMode: this.devCaptureMode,
      copilotOverlayEnabled: this.featureFlags.copilotOverlay,
    });
    if (!canShowTrigger) return nothing;

    if (!this.copilotOverlayOpen) {
      return html`
        <button
          type="button"
          class="fa-copilot-fab"
          data-testid="cc-copilot-overlay-trigger"
          aria-label="Open Co-Pilot Overlay (Cmd+J)"
          title="Co-Pilot Overlay (⌘J)"
          @click=${() => {
            this.setCopilotOverlayOpen(true);
          }}
        >
          <span class="fa-copilot-fab-glyph" aria-hidden="true">✦</span>
          <span>Co-Pilot</span>
          <kbd class="fa-copilot-fab-kbd">⌘J</kbd>
        </button>
      `;
    }

    const overlayContext = buildCommandCenterOverlayContext({
      route: this.route,
      slotParam: this.slotParam,
      runParam: this.runParam,
      familyParam: this.familyParam,
      decisionGateParam: this.decisionGateParam,
      configParam: this.configParam,
      globalFilters: this.globalFilters,
      locationHash: location.hash,
      locationHref: location.href,
      quickAskConfig: this.quickAskConfig,
    });

    return html`
      <div
        class="fa-copilot-overlay-backdrop"
        data-testid="cc-copilot-overlay-backdrop"
        @click=${(event: Event) => {
          if (event.target === event.currentTarget) {
            this.setCopilotOverlayOpen(false);
          }
        }}
      >
        <aside
          class="fa-copilot-overlay-drawer"
          data-testid="cc-copilot-overlay-drawer"
          role="dialog"
          aria-modal="false"
          aria-label="Co-Pilot Overlay"
          @click=${(event: Event) => event.stopPropagation()}
        >
          <header class="fa-copilot-overlay-header">
            <div class="fa-copilot-overlay-title-group">
              <span class="fa-copilot-overlay-title">
                <span class="fa-copilot-overlay-title-glyph" aria-hidden="true">✦</span>
                Co-Pilot
              </span>
              <button
                type="button"
                class="fa-copilot-overlay-context ${this.copilotOverlayIncludeContext
                  ? ''
                  : 'detached'}"
                data-testid="cc-copilot-overlay-context-toggle"
                aria-pressed=${this.copilotOverlayIncludeContext ? 'true' : 'false'}
                title=${this.copilotOverlayIncludeContext
                  ? `Screen context attached (${overlayContext.screenSummary}). Click to exclude.`
                  : `Screen context excluded. Click to attach ${overlayContext.screenSummary}.`}
                @click=${() => {
                  this.copilotOverlayIncludeContext = !this.copilotOverlayIncludeContext;
                }}
              >
                <span aria-hidden="true">${this.copilotOverlayIncludeContext ? '📍' : '+'}</span>
                <span
                  class="fa-copilot-overlay-context-text"
                  data-testid="cc-copilot-overlay-context-badge"
                >
                  ${this.copilotOverlayIncludeContext ? overlayContext.badgeLabel : 'Attach screen'}
                </span>
                ${this.copilotOverlayIncludeContext
                  ? html`<span aria-hidden="true">×</span>`
                  : nothing}
              </button>
            </div>
            <div class="fa-copilot-overlay-actions">
              <button
                type="button"
                class="fa-copilot-overlay-btn ${this.copilotOverlayCopyState === 'copied'
                  ? 'copied'
                  : ''}"
                data-testid="cc-copilot-overlay-copy-link"
                title="Copy link to current screen"
                @click=${() => void this.copyCopilotOverlayLink(overlayContext.linkHref)}
              >
                ${this.copilotOverlayCopyState === 'copied'
                  ? 'Copied'
                  : this.copilotOverlayCopyState === 'failed'
                    ? 'Copy failed'
                    : 'Copy link'}
              </button>
              <button
                type="button"
                class="fa-copilot-overlay-btn"
                data-testid="cc-copilot-overlay-expand"
                title="Expand to full-screen Co-Pilot"
                @click=${() => this.openCopilot()}
              >
                Full view ↗
              </button>
              <button
                type="button"
                class="fa-copilot-overlay-btn fa-copilot-overlay-close"
                data-testid="cc-copilot-overlay-close"
                aria-label="Close Co-Pilot Overlay"
                title="Close (Esc)"
                @click=${() => {
                  this.setCopilotOverlayOpen(false);
                }}
              >
                ×
              </button>
            </div>
          </header>
          <div class="fa-copilot-overlay-quick-asks" aria-label="Quick prompts for this screen">
            ${overlayContext.quickAsks.map(
              (chip) => html`
                <button
                  type="button"
                  class="fa-copilot-overlay-chip"
                  data-testid="cc-copilot-overlay-quick-ask-${chip.id}"
                  title=${chip.prompt}
                  @click=${() => this.sendCopilotOverlayQuickAsk(chip, overlayContext)}
                >
                  <span aria-hidden="true">✦</span>
                  <span>${chip.label}</span>
                </button>
              `,
            )}
            <button
              type="button"
              class="fa-copilot-overlay-chip fa-copilot-overlay-chip--config"
              data-testid="cc-copilot-overlay-quick-asks-config"
              aria-label="Configure Quick Asks"
              title="Configure Quick Asks in Settings"
              @click=${() => this.openQuickAsksSettings()}
            >
              <span aria-hidden="true">⚙</span>
            </button>
          </div>
          <div class="fa-copilot-overlay-body">
            <chat-panel
              open
              overlay
              .globalFilters=${this.globalFilters}
              .screenContextPrefix=${this.copilotOverlayIncludeContext
                ? overlayContext.contextHeader
                : ''}
            ></chat-panel>
          </div>
        </aside>
      </div>
    `;
  }

  private onCopilotPromptRequest = (event: CustomEvent<CopilotPromptRequestDetail>) => {
    if (gateway.workspaceAccess !== 'farm' || !this.featureFlags.copilot) return;
    const detail = event.detail;
    if (!detail?.prompt) return;
    const expectedWorkspaceKey = getResourceWorkspaceKey();
    navigateHash('#copilot?copilotTarget=copilot');
    this.parseHash();
    void this.updateComplete.then(() => {
      if (getResourceWorkspaceKey() !== expectedWorkspaceKey) return;
      const panel = this.querySelector('chat-panel') as ChatPanel | null;
      const contextOverride: Partial<ChatClientContext> = {
        ...(detail.contextOverride ?? {}),
        ...(detail.runId ? { selectedRunId: detail.runId } : {}),
        ...(detail.stepName ? { selectedStepName: detail.stepName } : {}),
        ...(detail.sourceSurface ? { surfaceId: detail.sourceSurface } : {}),
        affordances: [...(detail.contextOverride?.affordances ?? []), 'failure-diagnosis'],
      };
      deliverCopilotPromptToPanel(panel, detail, contextOverride);
    });
  };

  private toggleSidebar() {
    browserViewState.set(SIDEBAR_PANEL_FIELD, !this._sidebarExpanded);
  }

  private onWorkspaceNavigation = (event: MouseEvent) => {
    const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return;
    const state = prepareNavigationLink(link.getAttribute('href'), this.navigationLinks.get(link));
    if (!state) {
      this.navigationLinks.delete(link);
      return;
    }
    this.navigationLinks.set(link, state);
    link.setAttribute('href', state.appliedHref);
  };

  private onSidebarResizeStart = (e: PointerEvent) => {
    if (!this._sidebarExpanded) return;
    e.preventDefault();
    this._sidebarResizing = true;
    this.sidebarResizeStartX = e.clientX;
    this.sidebarResizeStartWidth = this._sidebarWidth;
  };

  private onSidebarResizeMove = (e: PointerEvent) => {
    if (!this._sidebarResizing) return;
    const next = clampSidebarWidth(
      this.sidebarResizeStartWidth + e.clientX - this.sidebarResizeStartX,
    );
    if (next === this._sidebarWidth) return;
    this._sidebarWidth = next;
  };

  private onSidebarResizeEnd = () => {
    this._sidebarResizing = false;
  };

  private onHashChange = () => {
    this.parseHash();
  };

  /** The live access level, or the kept workspace's while it reconnects. */
  private get shownWorkspaceAccess(): 'farm' | 'native' | 'none' {
    const s = getState();
    if (s.connection === 'connected') return gateway.workspaceAccess;
    if (s.connection === 'auth_required') return 'none';
    const remembered = getResourceWorkspaceAccess();
    return remembered === 'none' ? s.workspaceAccess : remembered;
  }

  private parseHash() {
    const selection = hashParams();
    this.decisionGateParam = selection.get('gate') ?? '';
    this.nativeSessionParam = selection.get('sessionId') ?? '';
    this.nativeNodeParam = selection.get('executionNodeId') ?? '';
    const access = this.shownWorkspaceAccess;
    if (access !== 'farm') {
      if (this.commandPaletteOpen) this.commandPaletteOpen = false;
      if (this.copilotOverlayOpen) this.copilotOverlayOpen = false;
      if (access === 'native') {
        this.route = 'native';
        if (!location.hash || location.hash === '#' || location.hash.startsWith('#?'))
          navigateHash(buildHash('native', selection), 'replace');
      }
      return;
    }
    if (
      (!location.hash || location.hash === '#' || location.hash.startsWith('#?')) &&
      this.defaultRouteForEmptyHash() === 'copilot'
    )
      navigateHash(buildHash('copilot', selection), 'replace');
    const raw = location.hash.replace('#', '') || this.defaultRouteForEmptyHash();
    const rawHash = raw.split('?')[0];
    const hash = normalizeShellHashPath(rawHash);
    this.terminalRunParam = hash === 'terminal' ? (selection.get('run') ?? '') : '';
    this.terminalLaunchParam =
      hash === 'terminal' && selection.get('view') === 'new' ? selection.toString() : '';
    this.devCaptureMode = this.isDevCaptureHash(raw);
    if (this.devCaptureMode && this.copilotOverlayOpen) {
      this.copilotOverlayOpen = false;
    }
    // Deep links to disabled feature routes (copilot, devices, drops/clipboard,
    // alpha routes, and their legacy aliases) bounce to fleet instead.
    if (!isShellRouteEnabled(hash, this.featureFlags)) {
      this.route = 'fleet';
      this.slotParam = '';
      this.configParam = '';
      navigateHash('#fleet', 'replace');
      return;
    }
    if (hash === 'dev' || hash.startsWith('dev/')) {
      this.route = 'dev';
      void this.loadDevHarness();
      return;
    }
    if (hash === 'runs/compare') {
      this.route = 'run-compare';
      const qs = raw.includes('?') ? raw.split('?')[1] : '';
      const params = new URLSearchParams(qs);
      this.compareIdA = params.get('a') ?? '';
      this.compareIdB = params.get('b') ?? '';
      return;
    }
    if (hash.startsWith('run/')) {
      this.route = 'run';
      this.runParam = hash.slice(4);
      return;
    }
    if (hash.startsWith('family/')) {
      this.route = 'family';
      this.familyParam = hash.slice(7);
      const qs = raw.includes('?') ? raw.split('?')[1] : '';
      const params = new URLSearchParams(qs);
      this.familyRunParam = params.get('run') ?? '';
      return;
    }
    if (hash.startsWith('slot/')) {
      this.route = 'slot';
      const rest = hash.slice(5);
      this.slotParam = rest.endsWith('/workspace') ? rest.slice(0, -'/workspace'.length) : rest;
      return;
    }
    if (hash.startsWith('terminal/')) {
      this.route = 'terminal';
      this.slotParam = hash.slice(9);
      return;
    }
    if (hash.startsWith('config/')) {
      this.route = 'config';
      this.configParam = hash.slice(7);
      return;
    }
    if (hash === 'violations') {
      this.route = 'intelligence';
      navigateHash('#intelligence', 'replace');
      return;
    }
    if (hash === 'clipboard') {
      this.route = 'drops';
      navigateHash(buildHash('drops', selection), 'replace');
      return;
    }
    const valid: Route[] = [
      'onboarding',
      'native',
      'copilot',
      'fleet',
      'terminal',
      'devices',
      'dispatch',
      'plan',
      'roadmap',
      'backlog',
      'work-graphs',
      'prs',
      'decisions',
      'runs',
      'drops',
      'evals',
      'finetune',
      'intelligence',
      'analytics',
      'config',
      'doctor',
    ];
    this.route = valid.includes(hash as Route) ? (hash as Route) : 'fleet';
    if (
      this.copilotOverlayOpen &&
      !shouldShowCopilotOverlayTrigger({
        workspaceAccess: access,
        route: this.route,
        devCaptureMode: this.devCaptureMode,
        copilotOverlayEnabled: this.featureFlags.copilotOverlay,
      })
    ) {
      this.copilotOverlayOpen = false;
    }
    // Deep links to Setup while a gateway is connected land on the fleet
    // instead — the page's job is already done.
    if (this.route === 'onboarding' && this.connection === 'connected') {
      this.route = 'fleet';
      navigateHash('#fleet', 'replace');
    }
    this.slotParam = '';
    this.configParam = '';
  }

  private defaultRouteForEmptyHash(): Route {
    if (
      gateway.isGlobalAdmin ||
      (gateway.connectionState !== 'connected' && getResourceIsGlobalAdmin())
    )
      return this.featureFlags.copilot ? 'copilot' : 'fleet';
    if (isDesktopClient()) return 'fleet';
    const env = (import.meta as ImportMetaWithEnv).env;
    const devGatewayPort = env.DEV ? env.VITE_FARMSLOT_DEV_GATEWAY_PORT : undefined;
    const source = resolveGatewayConnectionSource(
      env.VITE_FARMSLOT_GATEWAY_URL,
      location,
      localStorage.getItem(GATEWAY_CANDIDATES_STORAGE_KEY),
      localStorage.getItem(GATEWAY_URL_STORAGE_KEY),
      localStorage.getItem(GATEWAY_SOURCE_STORAGE_KEY),
      devGatewayPort,
    );
    return source === 'implicit' ? 'onboarding' : 'fleet';
  }

  private getRouteFromHash(): Route {
    this.parseHash();
    return this.route;
  }

  private isDevCaptureHash(raw: string) {
    const hash = raw.split('?')[0];
    if (hash !== 'dev' && !hash.startsWith('dev/')) return false;
    const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '';
    const params = new URLSearchParams(query);
    return (
      params.get('capture') === '1' || params.get('demo') === '1' || params.get('focus') === '1'
    );
  }

  private navigate(route: Route) {
    navigateHash(`#${route}`);
  }

  private syncState(s: AppState) {
    if (this.shownWorkspaceAccess !== 'farm') {
      if (this.commandPaletteOpen) this.commandPaletteOpen = false;
      if (this.copilotOverlayOpen) this.copilotOverlayOpen = false;
    }
    const principalId = gateway.authenticatedPrincipalId;
    if (principalId !== this.devicesPrincipalId) {
      this.devicesPrincipalId = principalId;
      this.personDevices = null;
      this.devicesError = '';
    }
    this.summary = s.fleet?.summary ?? null;
    this.fleetSlots = s.fleet?.slots ?? [];
    const currentGatewayUrl = gateway.gatewayUrl;
    const gatewayUrlChanged = currentGatewayUrl !== this.authDraftGatewayUrl;
    this.authSecret = nextSignInSecret(
      this.authSecret,
      this.connection,
      s.connection,
      gateway.authError?.code,
      this.authDraftGatewayUrl,
      currentGatewayUrl,
    );
    if (gatewayUrlChanged) {
      this.authUsername = '';
      this.authUsernameRequested = false;
      this.authDraftGatewayUrl = currentGatewayUrl;
    }
    // The Setup page exists to establish a connection — once one is live,
    // showing it again only confuses; move the operator to the fleet.
    if (s.connection === 'connected' && this.connection !== 'connected') {
      this.authSaveError = '';
      this.authAttempted = false;
      if (this.route === 'onboarding') this.navigate('fleet');
    }
    this.connection = s.connection;
    this.hydrated = isFullyHydrated(s.hydrated);
    this.githubQuota = s.githubQuota;
    const evidenceOnly = evidenceOnlyDecisionIds(s.decisions);
    this.decisionCount = s.decisions.filter((decision) => !evidenceOnly.has(decision.id)).length;
    this.violationCount = s.violations.length;
    this.runs = s.runs;
    this.globalFilters = s.globalFilters;
  }

  private async submitGatewayAuth(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.authSecret.trim() || this.authSaving) return;
    if (this.authDraftGatewayUrl !== gateway.gatewayUrl) {
      this.authSecret = '';
      this.authUsername = '';
      this.authUsernameRequested = false;
      this.authDraftGatewayUrl = gateway.gatewayUrl;
      this.authSaveError = 'Gateway endpoint changed. Re-enter your credentials for this gateway.';
      return;
    }
    this.authSaving = true;
    this.authSaveError = '';
    this.authAttempted = true;
    try {
      // A password is sent as typed: never trimmed, and never saved by this form.
      await gateway.signIn(
        this.authSecret,
        this.authUsername.trim() || undefined,
        isDesktopClient() ? this.authRememberMe : undefined,
      );
      gateway.connect();
    } catch (error) {
      this.authSaveError = error instanceof Error ? error.message : 'Unable to save credentials.';
    } finally {
      this.authSaving = false;
    }
  }

  private async signOut(): Promise<void> {
    if (this.signingOut) return;
    this.signingOut = true;
    this.authSaveError = '';
    try {
      const scopeId = getEditorDraftScopeId();
      const drafts = scopeId ? await getEditorDrafts() : undefined;
      this.signOutUnsavedDrafts = scopeId && drafts ? await drafts.countUnsaved(scopeId) : 0;
      await confirmAccountSignOut(
        () => this.confirmSignOut(),
        async () => {
          // Drafts rule 6: the confirmation named the unsaved count; signing out deletes them,
          // and the scope takes no draft until a connection opened after the sign-out.
          if (scopeId && drafts) await retireDraftScope(drafts, scopeId, () => gateway.signOut());
          else await gateway.signOut();
          this.authSecret = '';
          this.pairingOpen = false;
          this.pairingQrDataUrl = '';
          this.pairingPayload = null;
          this.pairingLinkStatus = '';
          this.navigate('fleet');
        },
      );
    } catch (error) {
      this.authSaveError = error instanceof Error ? error.message : 'Unable to sign out.';
    } finally {
      this.signingOut = false;
      this.signOutUnsavedDrafts = 0;
    }
  }

  private devicesPrincipalId: string | null = null;

  private async loadPersonDevices(): Promise<void> {
    this.devicesLoading = true;
    this.devicesError = '';
    try {
      this.personDevices = await gateway.signedInDevices();
    } catch (error) {
      this.devicesError =
        error instanceof Error ? error.message : 'Unable to load signed-in devices.';
    } finally {
      this.devicesLoading = false;
    }
  }

  private async revokePersonDevice(device: PersonDeviceSession): Promise<void> {
    this.revokeTarget = device;
    await this.updateComplete;
    try {
      await confirmAccountSignOut(
        () => this.confirmSignOut(),
        async () => {
          await gateway.revokeDevice(device.id);
          this.personDevices = null;
          if (gateway.connectionState === 'connected') await this.loadPersonDevices();
        },
      );
    } catch (error) {
      this.devicesError =
        error instanceof Error ? error.message : 'Unable to sign out that device.';
    } finally {
      this.revokeTarget = null;
    }
  }

  private confirmSignOut(): Promise<boolean> {
    const dialog = this.querySelector<HTMLDialogElement>(
      '[data-testid="account-sign-out-confirmation"]',
    );
    if (!dialog) throw new Error('Sign-out confirmation is unavailable.');
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'sign-out'), {
        once: true,
      });
      dialog.returnValue = '';
      dialog.showModal();
    });
  }

  /** Drafts rule 6: a principal change deleted the previous account's unsaved drafts. */
  private renderDraftNotice() {
    const deleted = getDeletedDraftCount();
    return deleted
      ? html`<div
          class="fa-draft-notice"
          role="status"
          data-testid="drafts-deleted-notice"
          data-count=${deleted}
        >
          ${deleted} unsaved ${deleted === 1 ? 'edit' : 'edits'} from the previous account
          ${deleted === 1 ? 'was' : 'were'} deleted.
          <button @click=${() => dismissDeletedDraftNotice()}>Dismiss</button>
        </div>`
      : nothing;
  }

  private renderAccountControl() {
    // Revoking another device leaves this device's drafts alone.
    const confirmation = accountSignOutConfirmation(
      'Command Center',
      this.revokeTarget ? 0 : this.signOutUnsavedDrafts,
    );
    return html` <style>
        .fa-account-menu summary {
          list-style: none;
          cursor: pointer;
          color: var(--color-text-muted, #92929f);
          font-size: 18px;
          padding: 8px;
        }
        .fa-account-menu summary::-webkit-details-marker {
          display: none;
        }
        .fa-account-options {
          position: fixed;
          bottom: 16px;
          left: ${this._sidebarExpanded ? this._sidebarWidth + 8 : 56}px;
          z-index: 100;
          min-width: 200px;
          padding: 14px;
          border: 1px solid var(--color-border, #393945);
          border-radius: 8px;
          background: var(--color-bg-surface, #181820);
          color: var(--color-text-primary, #e8e8ee);
          box-shadow: 0 8px 24px #0005;
        }
        .fa-account-options p {
          font-size: 12px;
          margin: 0 0 10px;
        }
        .fa-account-options button,
        .fa-account-confirm button {
          background: transparent;
          color: inherit;
          border: 1px solid var(--color-border, #494955);
          border-radius: 6px;
          padding: 6px 10px;
          cursor: pointer;
        }
        .fa-account-confirm {
          margin: auto;
          max-width: 360px;
          padding: 24px;
          background: var(--color-bg-surface, #181820);
          color: var(--color-text-primary, #e8e8ee);
          border: 1px solid var(--color-border, #494955);
          border-radius: 10px;
        }
        .fa-account-confirm::backdrop {
          background: #0009;
        }
        .fa-draft-notice {
          position: fixed;
          right: 12px;
          bottom: 8px;
          z-index: 200;
          padding: 6px 10px;
          border: 1px solid #70551e;
          border-radius: 4px;
          background: #241d10;
          color: #f2cf83;
          font-size: 12px;
        }
        .fa-account-confirm h2 {
          margin: 0;
          font-size: 18px;
        }
        .fa-account-confirm p {
          font-size: 14px;
          line-height: 1.5;
        }
        .fa-account-confirm form {
          display: flex;
          gap: 8px;
          justify-content: flex-end;
        }
        .fa-account-confirm button[value='sign-out'] {
          color: #f59b98;
        }
      </style>
      <details class="fa-account-menu">
        <summary class="fa-nav-btn" aria-label="Account" title="Account" data-testid="account-menu">
          ⋯
        </summary>
        <div class="fa-account-options">
          <p>${personSessionCaption(gateway.personSession) || 'Account'}</p>
          <button
            type="button"
            data-testid="account-sign-out"
            ?disabled=${this.signingOut}
            title=${ACCOUNT_SESSION_CONTROL.description}
            @click=${() => void this.signOut()}
          >
            Sign out…
          </button>
          ${gateway.personSession
            ? html`
                <button
                  data-testid="signed-in-devices"
                  ?disabled=${this.devicesLoading}
                  @click=${() => void this.loadPersonDevices()}
                >
                  Signed-in devices
                </button>
                ${this.personDevices?.map(
                  (device) =>
                    html`<div data-testid="signed-in-device">
                      <p>
                        ${personSessionCaption(device)}${device.id === gateway.personSession?.id
                          ? ' · This device'
                          : ''}
                      </p>
                      ${device.revokedAt
                        ? html`<span>Signed out</span>`
                        : html`<button
                            data-testid="revoke-device"
                            @click=${() => void this.revokePersonDevice(device)}
                          >
                            Sign out ${device.deviceName}…
                          </button>`}
                    </div>`,
                )}
                ${this.devicesError ? html`<p role="alert">${this.devicesError}</p>` : nothing}
              `
            : nothing}
          ${this.authSaveError ? html`<p role="alert">${this.authSaveError}</p>` : nothing}
        </div>
      </details>
      <dialog
        class="fa-account-confirm"
        data-testid="account-sign-out-confirmation"
        aria-labelledby="sign-out-title"
      >
        <h2 id="sign-out-title">
          ${this.revokeTarget ? `Sign out ${this.revokeTarget.deviceName}?` : confirmation.title}
        </h2>
        <p>${confirmation.message}</p>
        ${confirmation.drafts
          ? html`<p
              data-testid="account-sign-out-drafts"
              data-count=${this.revokeTarget ? 0 : this.signOutUnsavedDrafts}
            >
              ${confirmation.drafts}
            </p>`
          : nothing}
        <form method="dialog">
          <button value="cancel" autofocus data-testid="account-sign-out-cancel">
            ${confirmation.cancel}
          </button>
          <button value="sign-out" data-testid="account-sign-out-confirm">
            ${confirmation.confirm}
          </button>
        </form>
      </dialog>`;
  }

  private openPairingPanel() {
    this.pairingOpen = true;
    this.pairingAuthorityKind = '';
    this.pairingExistingPrincipalId = '';
    this.pairingError = '';
    this.pairingListenWarning = '';
    this.pairingCandidateStatus = '';
    this.pairingSelectedTargetUrls = [];
    this.pairingIncludeLanGateway = false;
    this.pairingIncludeRemoteGateway = false;
    this.pairingSelectionTouched = false;
    this.pairingLanUrlTouched = false;
    this.pairingQrDataUrl = '';
    this.pairingPayload = null;
    this.pairingLinkStatus = '';
    this.pairingExpiresAt = '';
    void this.refreshPairingCandidates();
    void this.refreshPairingPrincipals();
    void this.refreshPairingListenWarning();
  }

  private async refreshPairingListenWarning() {
    this.pairingListenLoading = true;
    const owner = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    try {
      if (gateway.connectionState !== 'connected') throw new Error('Gateway is disconnected.');
      const read = await this.updateQuery.retry();
      if (owner !== getResourceWorkspaceKey() || connection !== gateway.resourceConnectionId)
        return;
      // Listen metadata is a live gateway fact. An origin-fetch error cannot disable LAN pairing;
      // a transport/read failure still refuses the older retained listen snapshot.
      if (!read.data || (read.error && read.error.code !== read.data.observation?.error?.code))
        throw new Error(
          read.error?.message ?? 'Current gateway listen information is unavailable.',
        );
      this.pairingListenWarning = pairingListenWarning(read.data.listen);
    } catch (err) {
      this.pairingListenWarning = `Could not read gateway listen address (${err instanceof Error ? err.message : 'unknown error'}). Retry before generating a LAN pairing QR.`;
    } finally {
      this.pairingListenLoading = false;
    }
  }

  private closePairingPanel() {
    this.pairingOpen = false;
  }

  private invalidatePairingQr() {
    this.pairingQrDataUrl = '';
    this.pairingPayload = null;
    this.pairingLinkStatus = '';
    this.pairingExpiresAt = '';
    this.pairingProfileCount = 0;
  }

  private async refreshPairingCandidates() {
    try {
      const port =
        pairingCandidatePort(this.pairingLanGatewayUrl) ?? pairingCandidatePort(gateway.gatewayUrl);
      const result = await gateway.request<PairingCandidatesResult>(Methods.PAIRING_CANDIDATES, {
        ...(port ? { port } : {}),
      });
      this.pairingDetectedTargets = [...result.candidates]
        .sort((a, b) => pairingCandidateRank(a) - pairingCandidateRank(b))
        .map((candidate) => ({
          gatewayUrl: candidate.gatewayUrl,
          kind: candidate.kind,
          profileName: candidate.profileName,
          ...(candidate.viaProxy ? { viaProxy: true } : {}),
          ...(candidate.directTls ? { directTls: true } : {}),
        }));
      const defaultTarget = this.pairingDetectedTargets[0];
      const nextSelection = resolveRefreshedPairingSelection({
        touched: this.pairingSelectionTouched,
        current: {
          selectedTargetUrls: this.pairingSelectedTargetUrls,
          includeLanGateway: this.pairingIncludeLanGateway,
          includeRemoteGateway: this.pairingIncludeRemoteGateway,
        },
        defaultTargetUrl: defaultTarget?.gatewayUrl,
        lanGatewayUrl: this.pairingLanGatewayUrl,
        remoteGatewayUrl: this.pairingRemoteGatewayUrl,
      });
      this.pairingSelectedTargetUrls = nextSelection.selectedTargetUrls;
      this.pairingIncludeLanGateway = nextSelection.includeLanGateway;
      this.pairingIncludeRemoteGateway = nextSelection.includeRemoteGateway;
      const hasTailscale = result.candidates.some((candidate) => candidate.kind === 'tailnet');
      this.pairingCandidateStatus = result.candidates.length
        ? `Detected ${result.candidates.length} gateway URL${result.candidates.length === 1 ? '' : 's'}${hasTailscale ? ', including Tailscale' : ''}. Select only the profiles this device should use.`
        : 'No LAN/Tailscale gateway URLs auto-detected; use the fields below.';
      if (!this.pairingLanGatewayUrl.trim() && !this.pairingLanUrlTouched) {
        this.pairingLanGatewayUrl =
          result.candidates.find((candidate) => candidate.kind === 'lan')?.gatewayUrl ?? '';
      }
    } catch (err) {
      this.pairingDetectedTargets = [];
      const fallbackSelection = resolveRefreshedPairingSelection({
        touched: this.pairingSelectionTouched,
        current: {
          selectedTargetUrls: this.pairingSelectedTargetUrls,
          includeLanGateway: this.pairingIncludeLanGateway,
          includeRemoteGateway: this.pairingIncludeRemoteGateway,
        },
        defaultTargetUrl: undefined,
        lanGatewayUrl: this.pairingLanGatewayUrl,
        remoteGatewayUrl: this.pairingRemoteGatewayUrl,
      });
      this.pairingSelectedTargetUrls = fallbackSelection.selectedTargetUrls;
      this.pairingIncludeLanGateway = fallbackSelection.includeLanGateway;
      this.pairingIncludeRemoteGateway = fallbackSelection.includeRemoteGateway;
      this.pairingCandidateStatus = `Could not auto-detect LAN/Tailscale URLs: ${err instanceof Error ? err.message : 'unknown error'}`;
    }
  }

  private async refreshPairingPrincipals() {
    this.pairingPrincipalStatus = 'Loading principals…';
    try {
      const [principalResult, credentialResult] = await Promise.all([
        gateway.request<PrincipalListResult>(Methods.PRINCIPAL_LIST, {}),
        gateway.request<CredentialListResult>(Methods.CREDENTIAL_LIST, {
          includeRevoked: false,
        }),
      ]);
      this.pairingManagedPrincipals = principalResult.principals
        .filter((principal) => principal.subject.type !== 'node')
        .sort((a, b) => {
          const byName = a.subject.displayName.localeCompare(b.subject.displayName);
          return byName || a.id.localeCompare(b.id);
        });
      this.pairingCredentials = credentialResult.credentials;
      this.pairingExistingPrincipals = this.pairingManagedPrincipals.filter(
        (principal) => principal.roles.length > 0,
      );
      if (
        !this.pairingExistingPrincipals.some(
          (principal) => principal.id === this.pairingExistingPrincipalId,
        )
      ) {
        this.pairingExistingPrincipalId = '';
      }
      this.pairingPrincipalStatus = this.pairingExistingPrincipals.length
        ? ''
        : 'No operator or admin principals are available.';
    } catch (error) {
      this.pairingExistingPrincipals = [];
      this.pairingManagedPrincipals = [];
      this.pairingCredentials = [];
      this.pairingExistingPrincipalId = '';
      this.pairingPrincipalStatus = `Could not load principals: ${error instanceof Error ? error.message : 'unknown error'}`;
    }
  }

  private async revokePairingCredential(credential: CredentialListResult['credentials'][number]) {
    if (
      !window.confirm(
        `Revoke ${credential.displayName}? Devices using this credential will disconnect.`,
      )
    ) {
      return;
    }
    this.pairingAccessBusyCredentialId = credential.id;
    this.pairingPrincipalStatus = `Revoking ${credential.displayName}…`;
    try {
      await gateway.request(Methods.CREDENTIAL_REVOKE, { credentialId: credential.id });
      await this.refreshPairingPrincipals();
    } catch (error) {
      await this.refreshPairingPrincipals();
      this.pairingPrincipalStatus = `Could not revoke ${credential.displayName}: ${error instanceof Error ? error.message : 'unknown error'}`;
    } finally {
      this.pairingAccessBusyCredentialId = '';
    }
  }

  private setPairingTargetSelected(gatewayUrl: string, selected: boolean) {
    this.pairingSelectionTouched = true;
    this.pairingSelectedTargetUrls = selected
      ? [...new Set([...this.pairingSelectedTargetUrls, gatewayUrl])]
      : this.pairingSelectedTargetUrls.filter((candidate) => candidate !== gatewayUrl);
    this.invalidatePairingQr();
  }

  private async createCompanionPairing(event?: Event) {
    event?.preventDefault();
    const targets = [
      ...this.pairingDetectedTargets.filter((target) =>
        this.pairingSelectedTargetUrls.includes(target.gatewayUrl),
      ),
      ...(this.pairingIncludeLanGateway
        ? [
            {
              profileName: DEFAULT_LAN_PAIRING_PROFILE_NAME,
              gatewayUrl: this.pairingLanGatewayUrl.trim(),
            },
          ]
        : []),
      ...(this.pairingIncludeRemoteGateway
        ? [
            {
              profileName: this.pairingProfileName.trim() || DEFAULT_PAIRING_PROFILE_NAME,
              gatewayUrl: this.pairingRemoteGatewayUrl.trim(),
            },
          ]
        : []),
    ].filter((target, index, allTargets) => {
      if (!target.gatewayUrl) return false;
      return (
        allTargets.findIndex((candidate) => candidate.gatewayUrl === target.gatewayUrl) === index
      );
    });
    if (targets.length === 0) {
      this.pairingError = 'Select a detected profile or enable a custom LAN or remote profile.';
      return;
    }
    const invalidTarget = targets.find(
      (target) => !target.gatewayUrl.startsWith('ws://') && !target.gatewayUrl.startsWith('wss://'),
    );
    if (invalidTarget) {
      this.pairingError = `${invalidTarget.profileName} URL must start with ws:// or wss://`;
      return;
    }
    let authority: PairingAuthority;
    try {
      authority = pairingAuthorityFromSelection(
        this.pairingAuthorityKind,
        this.pairingExistingPrincipalId,
        this.pairingNewServiceName,
        this.pairingNewServiceRole,
      );
    } catch (error) {
      this.pairingError = error instanceof Error ? error.message : 'Invalid pairing authority';
      return;
    }
    await this.refreshPairingListenWarning();
    const needsLocalGatewayReachable = targets.some((target) =>
      pairingTargetNeedsRemoteListen(target),
    );
    if (needsLocalGatewayReachable && this.pairingListenWarning) {
      this.pairingError = this.pairingListenWarning;
      return;
    }

    this.pairingBusy = true;
    this.pairingError = '';
    this.pairingQrDataUrl = '';
    this.pairingPayload = null;
    this.pairingLinkStatus = '';
    this.pairingExpiresAt = '';
    this.pairingProfileCount = 0;
    try {
      const primaryTarget = targets[0]!;
      const pairing = await gateway.request<PairingCreateResult>(Methods.PAIRING_CREATE, {
        gatewayUrl: primaryTarget.gatewayUrl,
        profileName: primaryTarget.profileName,
        ttlSeconds: 180,
        authority,
      });
      const payload = buildGatewayPairingQrPayload(pairing, targets);
      this.pairingQrDataUrl = await QRCode.toDataURL(JSON.stringify(payload), {
        errorCorrectionLevel: 'M',
        margin: 2,
        scale: 6,
      });
      this.pairingExpiresAt = pairing.expiresAt;
      this.pairingProfileCount = payload.profiles.length;
      this.pairingPayload = payload;
      // Past its expiry the gateway refuses the code, so the QR and its link give way to a note.
      setTimeout(
        () => {
          if (this.pairingPayload === payload) this.pairingPayload = null;
        },
        Math.max(0, Date.parse(pairing.expiresAt) - Date.now()),
      );
    } catch (err) {
      this.pairingError = err instanceof Error ? err.message : 'Failed to create pairing QR';
    } finally {
      this.pairingBusy = false;
    }
  }

  /** The QR as a link, for a device on adb or a phone that shows this page: same code and expiry. */
  private renderPairingLink() {
    if (!this.pairingPayload) return nothing;
    const link = buildGatewayPairingLink(this.pairingPayload, this.pairingLinkScheme);
    // The link holds only URL-safe characters, so single quotes keep it whole in the device shell.
    const adbCommand = `adb shell "am start -a android.intent.action.VIEW -d '${link}'"`;
    return html`
      <div class="pairing-link">
        <select
          aria-label="Companion build"
          @change=${(event: Event) => {
            this.pairingLinkScheme = (event.target as HTMLSelectElement)
              .value as CompanionAppScheme;
            this.pairingLinkStatus = '';
          }}
        >
          ${COMPANION_APP_SCHEMES.map(
            (scheme) =>
              html`<option value=${scheme} ?selected=${scheme === this.pairingLinkScheme}>
                ${COMPANION_BUILD_LABELS[scheme]}
              </option>`,
          )}
        </select>
        <a href=${link}>Open in Companion</a>
        <button type="button" @click=${() => void this.copyPairingText(link, 'Link copied')}>
          Copy link
        </button>
        <button
          type="button"
          @click=${() => void this.copyPairingText(adbCommand, 'adb command copied')}
        >
          Copy adb command
        </button>
        ${this.pairingLinkStatus
          ? html`<span class="pairing-link-status">${this.pairingLinkStatus}</span>`
          : nothing}
      </div>
    `;
  }

  private async copyPairingText(text: string, done: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.pairingLinkStatus = done;
    } catch (error) {
      this.pairingLinkStatus = `Copy failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private renderPinnedSlotsNav() {
    const pins = this.filteredPinnedSlots();
    const hiddenCount = this.pinnedSlots.length - pins.length;
    if (!this._sidebarExpanded) return nothing;
    return html`
      <div class="fa-active-runs" aria-label="Pinned workspaces">
        <div class="fa-active-runs-head">
          <span>Pinned workspaces</span>
          <span>${pins.length}${hiddenCount > 0 ? `/${this.pinnedSlots.length}` : ''}</span>
        </div>
        ${this.renderWorkerReadStatus()}
        ${pins.length === 0
          ? html`<div class="fa-active-runs-empty">
              ${hiddenCount > 0 ? 'hidden by filters' : 'none'}
            </div>`
          : html`${repeat(
              pins,
              (pin) =>
                'runId' in pin
                  ? `run:${pin.runId}`
                  : 'nativeSessionId' in pin
                    ? `native:${pin.executionNodeId}:${pin.nativeSessionId}`
                    : `slot:${pin.slotId}`,
              (pin) => this.renderPinnedSlotShortcut(pin),
            )}`}
      </div>
    `;
  }

  private filteredPinnedSlots(): PinnedWorkspacePreference[] {
    const { projects, machines } = this.globalFilters;
    if (projects.length === 0 && machines.length === 0) return this.pinnedSlots;
    const localGatewayMachine = resolveLocalGatewayMachine(this.fleetSlots);
    return this.pinnedSlots.filter((pin) => {
      if ('nativeSessionId' in pin) {
        return isPinnedNativeSessionVisible(pin, this.globalFilters, localGatewayMachine);
      }
      const workspace =
        'runId' in pin
          ? this.runs.find((run) => run.id === pin.runId)
          : this.fleetSlots.find((slot) => slot.slot === pin.slotId);
      if (!workspace) return false;
      const machine =
        'machine' in workspace ? workspace.machine : workspace.reviewWorkspace?.machine;
      if (projects.length > 0 && !projects.includes(workspace.project)) return false;
      if (machines.length > 0 && (!machine || !machines.includes(machine))) return false;
      return true;
    });
  }

  private tmuxWorkerForSlot(slot: SlotStatus | undefined): TmuxWorkerSummary | null {
    if (!slot) return null;
    const workers = this.tmuxWorkers.filter(
      (worker) =>
        worker.linkedSlotId === slot.slot ||
        (worker.ref.nodeId === slot.machine && worker.ref.session === slot.slot),
    );
    return (
      workers.sort(
        (a, b) =>
          this.tmuxWorkerRank(b) - this.tmuxWorkerRank(a) ||
          (b.lastChangedAt ?? 0) - (a.lastChangedAt ?? 0),
      )[0] ?? null
    );
  }

  private tmuxWorkerRank(worker: TmuxWorkerSummary): number {
    const state = worker.status.state;
    const source = worker.status.source;
    const isRunnerSignal = source === 'hook' || source === 'statusline' || source === 'task-file';
    const signalScore = isRunnerSignal && !worker.status.stale ? 1000 : 0;
    const stateScore =
      state === 'active'
        ? 500
        : state === 'waiting'
          ? 400
          : state === 'stale'
            ? 300
            : state === 'idle'
              ? 100
              : 0;
    const attentionScore = worker.status.requiresAttention ? 800 : 0;
    const activePaneScore = worker.active ? 20 : 0;
    return signalScore + attentionScore + stateScore + activePaneScore;
  }

  private pinnedSlotWorkerStatus(worker: TmuxWorkerSummary | null): string {
    if (!worker) return 'unknown';
    const source = worker.status.source;
    const state = worker.status.state;
    const isRunnerSignal = source === 'hook' || source === 'statusline' || source === 'task-file';
    if (isRunnerSignal && !worker.status.stale && worker.status.confidence !== 'low') {
      return state ?? 'unknown';
    }
    if (source === 'tmux') {
      if (state === 'active' || state === 'waiting' || state === 'stale') return state;
      if (state === 'idle') return 'unknown';
    }
    return 'unknown';
  }

  private pinnedSlotWorkerColor(status: string): string {
    if (status === 'needs attention') return '#ffcc00';
    if (status === 'active') return '#00ff88';
    if (status === 'waiting') return '#ffcc00';
    if (status === 'idle') return '#8888a0';
    if (status === 'stale') return '#f97316';
    return '#777';
  }

  private pinnedSlotNeedsAttention(worker: TmuxWorkerSummary | null): boolean {
    return worker?.status.requiresAttention === true;
  }

  private pinnedSlotWorkerTitle(worker: TmuxWorkerSummary | null): string {
    if (!worker) return 'No retained structured runner signal for this slot';
    const signal = `${worker.status.source}/${worker.status.confidence}`;
    const attention = worker.status.requiresAttention
      ? ` · needs attention (${worker.status.attentionReason ?? 'runner stopped'})`
      : '';
    if (worker.status.source === 'tmux') {
      return `${worker.status.label} · ${signal} · tmux pane detected; no activity signal${attention}`;
    }
    if (worker.status.source === 'inferred') {
      return `${worker.status.label} · ${signal} · inferred, not a runner signal${attention}`;
    }
    return `${worker.status.label} · ${signal}${attention}`;
  }

  private pinnedSlotRun(
    slotId: string,
    currentRunId?: string | null,
    slotBusy = false,
  ): RunListRow | null {
    if (currentRunId) {
      const current = this.runs.find((candidate) => candidate.id === currentRunId);
      // During a slot's run transition, current_run_id can still point at the
      // PREVIOUS (terminal) run while the slot is already busy preparing the
      // next one. Rendering that done run's "complete" pipeline on a busy slot
      // is misleading, so skip it and fall through to the active-run match.
      if (current && !(slotBusy && isTerminalRunStatus(current.status))) return current;
    }
    if (this.route === 'run') {
      const selected = this.runs.find(
        (candidate) => candidate.id === this.runParam && candidate.slotId === slotId,
      );
      if (selected) return selected;
    }
    return (
      this.runs.find(
        (candidate) => candidate.slotId === slotId && hasUnsettledRunExecution(candidate),
      ) ?? null
    );
  }

  private renderPinnedNativeSessionShortcut(pin: PinnedNativeSessionPreference) {
    const view = resolvePinnedNativeSessionDisplay(pin, {
      nativeSessions: this.pinnedNativeSessionsByKey,
      copilotSession: this.pinnedCopilotSession,
      route: this.route,
      nativeSessionParam: this.nativeSessionParam,
      nativeNodeParam: this.nativeNodeParam,
    });
    return guard(
      [
        pin,
        view.displayLabel,
        view.summary,
        view.statusLabel,
        view.statusColor,
        view.needsAttention,
        view.badge,
        view.href,
        view.selected,
        view.title,
      ],
      () => html`
        <div class="fa-active-run-wrap" data-pinned-native-session=${pin.nativeSessionId}>
          <a
            class="fa-active-run ${view.selected ? 'active' : ''} ${view.needsAttention
              ? 'needs-attention'
              : ''}"
            href=${view.href}
            title=${view.title}
          >
            <div class="fa-active-run-top">
              <span class="fa-active-run-ticket">${view.displayLabel}</span>
              <span
                class="fa-active-run-flow"
                style=${view.isCopilot ? '--flow-color:#818cf8' : '--flow-color:#34d399'}
                >${view.badge}</span
              >
            </div>
            <div class="fa-active-run-summary">${view.summary}</div>
            <div class="fa-active-run-meta">
              <span
                class="fa-active-run-worker"
                style="--worker-color:${view.statusColor}"
                title=${`Session status: ${view.statusLabel}`}
              >
                <span class="fa-active-run-worker-dot"></span>${view.statusLabel}
              </span>
              <span>${view.executionNodeId}</span>
            </div>
          </a>
          <button
            class="fa-active-run-unpin"
            title=${`Unpin ${view.displayLabel}`}
            aria-label=${`Unpin ${view.displayLabel}`}
            @click=${(event: Event) => {
              event.preventDefault();
              event.stopPropagation();
              unpinWorkspace(pin);
            }}
          >
            ×
          </button>
        </div>
      `,
    );
  }

  private renderPinnedSlotShortcut(pin: PinnedWorkspacePreference) {
    if ('nativeSessionId' in pin) {
      return this.renderPinnedNativeSessionShortcut(pin);
    }
    const slotId = 'slotId' in pin ? pin.slotId : undefined;
    const runId = 'runId' in pin ? pin.runId : undefined;
    const slot = this.fleetSlots.find((candidate) => candidate.slot === slotId);
    const run = runId
      ? (this.runs.find((candidate) => candidate.id === runId) ?? null)
      : this.pinnedSlotRun(slotId!, slot?.currentRunId, slot?.lifecycle === 'busy');
    const selected =
      (this.route === 'slot' && slotId === this.slotParam) ||
      (this.route === 'terminal' && runId === this.terminalRunParam) ||
      (this.route === 'run' && !!run && run.id === this.runParam);
    const worker = runId
      ? (this.tmuxWorkers.find((worker) => worker.linkedRunId === runId) ?? null)
      : this.tmuxWorkerForSlot(slot);
    const displayLabel =
      pin.label?.trim() || (runId ? run?.ticketOrPr || `Review ${runId.slice(0, 8)}` : slotId);
    const needsAttention =
      this.pinnedSlotNeedsAttention(worker) ||
      Boolean(runId && run?.decisions?.some((decision) => !decision.resolvedAt));
    const workerStatus = runId
      ? (run?.status ?? 'unavailable')
      : needsAttention
        ? 'needs attention'
        : this.pinnedSlotWorkerStatus(worker);
    const statusColor = needsAttention
      ? '#ffcc00'
      : runId && run
        ? runStatusColor(run.status)
        : this.pinnedSlotWorkerColor(workerStatus);
    const machine = slot?.machine ?? run?.reviewWorkspace?.machine;
    const href = runId
      ? !run?.reviewWorkspace || run.reviewWorkspace.cleanedAt
        ? `#run/${encodeURIComponent(runId)}`
        : `#terminal?run=${encodeURIComponent(runId)}`
      : `#slot/${slotId}${run ? `?runId=${encodeURIComponent(run.id)}` : ''}`;
    return guard(
      [
        pin,
        slotId,
        runId,
        run,
        selected,
        displayLabel,
        needsAttention,
        workerStatus,
        statusColor,
        machine,
        href,
        slot?.phase,
        slot?.branch,
        Boolean(worker),
        worker?.status.source,
        worker?.status.confidence,
        this.pinnedSlotWorkerTitle(worker),
      ],
      () => html`
        <div class="fa-active-run-wrap">
          <a
            class="fa-active-run ${selected ? 'active' : ''} ${needsAttention
              ? 'needs-attention'
              : ''}"
            href=${href}
            title=${`${slotId ?? runId}${pin.label ? ` · ${pin.label}` : ''}${run ? ` · ${run.ticketOrPr}` : ''}`}
          >
            <div class="fa-active-run-top">
              <span class="fa-active-run-ticket">${displayLabel}</span>
              ${machine || pin.label
                ? html`<span class="fa-active-run-flow" style="--flow-color:#94a3b8"
                    >${machine}</span
                  >`
                : nothing}
            </div>
            <div class="fa-active-run-summary">
              ${run
                ? renderRunTitle(run)
                : slot?.branch || (runId ? 'Saved review workspace' : 'Slot not in current fleet')}
            </div>
            <div class="fa-active-run-meta">
              <span
                class="fa-active-run-worker"
                style="--worker-color:${statusColor}"
                title=${runId ? `Run status: ${workerStatus}` : this.pinnedSlotWorkerTitle(worker)}
              >
                <span class="fa-active-run-worker-dot"></span>${workerStatus}
              </span>
              ${worker
                ? html`<span>${worker.status.source}/${worker.status.confidence}</span>`
                : nothing}
              ${slot?.phase ? html`<span>${slot.phase}</span>` : nothing}
              ${slot?.branch ? html`<span>${slot.branch}</span>` : nothing}
              ${run && !runId ? html`<span>${run.status}</span>` : nothing}
            </div>
            ${run
              ? html`<run-pipeline-mini
                  class="fa-pinned-run-pipeline"
                  .run=${run}
                  .flowType=${run.flowType}
                ></run-pipeline-mini>`
              : nothing}
          </a>
          <button
            class="fa-active-run-unpin"
            title=${`Unpin ${displayLabel}`}
            aria-label=${`Unpin ${displayLabel}`}
            @click=${(event: Event) => {
              event.preventDefault();
              event.stopPropagation();
              unpinWorkspace(pin);
            }}
          >
            ×
          </button>
        </div>
      `,
    );
  }

  private applyOnboardingConnection(event: Event) {
    event.preventDefault();
    const raw = this.onboardingConnectInput.trim();
    if (!raw) {
      this.onboardingError = 'Paste a connect URL or gateway URL first.';
      return;
    }

    const hashIndex = raw.indexOf('#');
    if (raw.startsWith('#') || hashIndex >= 0) {
      const hash = raw.startsWith('#') ? raw : raw.slice(hashIndex);
      if (!hash.includes('connect=')) {
        this.onboardingError =
          'Connect URLs must include a #connect= or #doctor?connect= fragment.';
        return;
      }
      navigateHash(hash.startsWith('#doctor') ? hash : `#doctor?${hash.slice(1)}`);
      location.reload();
      return;
    }

    try {
      const normalized = normalizeGatewayWebSocketUrl(raw);
      localStorage.setItem(GATEWAY_URL_STORAGE_KEY, normalized);
      localStorage.setItem(GATEWAY_CANDIDATES_STORAGE_KEY, JSON.stringify([normalized]));
      localStorage.setItem(GATEWAY_SOURCE_STORAGE_KEY, 'stored');
      navigateHash('doctor');
      location.reload();
    } catch (err) {
      this.onboardingError = err instanceof Error ? err.message : 'Invalid gateway URL.';
    }
  }

  private renderOnboardingScreen(embedded = false) {
    if (isDesktopClient()) {
      return html`
        ${renderAppShellOnboardingStyles(embedded)}
        <section class="onboarding-shell">
          <div class="onboarding-inner">
            <div class="onboarding-actions">
              <a href="/settings">Open connection settings</a>
            </div>
          </div>
        </section>
      `;
    }
    return html`
      ${renderAppShellOnboardingStyles(embedded)}
      <section class="onboarding-shell">
        <div class="onboarding-inner">
          <div class="onboarding-hero">
            <div class="onboarding-kicker">First connection</div>
            <h1>Connect Command Center to a Farmslot gateway</h1>
            <p>
              No saved gateway connection was found in this browser. Start a local gateway, paste a
              generated connect URL, or continue manually if you already know where your gateway
              runs.
            </p>
          </div>

          <div class="onboarding-grid">
            <article class="onboarding-card">
              <h2>1. Install Farmslot</h2>
              <p>Use the one-line installer on the machine that should run the gateway.</p>
              <pre>
curl -fsSL https://raw.githubusercontent.com/deeeed/farmslot/main/install.sh | bash</pre
              >
            </article>

            <article class="onboarding-card">
              <h2>2. Start the gateway</h2>
              <p>From your checkout or workspace, start the local Command Center gateway.</p>
              <pre>farmslot up</pre>
              <p>For a repo checkout, the developer shortcut is:</p>
              <pre>bash scripts/dev.sh</pre>
            </article>

            <article class="onboarding-card onboarding-card-wide">
              <h2>3. Connect this browser</h2>
              <p>Paste the connect URL from <code>farmslot up</code>, or paste a gateway URL.</p>
              <form
                class="onboarding-connect"
                @submit=${(event: Event) => this.applyOnboardingConnection(event)}
              >
                <input
                  placeholder="https://farmslot.io/cc#connect=... or ws://localhost:7777"
                  .value=${this.onboardingConnectInput}
                  @input=${(event: InputEvent) => {
                    this.onboardingConnectInput = (event.target as HTMLInputElement).value;
                    this.onboardingError = '';
                  }}
                />
                <button type="submit">Connect</button>
              </form>
              ${this.onboardingError
                ? html`<div class="onboarding-error">${this.onboardingError}</div>`
                : nothing}
              <div class="onboarding-actions">
                <a href="#doctor">Open doctor</a>
                <a href="#fleet">Continue to fleet</a>
              </div>
            </article>
          </div>
        </div>
      </section>
    `;
  }

  private renderAuthScreen() {
    const gatewayError = gateway.authError;
    const authError = visibleSignInError({
      attempted: this.authAttempted,
      presentedCredential: gateway.presentedSignInProof,
      localError: this.authSaveError,
      gatewayError,
    });
    const showUsername = showSignInUsername(
      gateway.signInMethods,
      this.authUsernameRequested,
      gatewayError?.code,
    );
    return html`
      ${renderAppShellAuthStyles(this.connection === 'connected')}
      <form
        class="${this.connection === 'connected' ? 'connection-card' : 'auth-card'}"
        @submit=${(event: Event) => this.submitGatewayAuth(event)}
      >
        <div class="auth-title">
          ${this.connection === 'connected'
            ? 'Change gateway credentials'
            : 'Gateway authentication required'}
        </div>
        <div class="auth-copy">
          Sign in with your password, a pairing code, or a gateway token.
          ${isDesktopClient()
            ? 'Remembered credentials are encrypted using macOS Keychain.'
            : 'Passwords and pairing codes start an expiring device session; the password itself is never saved.'}
        </div>
        ${authError ? html`<div class="auth-error">${authError}</div>` : nothing}
        ${showUsername
          ? html`<input
              class="auth-username"
              type="text"
              autocomplete="username"
              autocapitalize="none"
              spellcheck="false"
              .value=${this.authUsername}
              placeholder="Username"
              aria-label="Username"
              @input=${(event: InputEvent) => {
                this.authDraftGatewayUrl = gateway.gatewayUrl;
                this.authUsername = (event.target as HTMLInputElement).value;
              }}
            />`
          : nothing}
        <input
          class="auth-input auth-secret"
          type="password"
          autocomplete="current-password"
          .value=${this.authSecret}
          placeholder=${SIGN_IN_FIELD_PLACEHOLDER}
          aria-label=${SIGN_IN_FIELD_PLACEHOLDER}
          @input=${(event: InputEvent) => {
            this.authDraftGatewayUrl = gateway.gatewayUrl;
            this.authSecret = (event.target as HTMLInputElement).value;
          }}
        />
        ${showUsername
          ? nothing
          : html`<button
              class="auth-switch-user"
              type="button"
              @click=${() => {
                this.authUsernameRequested = true;
              }}
            >
              Sign in as another user
            </button>`}
        ${isDesktopClient()
          ? html`<label class="auth-remember">
                <input
                  type="checkbox"
                  .checked=${this.authRememberMe}
                  @change=${(event: Event) => {
                    this.authRememberMe = (event.target as HTMLInputElement).checked;
                  }}
                />
                Remember me
              </label>
              <div class="auth-copy">Uncheck to keep credentials only until you quit.</div>`
          : nothing}
        <button
          class="auth-submit"
          type="submit"
          ?disabled=${!this.authSecret.trim() || this.authSaving}
        >
          Connect
        </button>
      </form>
    `;
  }

  private renderContent() {
    switch (this.route) {
      case 'onboarding':
        return this.renderOnboardingScreen(true);
      case 'copilot':
        return html`<chat-panel open .globalFilters=${this.globalFilters}></chat-panel>`;
      case 'native':
        return html`<native-session-view
          .initialSessionId=${this.nativeSessionParam}
          .initialExecutionNodeId=${this.nativeNodeParam}
        ></native-session-view>`;
      case 'fleet':
        return html`<fleet-canvas></fleet-canvas>`;
      case 'terminal':
        if (this.terminalLaunchParam)
          return html`<terminal-launch-view
            .selection=${this.terminalLaunchParam}
          ></terminal-launch-view>`;
        return html`<terminal-split-view
          .initialSlot=${this.terminalRunParam || hashParams().has('worker') ? '' : this.slotParam}
          .initialRun=${this.terminalRunParam}
        ></terminal-split-view>`;
      case 'devices':
        return html`<device-grid></device-grid>`;
      case 'dispatch':
        return html`<dispatch-wizard></dispatch-wizard>`;
      case 'plan':
        return html`<execution-plan-panel .initialTab=${'queue'}></execution-plan-panel>`;
      case 'roadmap':
        return html`<execution-plan-panel .initialTab=${'ideas'}></execution-plan-panel>`;
      case 'backlog':
        return html`<execution-plan-panel .initialTab=${'queue'}></execution-plan-panel>`;
      case 'work-graphs':
        return html`<execution-plan-panel .initialTab=${'graph'}></execution-plan-panel>`;
      case 'prs':
        return html`<pr-board></pr-board>`;
      case 'decisions':
        return html`<decision-inbox
          .selectedDecisionId=${this.decisionGateParam}
        ></decision-inbox>`;
      case 'runs':
        return html`<run-list></run-list>`;
      case 'drops':
        return html`<clipboard-panel></clipboard-panel>`;
      case 'run':
        return html`<run-detail .runId=${this.runParam}></run-detail>`;
      case 'family':
        return html`<family-observability
          .familyId=${this.familyParam}
          .initialRunId=${this.familyRunParam}
        ></family-observability>`;
      case 'run-compare':
        return html`<run-compare
          .runIdA=${this.compareIdA}
          .runIdB=${this.compareIdB}
        ></run-compare>`;
      case 'evals':
        return html`<eval-cockpit></eval-cockpit>`;
      case 'finetune':
        return html`<finetune-page></finetune-page>`;
      case 'intelligence':
        return html`<intelligence-incidents-panel></intelligence-incidents-panel>`;
      case 'analytics':
        return html`<analytics-panel></analytics-panel>`;
      case 'config':
        return html`<config-panel .initialPath=${this.configParam}></config-panel>`;
      case 'doctor':
        return html`<gateway-doctor></gateway-doctor>`;
      case 'slot':
        return html`<slot-view
          .slotId=${this.slotParam}
          @slot-back=${() => this.navigate('fleet')}
        ></slot-view>`;
      case 'dev':
        if (!this.devHarnessLoaded) {
          void this.loadDevHarness();
          return html`<hydrating-placeholder label="Loading dev harness"></hydrating-placeholder>`;
        }
        return html`<dev-harness></dev-harness>`;
    }
  }

  private renderMainContent() {
    const item = NAV_ITEMS.find((navItem) => navItem.route === this.route);
    if (item?.maturity !== 'alpha') {
      return html`<div class=${contentClassForRoute(this.route)}>${this.renderContent()}</div>`;
    }
    return html`
      <div class="fa-content fa-content--stacked">
        <div class="fa-route-alpha-banner" title=${ALPHA_COPY}>
          <span>ALPHA</span>
          <strong>${item.label}</strong>
          <em>${ALPHA_COPY}</em>
        </div>
        <div class="fa-screen-body">${this.renderContent()}</div>
      </div>
    `;
  }

  private renderPairingPanel() {
    if (!this.pairingOpen) return '';
    return html`
      <div class="pairing-overlay" @click=${() => this.closePairingPanel()}>
        <form
          class="pairing-card"
          @submit=${(event: Event) => this.createCompanionPairing(event)}
          @click=${(event: Event) => event.stopPropagation()}
        >
          <div class="pairing-header">
            <div>
              <div class="pairing-title">Gateway connection</div>
              <div class="pairing-copy">
                Review the current browser connection, then generate a short-lived QR code for
                Companion. The mobile app exchanges it once for the selected gateway URL and auth
                credential under the explicit authority selected below.
              </div>
            </div>
            <button class="pairing-close" type="button" @click=${() => this.closePairingPanel()}>
              ×
            </button>
          </div>

          ${this.pairingError ? html`<div class="pairing-error">${this.pairingError}</div>` : ''}
          ${this.pairingListenWarning
            ? html`<div class="pairing-warning">${this.pairingListenWarning}</div>`
            : ''}
          ${this.pairingCandidateStatus
            ? html`<div class="pairing-copy">${this.pairingCandidateStatus}</div>`
            : ''}
          ${this.pairingDetectedTargets.length
            ? html`
                <div class="pairing-detected">
                  <span>Detected profiles</span>
                  ${this.pairingDetectedTargets.map(
                    (target) => html`
                      <label class="pairing-detected-row">
                        <input
                          type="checkbox"
                          .checked=${this.pairingSelectedTargetUrls.includes(target.gatewayUrl)}
                          @change=${(event: Event) =>
                            this.setPairingTargetSelected(
                              target.gatewayUrl,
                              (event.target as HTMLInputElement).checked,
                            )}
                        />
                        <span>
                          <strong>${target.profileName}</strong>
                          <code>${target.gatewayUrl}</code>
                        </span>
                      </label>
                    `,
                  )}
                </div>
              `
            : ''}

          <div class="pairing-status-grid">
            <div>
              <span>Status</span>
              <strong
                >${this.connection}${this.connection === 'connected' && !this.hydrated
                  ? ' / hydrating'
                  : ''}</strong
              >
            </div>
            <div>
              <span>Browser gateway</span>
              <strong>${gateway.gatewayUrl}</strong>
            </div>
            <div>
              <span>Browser auth</span>
              <strong
                >${gateway.authCredentialKind === 'none'
                  ? 'none'
                  : gateway.authCredentialKind}</strong
              >
            </div>
          </div>

          <details class="pairing-access">
            <summary>Principal access</summary>
            <div class="pairing-copy">
              Revoke a device credential without deleting its audit record. The principal remains
              available for a future pairing.
            </div>
            <div class="pairing-access-list">
              ${this.pairingManagedPrincipals
                .map((principal) => ({
                  principal,
                  credentials: this.pairingCredentials.filter(
                    (credential) =>
                      credential.principalId === principal.id && !credential.revokedAt,
                  ),
                }))
                .filter(({ credentials }) => credentials.length > 0)
                .map(
                  ({ principal, credentials }) => html`
                    <div class="pairing-access-principal">
                      <div class="pairing-access-heading">
                        <strong>${principal.subject.displayName}</strong>
                        <span
                          >${principal.roles.map((binding) => binding.role).join(', ') ||
                          'no role'}</span
                        >
                      </div>
                      ${credentials.map(
                        (credential) => html`
                          <div class="pairing-access-credential">
                            <span>
                              <strong>${credential.displayName}</strong>
                              <code>${credential.id} · ${credential.origin}</code>
                            </span>
                            <button
                              type="button"
                              ?disabled=${Boolean(this.pairingAccessBusyCredentialId)}
                              @click=${() => this.revokePairingCredential(credential)}
                            >
                              ${this.pairingAccessBusyCredentialId === credential.id
                                ? 'Revoking…'
                                : 'Revoke'}
                            </button>
                          </div>
                        `,
                      )}
                    </div>
                  `,
                )}
              ${this.pairingManagedPrincipals.some((principal) =>
                this.pairingCredentials.some(
                  (credential) => credential.principalId === principal.id && !credential.revokedAt,
                ),
              )
                ? nothing
                : html`<div class="pairing-empty">No active credentials.</div>`}
            </div>
          </details>

          <div class="pairing-label">Pairing authority</div>
          <div class="pairing-copy" role="radiogroup" aria-label="Pairing authority">
            <label>
              <input
                type="radio"
                name="pairing-authority"
                data-testid="pairing-authority-existing-principal"
                .checked=${this.pairingAuthorityKind === 'existing-principal'}
                @change=${() => {
                  this.pairingAuthorityKind = 'existing-principal';
                  this.invalidatePairingQr();
                }}
              />
              Use an existing principal
            </label>
            <label>
              <input
                type="radio"
                name="pairing-authority"
                data-testid="pairing-authority-new-service"
                .checked=${this.pairingAuthorityKind === 'new-service-principal'}
                @change=${() => {
                  this.pairingAuthorityKind = 'new-service-principal';
                  this.invalidatePairingQr();
                }}
              />
              Create a new service principal
            </label>
          </div>

          ${this.pairingAuthorityKind === 'existing-principal'
            ? html`
                <label class="pairing-label" for="pairing-existing-principal-id"
                  >Existing principal</label
                >
                <select
                  id="pairing-existing-principal-id"
                  class="pairing-input"
                  data-testid="pairing-existing-principal-id"
                  .value=${this.pairingExistingPrincipalId}
                  @change=${(event: Event) => {
                    this.pairingExistingPrincipalId = (event.target as HTMLSelectElement).value;
                    this.invalidatePairingQr();
                  }}
                >
                  <option value="">Select a principal…</option>
                  ${this.pairingExistingPrincipals.map(
                    (principal) => html`
                      <option value=${principal.id}>
                        ${principal.subject.displayName} · ${principal.id} ·
                        ${principal.roles.map((binding) => binding.role).join(', ')}
                      </option>
                    `,
                  )}
                </select>
                ${this.pairingPrincipalStatus
                  ? html`<div class="pairing-copy">${this.pairingPrincipalStatus}</div>`
                  : ''}
              `
            : ''}
          ${this.pairingAuthorityKind === 'new-service-principal'
            ? html`
                <label class="pairing-label" for="pairing-new-service-name"
                  >New service principal name</label
                >
                <input
                  id="pairing-new-service-name"
                  class="pairing-input"
                  data-testid="pairing-new-service-name"
                  .value=${this.pairingNewServiceName}
                  @input=${(event: InputEvent) => {
                    this.pairingNewServiceName = (event.target as HTMLInputElement).value;
                    this.invalidatePairingQr();
                  }}
                />
                <div class="pairing-label">New service principal role</div>
                <div class="pairing-copy" role="radiogroup" aria-label="New service principal role">
                  <label>
                    <input
                      type="radio"
                      name="pairing-new-service-role"
                      data-testid="pairing-new-service-role-operator"
                      .checked=${this.pairingNewServiceRole === 'operator'}
                      @change=${() => {
                        this.pairingNewServiceRole = 'operator';
                        this.invalidatePairingQr();
                      }}
                    />
                    Operator
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="pairing-new-service-role"
                      data-testid="pairing-new-service-role-admin"
                      .checked=${this.pairingNewServiceRole === 'admin'}
                      @change=${() => {
                        this.pairingNewServiceRole = 'admin';
                        this.invalidatePairingQr();
                      }}
                    />
                    Admin
                  </label>
                </div>
              `
            : ''}

          <label class="pairing-target-toggle">
            <input
              type="checkbox"
              .checked=${this.pairingIncludeLanGateway}
              @change=${(event: Event) => {
                this.pairingSelectionTouched = true;
                this.pairingIncludeLanGateway = (event.target as HTMLInputElement).checked;
                this.invalidatePairingQr();
              }}
            />
            Include custom LAN profile
          </label>
          <label class="pairing-label" for="pairing-lan-gateway-url">LAN gateway URL</label>
          <input
            id="pairing-lan-gateway-url"
            class="pairing-input"
            placeholder="Set VITE_FARMSLOT_PAIRING_GATEWAY_URL"
            .value=${this.pairingLanGatewayUrl}
            @input=${(event: InputEvent) => {
              this.pairingLanUrlTouched = true;
              this.pairingLanGatewayUrl = (event.target as HTMLInputElement).value;
              this.invalidatePairingQr();
            }}
          />

          <label class="pairing-target-toggle">
            <input
              type="checkbox"
              .checked=${this.pairingIncludeRemoteGateway}
              @change=${(event: Event) => {
                this.pairingSelectionTouched = true;
                this.pairingIncludeRemoteGateway = (event.target as HTMLInputElement).checked;
                this.invalidatePairingQr();
              }}
            />
            Include remote profile
          </label>
          <label class="pairing-label" for="pairing-remote-profile-name">Remote profile name</label>
          <input
            id="pairing-remote-profile-name"
            class="pairing-input"
            .value=${this.pairingProfileName}
            @input=${(event: InputEvent) => {
              this.pairingProfileName = (event.target as HTMLInputElement).value;
              this.invalidatePairingQr();
            }}
          />

          <label class="pairing-label" for="pairing-remote-gateway-url"
            >Remote gateway URL (optional)</label
          >
          <input
            id="pairing-remote-gateway-url"
            class="pairing-input"
            placeholder="Set VITE_FARMSLOT_REMOTE_GATEWAY_URL"
            .value=${this.pairingRemoteGatewayUrl}
            @input=${(event: InputEvent) => {
              this.pairingRemoteGatewayUrl = (event.target as HTMLInputElement).value;
              this.invalidatePairingQr();
            }}
          />

          <button
            class="pairing-submit"
            type="submit"
            ?disabled=${this.pairingBusy || this.pairingListenLoading}
          >
            ${this.pairingListenLoading
              ? 'Checking gateway bind…'
              : this.pairingBusy
                ? 'Generating…'
                : 'Generate QR'}
          </button>

          ${this.pairingQrDataUrl
            ? html`
                <div class="pairing-qr-wrap">
                  ${this.pairingPayload
                    ? html`
                        <img
                          class="pairing-qr"
                          src=${this.pairingQrDataUrl}
                          alt="Companion pairing QR"
                        />
                        <div class="pairing-expiry">
                          ${this.pairingProfileCount}
                          profile${this.pairingProfileCount === 1 ? '' : 's'} · expires
                          ${new Date(this.pairingExpiresAt).toLocaleTimeString()}
                        </div>
                        ${this.renderPairingLink()}
                      `
                    : html`
                        <div class="pairing-expiry">
                          This code expired at
                          ${new Date(this.pairingExpiresAt).toLocaleTimeString()}. Generate a new
                          QR.
                        </div>
                      `}
                </div>
              `
            : html`
                <div class="pairing-empty">
                  Scan this QR from Companion Settings → Pair from QR.
                </div>
              `}
        </form>
      </div>
    `;
  }

  private async loadDevHarness() {
    if (this.devHarnessLoaded) return;
    await import('../dev/dev-harness.js');
    this.devHarnessLoaded = true;
  }

  private renderNativeWorkspace() {
    return html`
      <style>
        farm-app {
          display: flex;
          flex-direction: column;
          height: 100%;
        }
        .native-header-bar {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 12px;
          padding: 12px 16px;
          border-bottom: 1px solid var(--color-border, #292933);
        }
        .native-connection {
          flex: 1;
          min-width: 0;
        }
        .native-connection summary {
          cursor: pointer;
        }
        native-session-view {
          display: flex;
          flex: 1;
          min-height: 0;
        }
      </style>
      <div class="native-header-bar">
        <details class="native-connection">
          <summary>Farmslot · Gateway connection</summary>
          <p>${gateway.gatewayUrl}</p>
          ${this.renderAuthScreen()} ${this.renderAccountControl()}
        </details>
        <ui-update-pill
          .nextAsset=${this.uiUpdateNextAsset}
          .dismissedAsset=${this.uiUpdateDismissedAsset}
          @reload=${() => window.location.reload()}
          @dismiss=${() => {
            this.uiUpdateDismissedAsset = this.uiUpdateNextAsset;
          }}
        ></ui-update-pill>
      </div>
      <native-session-view></native-session-view>
    `;
  }

  render() {
    return html`<gateway-connection-indicator></gateway-connection-indicator
      >${this.renderWorkspace()}`;
  }

  private renderWorkspace() {
    const access = this.shownWorkspaceAccess;
    // Keep either saved workspace visible while its observations reconnect as stale.
    if (this.connection !== 'connected' && access === 'none') {
      return this.connection === 'auth_required'
        ? this.renderAuthScreen()
        : this.renderOnboardingScreen();
    }
    if (access === 'none') {
      return html`
        ${renderAppShellNoAccessStyles()}
        <section class="no-access-shell">
          <div class="no-access-inner">
            <p class="no-access-copy">
              This account has no workspace access. Ask your farm administrator to enroll it.
            </p>
            ${this.renderAuthScreen()} ${this.renderAccountControl()}
          </div>
        </section>
      `;
    }
    if (access === 'native') return this.renderNativeWorkspace();
    const activeRunCount = activeSidebarRuns(
      this.runs,
      this.globalFilters,
      this.fleetSlots,
      Number.MAX_SAFE_INTEGER,
    ).length;
    if (this.route === 'dev' && this.devCaptureMode) {
      return html`
        ${renderAppShellStyles(this._sidebarExpanded, this._sidebarWidth, this._sidebarResizing)}
        <div class="fa-main fa-main--capture">
          <div class="fa-content">${this.renderContent()}</div>
        </div>
      `;
    }

    return html`
      ${renderAppShellStyles(this._sidebarExpanded, this._sidebarWidth, this._sidebarResizing)}
      <nav>
        <button
          class="fa-nav-toggle"
          title="${this._sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}"
          @click=${() => this.toggleSidebar()}
        >
          ${this._sidebarExpanded ? '\u00AB' : '\u00BB'}
        </button>
        <button
          type="button"
          class="fa-palette-trigger"
          data-testid="cc-command-palette-trigger"
          aria-label="Open Quick-Jump Command Palette (Cmd+K)"
          title="Quick-Jump Command Palette (⌘K)"
          @click=${() => {
            this.commandPaletteOpen = !this.commandPaletteOpen;
          }}
        >
          <span class="fa-palette-trigger-icon" aria-hidden="true">⌘</span>
          ${this._sidebarExpanded
            ? html`<span class="fa-palette-trigger-label">Quick jump…</span>
                <kbd class="fa-palette-trigger-kbd">⌘K</kbd>`
            : html`<span class="fa-palette-trigger-compact-kbd">K</span>`}
        </button>
        ${NAV_ITEMS.filter(
          (item) =>
            (item.route !== 'onboarding' || this.connection !== 'connected') &&
            isShellRouteEnabled(item.route, this.featureFlags),
        ).map(
          (item) => html`
            <a
              class="fa-nav-btn ${this.route === item.route ? 'active' : ''} ${item.maturity ===
              'alpha'
                ? 'fa-nav-btn--alpha'
                : ''}"
              href="#${item.route}"
              title="${navItemTitle(item)}"
            >
              <span class="fa-nav-icon">${item.icon}</span>${this._sidebarExpanded
                ? html`<span class="fa-nav-label">${item.label}</span>`
                : ''}
              ${item.shortcut && this._sidebarExpanded
                ? html`<span class="fa-nav-shortcut">${item.shortcut}</span>`
                : nothing}
              ${item.maturity === 'alpha' && this._sidebarExpanded
                ? html`<span class="fa-alpha-badge" title=${ALPHA_COPY}>ALPHA</span>`
                : nothing}
              ${item.route === 'decisions' && this.decisionCount > 0
                ? html`<span class="fa-badge-count">${this.decisionCount}</span>`
                : ''}
              ${item.route === 'intelligence' && this.violationCount > 0
                ? html`<span class="fa-badge-count">${this.violationCount}</span>`
                : ''}
              ${item.route === 'runs' && activeRunCount > 0
                ? html`<span class="fa-badge-count">${activeRunCount}</span>`
                : ''}
            </a>
            ${item.route === 'runs' ? this.renderPinnedSlotsNav() : nothing}
          `,
        )}
        <div class="fa-sidebar-resize" @pointerdown=${this.onSidebarResizeStart}></div>
        <div style="flex:1"></div>
        ${this.renderAccountControl()} ${this.renderDraftNotice()} ${this.renderVersionFooter()}
        ${location.hostname === 'localhost'
          ? html`
              <a
                class="fa-nav-btn ${this.route === 'dev' ? 'active' : ''}"
                href="#dev"
                title="Dev Harness"
              >
                ~
              </a>
            `
          : ''}
      </nav>
      <div class="fa-main">
        <farm-notification-tray
          ><div slot="update">${this.renderUpdateBanner()}</div></farm-notification-tray
        >
        <fleet-summary-bar
          .summary=${this.summary}
          .connection=${this.connection}
          .hydrated=${this.hydrated}
          .quota=${this.githubQuota}
          .gatewayUrl=${gateway.gatewayUrl}
          .authMode=${gateway.authCredentialKind}
          @connection-details=${() => this.openPairingPanel()}
        >
          <ui-update-pill
            slot="ui-update"
            .nextAsset=${this.uiUpdateNextAsset}
            .dismissedAsset=${this.uiUpdateDismissedAsset}
            @reload=${() => window.location.reload()}
            @dismiss=${() => {
              this.uiUpdateDismissedAsset = this.uiUpdateNextAsset;
            }}
          ></ui-update-pill>
          <file-transfer-progress-banner
            slot="transfers"
            mode="header"
          ></file-transfer-progress-banner>
        </fleet-summary-bar>
        <global-filter-bar .slots=${this.fleetSlots}> </global-filter-bar>
        ${this.renderMainContent()}
      </div>

      ${this.renderPairingPanel()} ${this.renderVersionDetailsModal()} ${this.renderWhatsNewModal()}
      ${this.renderCommandPalette()} ${this.renderCopilotOverlay()}
    `;
  }
}

function pairingListenWarning(listen: GatewayListenInfo | undefined): string {
  if (!listen || listen.remotePairingAllowed) return '';
  return (
    `Gateway is listening on ${listen.host}:${listen.port} only. ` +
    'Phones on your LAN cannot reach the LAN/Tailscale URLs in this QR until you restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev does this for an activated credential store) or run farmslot up.'
  );
}

function resolveDefaultPairingGatewayUrl(): string {
  const env = (import.meta as ImportMetaWithEnv).env;
  return env.VITE_FARMSLOT_PAIRING_GATEWAY_URL ?? '';
}

function resolveDefaultRemotePairingGatewayUrl(): string {
  const env = (import.meta as ImportMetaWithEnv).env;
  if (env.VITE_FARMSLOT_REMOTE_GATEWAY_URL) return env.VITE_FARMSLOT_REMOTE_GATEWAY_URL;
  return '';
}

function resolveReleaseState(update: GatewayUpdateStatus | null | undefined): string {
  if (!update) return 'unknown';
  if (update.error) return 'unknown';
  if (update.commitsAhead > 0) return 'UNSTABLE local ahead';
  if (update.branch !== 'main') return `UNSTABLE ${update.branch}`;
  if (update.updateAvailable) return `dev main (${update.commitsBehind} behind)`;
  return 'dev main';
}

function updateFreshnessLabel(update: GatewayUpdateStatus | null | undefined): string {
  if (!update) return 'checking…';
  if (update.updateAvailable) {
    return `${update.commitsBehind} commit(s) behind origin/${update.branch}`;
  }
  if (update.commitsAhead > 0) {
    return `${update.commitsAhead} commit(s) ahead of origin/${update.branch}`;
  }
  return update.lastChecked
    ? `up to date (${new Date(update.lastChecked).toLocaleTimeString()})`
    : 'up to date';
}

declare global {
  interface HTMLElementTagNameMap {
    'farm-app': FarmApp;
  }
}
