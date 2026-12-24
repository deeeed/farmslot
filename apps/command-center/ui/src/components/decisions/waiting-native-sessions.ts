import { html, nothing, type ReactiveController, type ReactiveControllerHost } from 'lit';

import {
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  type GatewayWorkspaceAccess,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionTargetRef,
  selectWaitingStandaloneNativeSessions,
  type SlotStatus,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { colors } from '../../styles/theme-tokens.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import type { AppShellHost } from '../app-shell/types.js';
import type { ShellNavItem } from '../app-shell-nav-model.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { nativeSessionHref } from '../terminal/split-view-model.js';

import { selectShellWaitingSessions } from './needs-you-model.js';

export type SidebarWaitingHost = Pick<
  AppShellHost,
  '_sidebarExpanded' | 'pinnedNativeSessionsByKey' | 'pinnedSlots' | 'globalFilters' | 'fleetSlots'
> & { pinnedCopilotSession: Pick<CopilotRuntimeSession, 'nativeSession'> | null };

export function filterWaitingNativeSessions(
  sessions: readonly NativeSessionInfo[],
  filterMachines: readonly string[],
  localGatewayMachine?: string,
  copilotNativeSession?: NativeSessionTargetRef | null,
): NativeSessionInfo[] {
  const waiting = selectWaitingStandaloneNativeSessions(sessions, copilotNativeSession);
  if (filterMachines.length === 0) return waiting;
  return waiting.filter(
    (s) =>
      filterMachines.includes(s.executionNodeId) ||
      (s.executionNodeId === 'local' &&
        Boolean(localGatewayMachine && filterMachines.includes(localGatewayMachine))),
  );
}

export class WaitingNativeSessionsController implements ReactiveController {
  private readonly sessionsQuery: ResourceQueryController<NativeSessionListResult>;
  private readonly copilotQuery: ResourceQueryController<CopilotStatusResult>;
  private sessions: readonly NativeSessionInfo[] = [];
  private copilotNativeSession: NativeSessionTargetRef | null = null;
  private filterMachines: readonly string[] = [];
  private localGatewayMachine?: string;
  private workspaceAccess: GatewayWorkspaceAccess = 'none';

  constructor(private readonly host: ReactiveControllerHost) {
    this.host.addController(this);
    this.sessionsQuery = new ResourceQueryController<NativeSessionListResult>(host, (result) => {
      this.sessions = this.sessionsQuery.belongsToWorkspace ? (result.data?.sessions ?? []) : [];
    });
    this.copilotQuery = new ResourceQueryController<CopilotStatusResult>(host, (result) => {
      this.copilotNativeSession = this.copilotQuery.belongsToWorkspace
        ? (result.data?.session?.nativeSession ?? null)
        : null;
    });
  }

  hostConnected(): void {
    this.syncQueries();
  }

  hostDisconnected(): void {
    this.sessionsQuery.setQuery(undefined);
    this.copilotQuery.setQuery(undefined);
  }

  syncContext(
    filterMachines: readonly string[],
    slots?: readonly SlotStatus[],
    workspaceAccess: GatewayWorkspaceAccess = 'none',
  ): void {
    this.filterMachines = filterMachines;
    this.localGatewayMachine = resolveLocalGatewayMachine(slots ?? []);
    this.workspaceAccess = workspaceAccess;
    this.syncQueries();
  }

  private syncQueries(): void {
    const owner = getResourceNativeOwnerId();
    this.sessionsQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
    this.copilotQuery.setQuery(
      this.workspaceAccess === 'farm'
        ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {})
        : undefined,
    );
  }

  get waitingSessions(): NativeSessionInfo[] {
    return filterWaitingNativeSessions(
      this.sessions,
      this.filterMachines,
      this.localGatewayMachine,
      this.copilotNativeSession,
    );
  }
}

export function selectSidebarWaitingSessions(host: Omit<SidebarWaitingHost, '_sidebarExpanded'>) {
  const all = selectShellWaitingSessions(host);
  const pinned = new Set(
    host.pinnedSlots.map((p) =>
      'nativeSessionId' in p ? `${p.executionNodeId}:${p.nativeSessionId}` : '',
    ),
  );
  return { all, unpinned: all.filter((s) => !pinned.has(`${s.executionNodeId}:${s.id}`)) };
}

export function renderSidebarWaitingBadge(
  host: Omit<SidebarWaitingHost, '_sidebarExpanded'>,
  route: ShellNavItem['route'],
) {
  if (route !== 'terminal') return nothing;
  const count = selectSidebarWaitingSessions(host).all.length;
  if (count <= 0) return nothing;
  return html`<span
    class="fa-badge-count"
    style="background:${colors.statusWarn};color:#111827;font-weight:700"
    data-testid="sidebar-waiting-sessions-badge"
    title=${`${count} standalone chat session${count === 1 ? '' : 's'} waiting for input`}
    >${count}</span
  >`;
}

export function renderUnpinnedWaitingNav(host: SidebarWaitingHost) {
  if (!host._sidebarExpanded) return nothing;
  const { unpinned } = selectSidebarWaitingSessions(host);
  if (unpinned.length === 0) return nothing;
  return html`<div
    class="fa-active-runs"
    data-testid="sidebar-unpinned-waiting"
    aria-label="Waiting standalone chat sessions"
  >
    <div class="fa-active-runs-head" style="color:${colors.statusWarn}">
      <span>Waiting chats</span><span>${unpinned.length}</span>
    </div>
    ${unpinned.map(
      (s) =>
        html`<a
          class="fa-active-run"
          style="border-left:2px solid ${colors.statusWarn}"
          href=${nativeSessionHref(s)}
          data-waiting-session-id=${s.id}
        >
          <div class="fa-active-run-top">
            <span class="fa-active-run-ticket">${s.name?.trim() || s.id.slice(0, 8)}</span>
            <span class="fa-active-run-worker" style="--worker-color:${colors.statusWarn}">
              <span class="fa-active-run-worker-dot"></span>waiting
            </span>
          </div>
        </a>`,
    )}
  </div>`;
}
