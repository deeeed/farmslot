import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type CompanionAppScheme,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  type CredentialListResult,
  type FeatureFlagsMap,
  type FleetSummary,
  type GatewayPairingQrPayload,
  type GatewayStatusResult,
  type GatewayUpdateStatus,
  type GatewayWorkspaceAccess,
  type GitHubRateLimitPayload,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NodesListResult,
  type PendingDecision,
  type PersonDeviceSession,
  type PrincipalListResult,
  type QuickAskConfig,
  type RunListRow,
  type SlotStatus,
  sourceObservationAge,
  type TmuxWorkerListResult,
  type TmuxWorkerSummary,
  viewIntegerField,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import './app-shell/register-elements.js';

import { getDesktopConnection } from '../desktop-connection.js';
import { type ConnectionState, gateway } from '../gateway-client.js';
import { readGatewayAuth } from '../gateway-url.js';
import { getResourceWorkspaceKey } from '../resource-cache.js';
import { getState, type GlobalFilters, subscribe } from '../state.js';
import { reloadWindow } from '../utils/app-shell-routing.js';
import { readDismissedUpdateSha } from '../utils/app-shell-storage.js';
import type { CopilotConversationAlertTracker } from '../utils/copilot-notification-monitor.js';
import { getFeatureFlags } from '../utils/feature-flags.js';
import { subscribeShortcutBindings } from '../utils/keyboard-shortcuts-live.js';
import { connectShortcutPreferences } from '../utils/keyboard-shortcuts-store.js';
import { publishUpdateNotice } from '../utils/notification-tray.js';
import type { PinnedWorkspacePreference } from '../utils/pinned-slots.js';
import { resourcePresentationChanged } from '../utils/resource-presentation.js';
import { UiDensityController } from '../utils/ui-density.js';
import type { UiUpdatePoller } from '../utils/ui-update-check.js';
import type { NavigationLinkState } from '../utils/url-state.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../utils/view-state.js';

import {
  routeShowsGlobalFilters,
  shellActivityForHost,
  shellNeedsYouCount,
} from './app-shell/activity-bar.js';
import {
  renderAuthScreen,
  renderNoAccessShell,
  renderOnboardingScreen,
  renderPersonalWorkspace,
} from './app-shell/auth-renderers.js';
import {
  connectShellSubscriptions,
  resolveShownWorkspaceAccess,
} from './app-shell/connection-bridge.js';
import { syncCopilotAlertSubscription } from './app-shell/copilot-controller.js';
import { renderCopilotOverlay } from './app-shell/copilot-overlay-renderers.js';
import { connectDesktopMenu } from './app-shell/desktop-menu-shortcuts.js';
import { preloadPrimaryCopilotDrawer } from './app-shell/lazy-panels.js';
import { renderMainContent, renderRouteContent } from './app-shell/main-view-renderers.js';
import {
  openLazyPairingPanel,
  renderCommandPalette,
  renderLazyPairingPanel,
  renderShortcutsModal,
  renderUpdateBanner,
  renderVersionDetailsModal,
  renderWhatsNewModal,
} from './app-shell/overlays-renderers.js';
import { renderShellSidebar } from './app-shell/sidebar-renderers.js';
import {
  type AppShellHost,
  type AppShellRoute,
  DEFAULT_PAIRING_PROFILE_NAME,
  type PairingTarget,
  resolveDefaultPairingGatewayUrl,
  resolveDefaultRemotePairingGatewayUrl,
} from './app-shell/types.js';
import { ReadNoticeDelay } from './shared/read-notice-delay.js';
import { ResourceQueryController } from './shared/resource-query-controller.js';
import {
  activeSidebarRuns,
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  indexNativeSessions,
  SIDEBAR_PANEL_FIELD,
  sidebarRunCounts,
} from './app-shell-nav-model.js';
import type { PairingAuthorityKind, PairingAuthorityRole } from './app-shell-pairing-model.js';
import { renderAppShellStyles } from './app-shell-styles.js';

