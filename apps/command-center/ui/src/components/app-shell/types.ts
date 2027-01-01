import type {
  CompanionAppScheme,
  CopilotRuntimeSession,
  CopilotStatusResult,
  CredentialListResult,
  FeatureFlagsMap,
  FleetSummary,
  GatewayPairingQrPayload,
  GatewayStatusResult,
  GatewayUpdateStatus,
  GatewayWorkspaceAccess,
  GitHubRateLimitPayload,
  NativeSessionInfo,
  NativeSessionListResult,
  NodesListResult,
  PairingCandidate,
  PersonDeviceSession,
  PrincipalListResult,
  QuickAskConfig,
  RunListRow,
  SlotStatus,
  TmuxWorkerListResult,
  TmuxWorkerSummary,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { ConnectionState } from '../../gateway-client.js';
import type { GlobalFilters } from '../../state.js';
import type { CopilotConversationAlertTracker } from '../../utils/copilot-notification-monitor.js';
import type { PinnedWorkspacePreference } from '../../utils/pinned-slots.js';
import type { UiUpdatePoller } from '../../utils/ui-update-check.js';
import type { NavigationLinkState } from '../../utils/url-state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';
import type { PairingAuthorityKind, PairingAuthorityRole } from '../app-shell-pairing-model.js';
import type { ReadNoticeDelay } from '../shared/read-notice-delay.js';
import type { ResourceQueryController } from '../shared/resource-query-controller.js';

export type AppShellRoute = ShellRoute;

export interface ImportMetaWithEnv extends ImportMeta {
  env?: Record<string, string | undefined>;
}

export type PairingTarget = Pick<
  PairingCandidate,
  'gatewayUrl' | 'kind' | 'profileName' | 'viaProxy' | 'directTls'
>;

export const ALPHA_COPY = 'Alpha surface — early, under-tested, and subject to change.';
export const DEFAULT_PAIRING_PROFILE_NAME = 'Farmslot Remote';
export const DEFAULT_LAN_PAIRING_PROFILE_NAME = 'Local LAN';

export const COMPANION_BUILD_LABELS: Record<CompanionAppScheme, string> = {
  farmslot: 'Production',
  'farmslot-preview': 'Preview',
  'farmslot-development': 'Development',
};

export function resolveDefaultPairingGatewayUrl(): string {
  const env = (import.meta as ImportMetaWithEnv).env ?? {};
  return env.VITE_FARMSLOT_PAIRING_GATEWAY_URL ?? '';
}

export function resolveDefaultRemotePairingGatewayUrl(): string {
  const env = (import.meta as ImportMetaWithEnv).env ?? {};
  if (env.VITE_FARMSLOT_REMOTE_GATEWAY_URL) return env.VITE_FARMSLOT_REMOTE_GATEWAY_URL;
  return '';
}

export interface AppShellHost {
  route: AppShellRoute;
  slotParam: string;
  runParam: string;
  familyParam: string;
  familyRunParam: string;
  configParam: string;
  compareIdA: string;
  compareIdB: string;
  summary: FleetSummary | null;
  fleetSlots: SlotStatus[];
  connection: ConnectionState;
  hydrated: boolean;
  githubQuota: GitHubRateLimitPayload | null;
  updateStatus: GatewayUpdateStatus | null;
  versionDetailsOpen: boolean;
  versionDetailsLoading: boolean;
  versionDetailsError: string;
  versionDetailsStatus: GatewayStatusResult | null;
  updateAgeTimer?: ReturnType<typeof setInterval>;
  readonly updateQuery: ResourceQueryController<GatewayStatusResult>;
  versionDetailsNodes: NodesListResult | null;
  readonly nodeQuery: ResourceQueryController<NodesListResult>;
  versionDetailsCopied: boolean;
  whatsNewOpen: boolean;
  commandPaletteOpen: boolean;
  /** Keyboard shortcuts reference (`?`). */
  shortcutsOpen: boolean;
  copilotOverlayOpen: boolean;
  /** `✦` Quick Actions launcher menu. */
  quickActionsOpen: boolean;
  /** Co-Pilot drawer conversation: `primary` or a `sidekick:<node>:<session>` key. */
  copilotDrawerTarget: string;
  copilotOverlayIncludeContext: boolean;
  copilotOverlayCopyState: 'idle' | 'copied' | 'failed';
  copilotOverlayCopyTimer?: ReturnType<typeof setTimeout>;
  updateDismissedSha: string | null;
  uiUpdateNextAsset: string | null;
  uiUpdateDismissedAsset: string | null;
  uiUpdatePoller?: UiUpdatePoller;
  featureFlags: FeatureFlagsMap;
  quickAskConfig?: QuickAskConfig;
  /** Needs You urgent count behind every shell badge (sidebar, activity bar, ✦, palette). */
  needsYouCount: number;
  /** Registered projects; null until this gateway has named them. */
  projectCount: number | null;
  violationCount: number;
  runs: RunListRow[];
  terminalRunParam: string;
  terminalLaunchParam: string;
  decisionGateParam: string;
  nativeSessionParam: string;
  nativeNodeParam: string;
  pinnedSlots: PinnedWorkspacePreference[];
  /** Co-Pilot's stored position among `pinnedSlots`; null when unpinned from the sidebar. */
  copilotSidebarPinIndex: number | null;
  pinnedNativeSessionsByKey: ReadonlyMap<string, NativeSessionInfo>;
  pinnedCopilotSession: CopilotRuntimeSession | null;
  /** Co-Pilot waits on the operator (approval, question, or unanswered card). */
  copilotNeedsAttention: boolean;
  globalFilters: GlobalFilters;
  tmuxWorkers: TmuxWorkerSummary[];
  readonly pinnedNativeSessionsQuery: ResourceQueryController<NativeSessionListResult>;
  readonly pinnedCopilotQuery: ResourceQueryController<CopilotStatusResult>;
  copilotAlertTracker?: CopilotConversationAlertTracker;
  copilotAlertTargetKey: string;
  stopCopilotAlertStream?: () => void;
  readonly copilotAlertStatusQuery: ResourceQueryController<CopilotStatusResult>;
  workerObservation: ResourceQueryState<TmuxWorkerListResult>;
  workerAgeTimer?: ReturnType<typeof setInterval>;
  readonly workerReadDelay: ReadNoticeDelay;
  readonly workerQuery: ResourceQueryController<TmuxWorkerListResult>;
  _sidebarExpanded: boolean;
  _sidebarWidth: number;
  _sidebarResizing: boolean;
  devHarnessLoaded: boolean;
  devCaptureMode: boolean;
  authSecret: string;
  authUsername: string;
  authUsernameRequested: boolean;
  authDraftGatewayUrl: string;
  authAttempted: boolean;
  authSaving: boolean;
  personDevices: PersonDeviceSession[] | null;
  devicesLoading: boolean;
  devicesError: string;
  devicesPrincipalId: string | null;
  revokeTarget: PersonDeviceSession | null;
  authRememberMe: boolean;
  authSaveError: string;
  signingOut: boolean;
  signOutUnsavedDrafts: number;
  pairingOpen: boolean;
  pairingBusy: boolean;
  pairingProfileName: string;
  pairingAuthorityKind: PairingAuthorityKind;
  pairingExistingPrincipalId: string;
  pairingExistingPrincipals: PrincipalListResult['principals'];
  pairingManagedPrincipals: PrincipalListResult['principals'];
  pairingCredentials: CredentialListResult['credentials'];
  pairingAccessBusyCredentialId: string;
  pairingPrincipalStatus: string;
  pairingNewServiceName: string;
  pairingNewServiceRole: PairingAuthorityRole;
  pairingLanGatewayUrl: string;
  pairingRemoteGatewayUrl: string;
  pairingDetectedTargets: PairingTarget[];
  pairingSelectedTargetUrls: string[];
  pairingIncludeLanGateway: boolean;
  pairingIncludeRemoteGateway: boolean;
  pairingSelectionTouched: boolean;
  pairingLanUrlTouched: boolean;
  pairingCandidateStatus: string;
  pairingQrDataUrl: string;
  pairingPayload: GatewayPairingQrPayload | null;
  pairingLinkScheme: CompanionAppScheme;
  pairingLinkStatus: string;
  pairingExpiresAt: string;
  pairingProfileCount: number;
  pairingError: string;
  pairingListenWarning: string;
  pairingListenLoading: boolean;
  onboardingConnectInput: string;
  onboardingError: string;
  readonly navigationLinks: WeakMap<HTMLAnchorElement, NavigationLinkState>;
  readonly shownWorkspaceAccess: GatewayWorkspaceAccess;
  readonly updateComplete: Promise<boolean>;
  requestUpdate(): void;
  querySelector<E extends Element = Element>(selectors: string): E | null;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
  toggleSidebar(): void;
  onSidebarResizeStart(event: PointerEvent): void;
  onSidebarResizeMove(event: PointerEvent): void;
  onSidebarResizeEnd(): void;
}
