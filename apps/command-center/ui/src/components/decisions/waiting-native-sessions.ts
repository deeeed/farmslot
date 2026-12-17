import {
  css,
  html,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
  unsafeCSS,
} from 'lit';

import {
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionTargetRef,
  selectWaitingStandaloneNativeSessions,
  type SlotStatus,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import type { AppShellHost } from '../app-shell/types.js';
import { isPinnedNativeSessionVisible, type ShellNavItem } from '../app-shell-nav-model.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { nativeSessionHref } from '../terminal/split-view-model.js';

export type SidebarWaitingHost = Pick<
  AppShellHost,
  '_sidebarExpanded' | 'pinnedNativeSessionsByKey' | 'pinnedSlots' | 'globalFilters' | 'fleetSlots'
> & { pinnedCopilotSession: Pick<CopilotRuntimeSession, 'nativeSession'> | null };

const WARN = unsafeCSS(colors.statusWarn);
const MONO = unsafeCSS(fonts.mono);

export const waitingNativeSessionsStyles = css`
  .waiting-sessions-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 12px;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid ${WARN}44;
    background: ${WARN}0e;
  }
  .waiting-sessions-head,
  .waiting-session-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .waiting-sessions-title {
    font-size: 12px;
    font-weight: 700;
    color: ${WARN};
  }
  .waiting-sessions-badge {
    font-family: ${MONO};
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    background: ${WARN}26;
    color: ${WARN};
  }
  .waiting-session-card {
    padding: 8px 10px;
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${WARN}33;
  }
  .waiting-session-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .waiting-session-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .waiting-session-name {
    font-size: 13px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .waiting-session-meta {
    font-family: ${MONO};
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
`;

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

export const inboxHeaderCount = (pending: number, waiting: number) =>
  waiting <= 0
    ? `${pending} pending`
    : `${pending} pending · ${waiting} waiting chat${waiting === 1 ? '' : 's'}`;

export function renderInboxEmptyState(
  hydrating: boolean,
  selectedDecisionId: string,
  totalDecisions: number,
) {
  if (hydrating) return html`<farm-hydrating message="Loading decisions…"></farm-hydrating>`;
  const text = selectedDecisionId
    ? 'This decision is no longer available in the current inbox.'
    : totalDecisions === 0
      ? 'No pending decisions'
      : 'No decisions match current filters';
  return html`<div class="empty-state">
    <div class="empty-check">&#10003;</div>
    <div class="empty-text">${text}</div>
  </div>`;
}

export function renderWaitingNativeSessionsSection(sessions: readonly NativeSessionInfo[]) {
  if (sessions.length === 0) return nothing;
  return html`<section
    class="waiting-sessions-section"
    data-testid="inbox-waiting-sessions"
    aria-label="Waiting standalone chat sessions"
  >
    <div class="waiting-sessions-head">
      <span class="waiting-sessions-title">Waiting Chat Sessions</span>
      <span class="waiting-sessions-badge" data-testid="inbox-waiting-sessions-count"
        >${sessions.length} waiting</span
      >
    </div>
    ${sessions.map((s) => {
      const label = s.name?.trim() || `Chat ${s.id.slice(0, 8)}`;
      return html`<div class="waiting-session-card" data-waiting-session-id=${s.id}>
        <div class="waiting-session-info">
          <div class="waiting-session-top">
            <span class="waiting-sessions-badge">WAITING</span>
            <span class="waiting-session-name">${label}</span>
          </div>
          <div class="waiting-session-meta">
            ${s.executionNodeId} · ${s.observedModel || s.model || s.runner} · Waiting for approval
            or input
          </div>
        </div>
        <a class="decision-open-link" href=${nativeSessionHref(s)}>Open chat -></a>
      </div>`;
    })}
  </section>`;
}

export class WaitingNativeSessionsController implements ReactiveController {
  private readonly sessionsQuery: ResourceQueryController<NativeSessionListResult>;
  private readonly copilotQuery: ResourceQueryController<CopilotStatusResult>;
  private sessions: readonly NativeSessionInfo[] = [];
  private copilotNativeSession: NativeSessionTargetRef | null = null;
  private filterMachines: readonly string[] = [];
  private localGatewayMachine?: string;
  private workspaceAccess: 'farm' | 'native' | 'none' = 'none';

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
    workspaceAccess: 'farm' | 'native' | 'none' = 'none',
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
  const local = resolveLocalGatewayMachine(host.fleetSlots);
  const all = selectWaitingStandaloneNativeSessions(
    [...host.pinnedNativeSessionsByKey.values()],
    host.pinnedCopilotSession?.nativeSession,
  ).filter((s) => isPinnedNativeSessionVisible(s, host.globalFilters, local));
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