/** Shell state the Needs You count and the Active runs are derived from. */
const NEEDS_YOU_INPUTS: readonly PropertyKey[] = [
  'decisions',
  'runs',
  'globalFilters',
  'fleetSlots',
  'pinnedNativeSessionsByKey',
  'pinnedCopilotSession',
];

@customElement('farm-app')
export class FarmApp extends LitElement implements AppShellHost {
  @state() route: AppShellRoute = 'fleet';
  @state() slotParam = '';
  @state() runParam = '';
  @state() familyParam = '';
  @state() familyRunParam = '';
  @state() configParam = '';
  @state() compareIdA = '';
  @state() compareIdB = '';
  @state() summary: FleetSummary | null = null;
  @state() fleetSlots: SlotStatus[] = [];
  @state() connection: ConnectionState = 'disconnected';
  get gatewayUrl(): string {
    return gateway.gatewayUrl;
  }
  get personSessionId(): string | null {
    return gateway.personSession?.id ?? null;
  }
  @state() hydrated = false;
  @state() githubQuota: GitHubRateLimitPayload | null = null;
  @state() updateStatus: GatewayUpdateStatus | null = null;
  @state() versionDetailsOpen = false;
  @state() versionDetailsLoading = false;
  @state() versionDetailsError = '';
  @state() versionDetailsStatus: GatewayStatusResult | null = null;
  updateAgeTimer?: ReturnType<typeof setInterval>;
  readonly updateQuery = new ResourceQueryController<GatewayStatusResult>(this, (result) => {
    this.versionDetailsStatus = this.updateQuery.belongsToWorkspace ? (result.data ?? null) : null;
    this.updateStatus = this.versionDetailsStatus?.update ?? null;
    publishUpdateNotice(getResourceWorkspaceKey(), this.updateStatus, this.updateDismissedSha);
    if (result.status === 'stale' && result.data && !this.updateAgeTimer) {
      this.updateAgeTimer = setInterval(() => this.requestUpdate(), 1000);
    } else if (result.status !== 'stale' || !result.data) {
      clearInterval(this.updateAgeTimer);
      this.updateAgeTimer = undefined;
    }
  });
  @state() versionDetailsNodes: NodesListResult | null = null;
  readonly nodeQuery = new ResourceQueryController<NodesListResult>(this, (result) => {
    this.versionDetailsNodes = result.data ?? null;
  });
  @state() versionDetailsCopied = false;
  @state() whatsNewOpen = false;
  @state() commandPaletteOpen = false;
  @state() shortcutsOpen = false;
  @state() copilotOverlayOpen = false;
  @state() quickActionsOpen = false;
  @state() copilotDrawerTarget = 'primary';
  @state() copilotOverlayIncludeContext = true;
  @state() copilotOverlayCopyState: 'idle' | 'copied' | 'failed' = 'idle';
  copilotOverlayCopyTimer?: ReturnType<typeof setTimeout>;
  @state() updateDismissedSha: string | null = readDismissedUpdateSha();
  @state() uiUpdateNextAsset: string | null = null;
  @state() uiUpdateDismissedAsset: string | null = null;
  uiUpdatePoller?: UiUpdatePoller;
  @state() featureFlags: FeatureFlagsMap = getFeatureFlags();
  @state() quickAskConfig?: QuickAskConfig;
  @state() needsYouCount = 0;
  @state() projectCount: number | null = null;
  @state() private decisions: readonly PendingDecision[] = [];
  /** Badge counts exclude archived failures; attention keeps its combined feed. */
  private runCounts = { activeCount: 0, failedCount: 0 };
  private shellActiveRuns: RunListRow[] = [];
  private stopDecisions?: () => void;
  @state() violationCount = 0;
  @state() runs: RunListRow[] = [];
  @state() terminalRunParam = '';
  @state() terminalLaunchParam = '';
  @state() decisionGateParam = '';
  @state() nativeSessionParam = '';
  @state() nativeNodeParam = '';
  @state() pinnedSlots: PinnedWorkspacePreference[] = [];
  @state() copilotSidebarPinIndex: number | null = 0;
  @state() pinnedNativeSessionsByKey: ReadonlyMap<string, NativeSessionInfo> = new Map();
  @state() pinnedCopilotSession: CopilotRuntimeSession | null = null;
  @state() copilotNeedsAttention = false;
  @state() globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() tmuxWorkers: TmuxWorkerSummary[] = [];
  readonly pinnedNativeSessionsQuery = new ResourceQueryController<NativeSessionListResult>(
    this,
    (result) => {
      this.pinnedNativeSessionsByKey = this.pinnedNativeSessionsQuery.belongsToWorkspace
        ? indexNativeSessions(result.data?.sessions ?? [])
        : new Map();
    },
  );
  readonly pinnedCopilotQuery = new ResourceQueryController<CopilotStatusResult>(this, (result) => {
    this.pinnedCopilotSession = this.pinnedCopilotQuery.belongsToWorkspace
      ? (result.data?.session ?? null)
      : null;
    preloadPrimaryCopilotDrawer(this);
  });
  copilotAlertTracker?: CopilotConversationAlertTracker;
  copilotAlertTargetKey = '';
  stopCopilotAlertStream?: () => void;
  readonly copilotAlertStatusQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (result) => {
      syncCopilotAlertSubscription(
        this,
        this.copilotAlertStatusQuery.belongsToWorkspace ? result.data?.session : undefined,
      );
    },
  );
  @state({ hasChanged: resourcePresentationChanged })
  workerObservation: ResourceQueryState<TmuxWorkerListResult> = { status: 'loading' };
  workerAgeTimer?: ReturnType<typeof setInterval>;
  // Long enough that an ordinary refresh or a reconnect never shows as stale.
  readonly workerReadDelay = new ReadNoticeDelay(() => this.requestUpdate(), 10_000);
  readonly workerQuery = new ResourceQueryController<TmuxWorkerListResult>(this, (result) => {
    this.workerObservation = result;
    this.workerReadDelay.update(
      result.status !== 'ready' && result.data
        ? { kind: 'saved', text: `Saved workers, ${sourceObservationAge(result.observedAt)}.` }
        : undefined,
    );
    this.tmuxWorkers =
      result.data?.workers ?? result.data?.nodes.flatMap((node) => node.workers) ?? [];
    if (result.data && result.status !== 'ready' && !this.workerAgeTimer) {
      this.workerAgeTimer = setInterval(() => this.requestUpdate(), 60_000);
    } else if (!result.data || result.status === 'ready') {
      clearInterval(this.workerAgeTimer);
      this.workerAgeTimer = undefined;
    }
  });
  @state() _sidebarExpanded = false;
  @state() _sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  @state() _sidebarResizing = false;
  @state() devHarnessLoaded = false;
  @state() devCaptureMode = false;
  @state() authSecret = '';
  @state() authUsername = '';
  @state() authUsernameRequested = false;
  authDraftGatewayUrl = gateway.gatewayUrl;
  /** Errors show only after the person submits; a first visit has presented nothing. */
  @state() authAttempted = false;
  @state() authSaving = false;
  @state() personDevices: PersonDeviceSession[] | null = null;
  @state() devicesLoading = false;
  @state() devicesError = '';
  devicesPrincipalId: string | null = null;
  @state() revokeTarget: PersonDeviceSession | null = null;
  @state() authRememberMe = getDesktopConnection()?.rememberMe !== false;
  @state() authSaveError = '';
  @state() signingOut = false;
  /** Unsaved editor drafts the sign-out confirmation names; signing out deletes them. */
  @state() signOutUnsavedDrafts = 0;
  @state() pairingOpen = false;
  @state() pairingBusy = false;
  @state() pairingProfileName = DEFAULT_PAIRING_PROFILE_NAME;
  @state() pairingAuthorityKind: PairingAuthorityKind = '';
  @state() pairingExistingPrincipalId = '';
  @state() pairingExistingPrincipals: PrincipalListResult['principals'] = [];
  @state() pairingManagedPrincipals: PrincipalListResult['principals'] = [];
  @state() pairingCredentials: CredentialListResult['credentials'] = [];
  @state() pairingAccessBusyCredentialId = '';
  @state() pairingPrincipalStatus = '';
  @state() pairingNewServiceName = '';
  @state() pairingNewServiceRole: PairingAuthorityRole = '';
  @state() pairingLanGatewayUrl = resolveDefaultPairingGatewayUrl();
  @state() pairingRemoteGatewayUrl = resolveDefaultRemotePairingGatewayUrl();
  @state() pairingDetectedTargets: PairingTarget[] = [];
  @state() pairingSelectedTargetUrls: string[] = [];
  @state() pairingIncludeLanGateway = false;
  @state() pairingIncludeRemoteGateway = false;
  pairingSelectionTouched = false;
  pairingLanUrlTouched = false;
  @state() pairingCandidateStatus = '';
  @state() pairingQrDataUrl = '';
  @state() pairingPayload: GatewayPairingQrPayload | null = null;
  @state() pairingLinkScheme: CompanionAppScheme = 'farmslot';
  @state() pairingLinkStatus = '';
  @state() pairingExpiresAt = '';
  @state() pairingProfileCount = 0;
  @state() pairingError = '';
  @state() pairingListenWarning = '';
  @state() pairingListenLoading = false;
  @state() onboardingConnectInput = '';
  @state() onboardingError = '';
  private disconnectShell?: () => void;
  private stopDesktopMenu?: () => void;
  private jumpHold?: Promise<() => void>;
  private stopShortcutHints?: () => void;
  private stopShortcutPreferences?: () => void;
  private sidebarResizeStartX = 0;
  private sidebarResizeStartWidth = DEFAULT_SIDEBAR_WIDTH;
  readonly navigationLinks = new WeakMap<HTMLAnchorElement, NavigationLinkState>();
  /** Re-renders the sidebar shortcuts and launcher when Interface & Toolbar choices change. */
  readonly uiDensity = new UiDensityController(this);

  constructor() {
    super();
    const auth = readGatewayAuth();
    this.authSecret = auth.token ?? auth.password ?? '';
  }

  // Light DOM so Monaco/diff2html CSS from document.head reaches all children
  protected override createRenderRoot() {
    return this;
  }

  readonly displayChoices = new ViewStateBindings(this, [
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
    this.disconnectShell = connectShellSubscriptions(this);
    this.stopDesktopMenu = connectDesktopMenu(this);
    this.jumpHold = import('./app-shell/jump-hold.js').then((mod) => mod.connectJumpHold(this));
    void import('./front-door/front-door-controls.js');
    this.stopShortcutPreferences = connectShortcutPreferences();
    // Tooltips and the palette trigger show the keys in force.
    this.stopShortcutHints = subscribeShortcutBindings(() => this.requestUpdate());
    this.decisions = getState().decisions;
    this.stopDecisions = subscribe(({ decisions }) => (this.decisions = decisions));
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.disconnectShell?.();
    this.disconnectShell = undefined;
    this.stopDesktopMenu?.();
    void this.jumpHold?.then((stop) => stop());
    this.stopShortcutHints?.();
    this.stopShortcutPreferences?.();
    this.stopDecisions?.();
  }

  protected override willUpdate(changed: Map<PropertyKey, unknown>): void {
    if (!NEEDS_YOU_INPUTS.some((key) => changed.has(key))) return;
    this.runCounts = sidebarRunCounts(this.runs, this.globalFilters, this.fleetSlots);
    this.shellActiveRuns = activeSidebarRuns(
      this.runs,
      this.globalFilters,
      this.fleetSlots,
      Number.MAX_SAFE_INTEGER,
    );
    this.needsYouCount = shellNeedsYouCount(this, this.decisions, this.shellActiveRuns);
  }

  protected override updated(changed: Map<string, unknown>): void {
    if (changed.has('versionDetailsOpen') && !this.versionDetailsOpen) {
      this.nodeQuery.setQuery(undefined);
    }
  }

  get shownWorkspaceAccess(): GatewayWorkspaceAccess {
    return resolveShownWorkspaceAccess();
  }

  toggleSidebar() {
    browserViewState.set(SIDEBAR_PANEL_FIELD, !this._sidebarExpanded, 'replace');
  }

  onSidebarResizeStart = (e: PointerEvent) => {
    if (!this._sidebarExpanded) return;
    e.preventDefault();
    this._sidebarResizing = true;
    this.sidebarResizeStartX = e.clientX;
    this.sidebarResizeStartWidth = this._sidebarWidth;
  };

  onSidebarResizeMove = (e: PointerEvent) => {
    if (!this._sidebarResizing) return;
    const next = clampSidebarWidth(
      this.sidebarResizeStartWidth + e.clientX - this.sidebarResizeStartX,
    );
    if (next === this._sidebarWidth) return;
    this._sidebarWidth = next;
  };

  onSidebarResizeEnd = () => {
    this._sidebarResizing = false;
  };

  private renderContent() {
    return renderRouteContent(this);
  }

  private renderMainContent() {
    return renderMainContent(this, this.renderContent());
  }

  render() {
    // Over a saved workspace, the compact Local Network Access action (renders nothing until a
    // socket is held for the user; it registers lazily, so it costs cold start nothing).
    return html`<gateway-connection-indicator></gateway-connection-indicator>${this
        .shownWorkspaceAccess === 'none'
        ? nothing
        : html`<lna-prompt compact></lna-prompt>`}${this.renderWorkspace()}<page-find-overlay
      ></page-find-overlay>`;
  }

  private renderWorkspace() {
    const access = this.shownWorkspaceAccess;
    // Keep either saved workspace visible while its observations reconnect as stale.
    if (this.connection !== 'connected' && access === 'none') {
      return this.connection === 'auth_required'
        ? renderAuthScreen(this)
        : renderOnboardingScreen(this);
    }
    if (access === 'none') return renderNoAccessShell(this);
    if (access !== 'farm') return renderPersonalWorkspace(this);
    const activeRuns = this.shellActiveRuns;
    const filtersActive =
      this.globalFilters.projects.length > 0 || this.globalFilters.machines.length > 0;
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
      ${renderShellSidebar(this, this.runCounts)}
      <div class="fa-main">
        <farm-notification-tray
          ><div slot="update">${renderUpdateBanner(this)}</div></farm-notification-tray
        >
        <fleet-summary-bar
          .activity=${shellActivityForHost(this, activeRuns)}
          .connection=${this.connection}
          .hydrated=${this.hydrated}
          .quota=${this.githubQuota}
          .gatewayUrl=${gateway.gatewayUrl}
          .authMode=${gateway.authCredentialKind}
          @connection-details=${() => openLazyPairingPanel(this)}
        >
          <front-door-controls
            slot="controls"
            .slots=${this.fleetSlots}
            .sessions=${this.pinnedNativeSessionsByKey}
          ></front-door-controls>
          <ui-update-pill
            slot="ui-update"
            .nextAsset=${this.uiUpdateNextAsset}
            .dismissedAsset=${this.uiUpdateDismissedAsset}
            @reload=${() => reloadWindow()}
            @dismiss=${() => {
              this.uiUpdateDismissedAsset = this.uiUpdateNextAsset;
            }}
          ></ui-update-pill>
          <file-transfer-progress-banner
            slot="transfers"
            mode="header"
          ></file-transfer-progress-banner>
        </fleet-summary-bar>
        ${routeShowsGlobalFilters(this.route, filtersActive)
          ? html`<global-filter-bar .slots=${this.fleetSlots}></global-filter-bar>`
          : nothing}
        ${this.renderMainContent()}
      </div>

      ${renderLazyPairingPanel(this)} ${renderVersionDetailsModal(this)}
      ${renderWhatsNewModal(this)} ${renderCommandPalette(this)} ${renderShortcutsModal(this)}
      ${renderCopilotOverlay(this)}
      <front-door-layer
        .shell=${this}
        .sessions=${this.pinnedNativeSessionsByKey}
      ></front-door-layer>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'farm-app': FarmApp;
  }
}
