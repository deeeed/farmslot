import type {
  CopilotRuntimeSession,
  FeatureFlagsMap,
  NativeSessionInfo,
  Run,
  RunListRow,
  RunStep,
  SlotStatus,
  TmuxWorkerListResult,
} from '@farmslot/protocol';
import {
  copilotDisplayName,
  countRunTabs,
  nativeSessionHasPendingRequest,
  slotMachineMap,
  taskTitleText,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { GlobalFilters } from '../state.js';
import {
  defaultNativeSessionPinLabel,
  type PinnedNativeSessionPreference,
} from '../utils/pinned-slots.js';
import { clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH } from '../utils/sidebar-view-state.js';

export {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_PANEL_FIELD,
} from '../utils/sidebar-view-state.js';

import { activeRunsForGlobalFilters } from './runs/active-runs-filter.js';

export type ShellRoute =
  | 'home'
  | 'onboarding'
  | 'native'
  | 'copilot'
  | 'fleet'
  | 'terminal'
  | 'devices'
  | 'dispatch'
  | 'plan'
  | 'roadmap'
  | 'backlog'
  | 'work-graphs'
  | 'prs'
  | 'decisions'
  | 'runs'
  | 'drops'
  | 'run'
  | 'family'
  | 'run-compare'
  | 'evals'
  | 'finetune'
  | 'intelligence'
  | 'analytics'
  | 'config'
  | 'import'
  | 'doctor'
  | 'slot'
  | 'dev';

export type ShellNavSection = 'primary' | 'secondary';

export interface ShellNavItem {
  route: ShellRoute;
  /** Text glyph for the Command Palette and Quick Actions; the sidebar draws `renderNavIcon`. */
  icon: string;
  label: string;
  section: ShellNavSection;
  shortcut?: string;
  maturity?: 'alpha';
}

/**
 * Sidebar `primary` routes sit above Pinned Workspaces; `secondary` routes stay reachable
 * through the `✦` Quick Actions launcher and ⌘K Quick Jump (and optional footer shortcuts).
 */
export const SHELL_NAV_ITEMS: readonly ShellNavItem[] = [
  { route: 'onboarding', icon: '*', label: 'Setup', section: 'primary' },
  { route: 'home', icon: 'H', label: 'Home', section: 'primary' },
  { route: 'fleet', icon: '#', label: 'Fleet', section: 'primary' },
  { route: 'decisions', icon: '?', label: 'Needs You', section: 'primary' },
  { route: 'terminal', icon: '>', label: 'Sessions', section: 'primary' },
  { route: 'plan', icon: '≡', label: 'Plan', section: 'primary' },
  { route: 'runs', icon: '@', label: 'Runs', section: 'primary' },
  { route: 'prs', icon: '&', label: 'PRs', section: 'primary' },
  { route: 'drops', icon: '[]', label: 'Drops', section: 'primary' },
  { route: 'evals', icon: '$', label: 'Evals', section: 'primary' },
  { route: 'copilot', icon: '✦', label: 'Co-Pilot', section: 'secondary' },
  { route: 'dispatch', icon: '!', label: 'Dispatch', section: 'secondary' },
  { route: 'config', icon: '~', label: 'Settings', section: 'secondary' },
  { route: 'devices', icon: '=', label: 'Devices', section: 'secondary' },
  {
    route: 'intelligence',
    icon: 'i',
    label: 'Intelligence',
    section: 'secondary',
    maturity: 'alpha',
  },
  { route: 'analytics', icon: '^', label: 'Analytics', section: 'secondary', maturity: 'alpha' },
  { route: 'finetune', icon: '%', label: 'Finetune', section: 'secondary', maturity: 'alpha' },
  { route: 'doctor', icon: '+', label: 'Doctor', section: 'secondary' },
];

/** Routes that show nothing until a project is registered. */
const FARM_ROUTES = new Set<ShellRoute>([
  'fleet',
  'plan',
  'runs',
  'evals',
  'dispatch',
  'devices',
  'intelligence',
  'analytics',
  'finetune',
]);

/**
 * The registered projects, or `previous` while they are not known: a reconnect or a failed read
 * must not hide the navigation of a farm that has some.
 */
export function knownProjectCount(
  state: {
    projectDefaultBranches: Readonly<Record<string, string>>;
    hydrated: { projects: boolean };
    bootstrapFailed: { projects: boolean };
  },
  previous: number | null,
): number | null {
  const count = Object.keys(state.projectDefaultBranches).length;
  return count || (state.hydrated.projects && !state.bootstrapFailed.projects) ? count : previous;
}

export interface VisibleShellNavSections {
  primary: ShellNavItem[];
  secondary: ShellNavItem[];
  /** With no project: the farm routes, kept out of the two lists above. */
  farm: ShellNavItem[];
}

export function visibleShellNavSections(
  connection: string,
  flags: Readonly<FeatureFlagsMap>,
  projectCount: number | null = null,
): VisibleShellNavSections {
  const farm: ShellNavItem[] = [];
  const primary: ShellNavItem[] = [];
  const secondary: ShellNavItem[] = [];
  for (const item of SHELL_NAV_ITEMS) {
    if (item.route === 'onboarding' && connection === 'connected') continue;
    if (!isShellRouteEnabled(item.route, flags)) continue;
    if (projectCount === 0 && FARM_ROUTES.has(item.route)) farm.push(item);
    else if (item.section === 'secondary') secondary.push(item);
    else primary.push(item);
  }
  return { primary, secondary, farm };
}

export const SHELL_ALPHA_ROUTES: ReadonlySet<string> = new Set(
  SHELL_NAV_ITEMS.filter((item) => item.maturity === 'alpha').map((item) => item.route),
);

/** Whether a shell route (or legacy route alias) is enabled under the active feature flags. */
export function isShellRouteEnabled(route: string, flags: Readonly<FeatureFlagsMap>): boolean {
  if (route === 'copilot') return flags.copilot;
  if (route === 'devices') return flags.devices;
  if (route === 'drops' || route === 'clipboard') return flags.drops;
  if (route === 'violations' || SHELL_ALPHA_ROUTES.has(route)) return flags.alphaFeatures;
  return true;
}

export function navItemTitle(item: Pick<ShellNavItem, 'label' | 'shortcut'>): string {
  return item.shortcut ? `${item.label} · ${item.shortcut}` : item.label;
}

/**
 * Alias `#sessions` / `#sessions/<slot>` / `#runs` onto `'terminal'`, `#chat` / `#chat/...` onto `'native'`,
 * `#settings` / `#settings/...` onto `'config'`, and `#inbox` onto `'decisions'`.
 */
export function normalizeShellHashPath(hashPath: string): string {
  if (hashPath === 'settings') return 'config';
  if (hashPath.startsWith('settings/')) return `config/${hashPath.slice('settings/'.length)}`;
  if (hashPath === 'inbox') return 'decisions';
  if (hashPath === 'sessions' || hashPath === 'runs') return 'terminal';
  if (hashPath.startsWith('sessions/')) return `terminal/${hashPath.slice('sessions/'.length)}`;
  if (hashPath === 'chat') return 'native';
  if (hashPath.startsWith('chat/')) return `native/${hashPath.slice('chat/'.length)}`;
  return hashPath;
}

export const SIDEBAR_WIDTH_PREF_KEY = 'farmslot:sidebar-expanded-width';

/** Routes whose view owns its own scroll regions and needs a height-bounded flex content box. */
const STACKED_CONTENT_ROUTES = new Set([
  'home',
  'native',
  'copilot',
  'drops',
  'clipboard',
  'config',
  'doctor',
]);

export function contentClassForRoute(route: string): string {
  return STACKED_CONTENT_ROUTES.has(route) ? 'fa-content fa-content--stacked' : 'fa-content';
}

export function pinnedWorkerReadError(state: ResourceQueryState<TmuxWorkerListResult>): string {
  if (state.error) {
    if (['RESOURCE_SOURCE_UNAVAILABLE', 'RESOURCE_SOURCE_CHANGED'].includes(state.error.code))
      return '';
    return state.error.message;
  }
  return (
    state.data?.nodes
      .filter((node) => node.connected && !node.ok)
      .map((node) => `${node.nodeId}: ${node.error ?? 'worker inventory unavailable'}`)
      .join('; ') ?? ''
  );
}

export function parseStoredSidebarWidth(value: string | null): number {
  if (!value) return DEFAULT_SIDEBAR_WIDTH;
  return clampSidebarWidth(Number(value));
}

export function sidebarRunCounts(
  runs: readonly RunListRow[],
  filters: GlobalFilters,
  slots: readonly SlotStatus[],
) {
  return countRunTabs(runs, { ...filters, slotMachines: slotMachineMap(slots) });
}

export function activeSidebarRuns(
  runs: readonly RunListRow[],
  globalFilters: GlobalFilters,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine'>[],
  limit = 8,
): RunListRow[] {
  return activeRunsForGlobalFilters(runs, globalFilters, slots).slice(0, limit);
}

export function sidebarRunRoute(run: Pick<Run, 'id' | 'slotId' | 'status'>): string {
  return run.slotId && run.status !== 'failed' ? `#slot/${run.slotId}` : `#run/${run.id}`;
}

export function sidebarRunSummary(
  run: Pick<Run, 'summary' | 'branch' | 'ticketOrPr' | 'steps'>,
): string {
  const running = run.steps.find((step) => step.status === 'running');
  return (
    (run.summary ? taskTitleText(run.summary) : '') ||
    running?.detail?.trim() ||
    (running ? `Running ${running.name}` : '') ||
    run.branch?.trim() ||
    run.ticketOrPr
  );
}

export function sidebarPreviewSteps(steps: readonly RunStep[], limit = 5): RunStep[] {
  if (steps.length <= limit) return [...steps];
  const runningIndex = steps.findIndex((step) => step.status === 'running');
  if (runningIndex < 0) return steps.slice(0, limit);
  const start = Math.max(0, Math.min(runningIndex - 1, steps.length - limit));
  return steps.slice(start, start + limit);
}

export function isPinnedNativeSessionVisible(
  pin: Pick<PinnedNativeSessionPreference, 'executionNodeId'>,
  filters: GlobalFilters,
  localGatewayMachine?: string,
): boolean {
  if (filters.machines.length === 0) return true;
  if (filters.machines.includes(pin.executionNodeId)) return true;
  return (
    pin.executionNodeId === 'local' &&
    Boolean(localGatewayMachine && filters.machines.includes(localGatewayMachine))
  );
}

export function pinnedNativeSessionStatusColor(status: string): string {
  if (status === 'running' || status === 'idle') return '#00ff88';
  if (status === 'waiting' || status === 'starting' || status === 'reconnecting') return '#ffcc00';
  if (status === 'failed') return '#ff4444';
  return '#8888a0';
}

export interface PinnedNativeSessionDisplay {
  displayLabel: string;
  summary: string;
  statusLabel: string;
  statusColor: string;
  needsAttention: boolean;
  /** `Chat`, or the Co-Pilot persona name (default `Co-Pilot`). */
  badge: string;
  href: string;
  selected: boolean;
  isCopilot: boolean;
  title: string;
  executionNodeId: string;
  session?: NativeSessionInfo;
}

export function nativeSessionIndexKey(executionNodeId: string, id: string): string {
  return `${executionNodeId}:${id}`;
}

export function indexNativeSessions(
  sessions: readonly NativeSessionInfo[],
): ReadonlyMap<string, NativeSessionInfo> {
  const index = new Map<string, NativeSessionInfo>();
  for (const session of sessions) {
    index.set(nativeSessionIndexKey(session.executionNodeId, session.id), session);
  }
  return index;
}

function pinnedNativeSessionStatusDisplay(
  session: NativeSessionInfo | undefined,
  isCopilot: boolean,
  copilotStatus: CopilotRuntimeSession['status'] | undefined,
): { statusLabel: string; statusColor: string; needsAttention: boolean } {
  const hasPendingRequest = nativeSessionHasPendingRequest(session);
  const hasQueuedInput = session?.state === 'idle' && (session.queuedCount ?? 0) > 0;
  const displayState = session
    ? hasPendingRequest
      ? 'waiting'
      : session.state === 'waiting'
        ? 'running'
        : hasQueuedInput
          ? 'queued'
          : session.state
    : undefined;
  const statusLabel = isCopilot
    ? (displayState ?? copilotStatus ?? 'offline')
    : (displayState ?? 'offline');
  const statusColor = pinnedNativeSessionStatusColor(
    statusLabel === 'queued' ? 'running' : statusLabel,
  );
  return {
    statusLabel,
    statusColor,
    needsAttention: hasPendingRequest || statusLabel === 'failed',
  };
}

export function resolvePinnedNativeSessionDisplay(
  pin: PinnedNativeSessionPreference,
  context: {
    nativeSessions: ReadonlyMap<string, NativeSessionInfo> | readonly NativeSessionInfo[];
    copilotSession?: CopilotRuntimeSession | null;
    route: ShellRoute;
    nativeSessionParam: string;
    nativeNodeParam: string;
  },
): PinnedNativeSessionDisplay {
  const session =
    'get' in context.nativeSessions
      ? context.nativeSessions.get(nativeSessionIndexKey(pin.executionNodeId, pin.nativeSessionId))
      : context.nativeSessions.find(
          (candidate) =>
            candidate.id === pin.nativeSessionId &&
            candidate.executionNodeId === pin.executionNodeId,
        );
  const copilot = context.copilotSession;
  const copilotActive = Boolean(
    copilot && ['starting', 'running', 'reconnecting'].includes(copilot.status),
  );
  const isCopilot = Boolean(
    copilotActive &&
    copilot?.nativeSession?.sessionId === pin.nativeSessionId &&
    (copilot.nativeSession.executionNodeId ?? 'local') === pin.executionNodeId,
  );
  const displayLabel =
    pin.label?.trim() ||
    (isCopilot
      ? copilotDisplayName(copilot)
      : session
        ? defaultNativeSessionPinLabel(session, false)
        : `Chat ${pin.nativeSessionId.slice(0, 8)}`);
  const { statusLabel, statusColor, needsAttention } = pinnedNativeSessionStatusDisplay(
    session,
    isCopilot,
    copilot?.status,
  );
  const href = isCopilot
    ? '#copilot'
    : `#native?sessionId=${encodeURIComponent(pin.nativeSessionId)}&executionNodeId=${encodeURIComponent(pin.executionNodeId)}`;
  const matchesSelectedTarget =
    context.nativeSessionParam === pin.nativeSessionId &&
    (context.nativeNodeParam || 'local') === pin.executionNodeId;
  const selected =
    (isCopilot && context.route === 'copilot' && !context.nativeSessionParam) ||
    ((context.route === 'native' || context.route === 'copilot') && matchesSelectedTarget);
  const badge = isCopilot ? copilotDisplayName(copilot) : 'Chat';
  const summary =
    isCopilot && copilot
      ? [copilot.runner, copilot.model].filter(Boolean).join(' · ') || copilotDisplayName(copilot)
      : session
        ? `${session.observedModel || session.model || session.runner} · ${session.cwd}`
        : 'Offline or closed session';
  const title = `${displayLabel} · ${pin.executionNodeId} · ${pin.nativeSessionId.slice(0, 8)} (${statusLabel})`;
  return {
    displayLabel,
    summary,
    statusLabel,
    statusColor,
    needsAttention,
    badge,
    href,
    selected,
    isCopilot,
    title,
    executionNodeId: pin.executionNodeId,
    session,
  };
}
