import { html, nothing } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type {
  NativeContextFillMetrics,
  NativeWork,
  ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import './native-read-status-view.js';
import '../shared/sleek-select.js';
import '../shared/workspace-pin.js';

import { defaultNativeSessionPinLabel } from '../../utils/pinned-slots.js';
import type { SleekPickerFilterPill } from '../shared/sleek-picker-model.js';

import { renderContextFillPill } from './native-context-meter-ui.js';
import type { NativeDisplayMode } from './native-display-mode.js';
import { nativeDisplayModeDescription, nativeDisplayModeLabel } from './native-display-mode.js';
import type { NativeReadStatusRowContext } from './native-read-status-view.js';
import type { NativeWorkerViewTarget } from './native-worker-target.js';

export interface NativeSessionCopilotTarget {
  sessionId: string;
  executionNodeId: string;
}

export function isLiveNativeSessionState(state: NativeSessionInfo['state']): boolean {
  return state !== 'closed' && state !== 'failed';
}

export function isCopilotNativeSession(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  copilotTarget?: NativeSessionCopilotTarget,
): boolean {
  if (!copilotTarget) return false;
  return (
    session.id === copilotTarget.sessionId &&
    session.executionNodeId === (copilotTarget.executionNodeId || 'local')
  );
}

export function nativeSessionFilterPills(
  sessions: readonly Pick<NativeSessionInfo, 'state'>[],
): SleekPickerFilterPill[] {
  const activeCount = sessions.filter((item) => isLiveNativeSessionState(item.state)).length;
  return [
    { id: 'active', label: 'Active', count: activeCount },
    { id: 'all', label: 'All', count: sessions.length },
  ];
}

interface NativeSessionHeaderContext {
  worker?: NativeWorkerViewTarget;
  fixedTarget?: boolean;
  copilotTarget?: NativeSessionCopilotTarget;
  pinAllowed?: boolean;
  workspaceScope?: string;
  sessions: NativeSessionInfo[];
  selectedId: string;
  selectedNodeId: string;
  session?: NativeSessionInfo;
  connected: boolean;
  caughtUp: boolean;
  refreshingHistory?: boolean;
  busy: boolean;
  workspace: boolean;
  workspaceAllowed: boolean;
  taskHistory: boolean;
  fullscreen: boolean;
  toggleFullscreen(): void;
  requestCount: number;
  sessionChoice(session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>): string;
  select(id: string, node?: string): void;
  readError?: string;
  readErrorCode?: string;
  unavailableSince?: number;
  observedAt?: number;
  historyObservation?: ResourceQueryState<unknown>;
  unsupported?: boolean;
  work?: NativeWork;
  refresh(): void;
  toggleWorkspace(): void;
  displayMode?: NativeDisplayMode;
  onCycleDisplayMode?: () => void;
  artifactCount?: number;
  artifactsOpen?: boolean;
  onToggleArtifacts?: () => void;
  contextFill?: NativeContextFillMetrics | null;
  contextPopoverOpen?: boolean;
  onToggleContextPopover?: () => void;
}

export function renderNativeSessionHeader(ctx: NativeSessionHeaderContext) {
  const session = ctx.session;
  const status: NativeReadStatusRowContext = {
    ...ctx,
    selected: Boolean(ctx.selectedId),
    sessionState: session?.state,
  };
  const orderedSessions = ctx.copilotTarget
    ? [
        ...ctx.sessions.filter((item) => isCopilotNativeSession(item, ctx.copilotTarget)),
        ...ctx.sessions.filter((item) => !isCopilotNativeSession(item, ctx.copilotTarget)),
      ]
    : ctx.sessions;
  const filterPills = nativeSessionFilterPills(ctx.sessions);
  const pinLabel =
    session && !ctx.worker
      ? defaultNativeSessionPinLabel(
          session,
          Boolean(ctx.fixedTarget || isCopilotNativeSession(session, ctx.copilotTarget)),
        )
      : '';
  return html`
    <div class="bar">
      ${ctx.fixedTarget
        ? html`<strong>Co-Pilot</strong><a href="#native">Launch another agent</a>`
        : ctx.worker
          ? html`<strong data-testid="native-worker-label">${ctx.worker.label}</strong>
              <a href=${`#run/${ctx.worker.runId}`}>Task controls</a>`
          : html`<label class="inline"
                >Sessions<sleek-select
                  compact
                  searchable
                  mode="modal"
                  heading="Switch native session"
                  description="Resume an existing session or start a new one."
                  searchPlaceholder="Search sessions by runner, folder, or node…"
                  activeFilter="active"
                  .filterPills=${filterPills}
                  data-testid="native-session-select"
                  @change=${(e: Event) => {
                    const value = (e.target as HTMLElement & { value: string }).value;
                    const selected = ctx.sessions.find((item) => ctx.sessionChoice(item) === value);
                    if (selected) ctx.select(selected.id, selected.executionNodeId);
                    else if (!value) ctx.select('');
                  }}
                  .value=${ctx.selectedId
                    ? ctx.sessionChoice({ id: ctx.selectedId, executionNodeId: ctx.selectedNodeId })
                    : ''}
                >
                  <option
                    value=""
                    data-filter="active"
                    data-subtitle="Start a new native session"
                    .selected=${!ctx.selectedId}
                  >
                    Existing sessions
                  </option>
                  ${ctx.selectedId &&
                  !ctx.sessions.some(
                    (item) =>
                      item.id === ctx.selectedId && item.executionNodeId === ctx.selectedNodeId,
                  )
                    ? html`<option
                        .selected=${true}
                        data-filter="active"
                        data-badge="Unavailable"
                        data-badge-tone="fail"
                        value=${ctx.sessionChoice({
                          id: ctx.selectedId,
                          executionNodeId: ctx.selectedNodeId,
                        })}
                      >
                        ${ctx.selectedNodeId} · ${ctx.selectedId.slice(0, 8)} · Unavailable
                      </option>`
                    : nothing}
                  ${orderedSessions.map((item) => {
                    const isCopilot = isCopilotNativeSession(item, ctx.copilotTarget);
                    const isSelected =
                      item.id === ctx.selectedId && item.executionNodeId === ctx.selectedNodeId;
                    const filterKey =
                      isLiveNativeSessionState(item.state) || isSelected ? 'active' : 'closed';
                    const folder =
                      item.cwd.split('/').filter(Boolean).at(-1) || item.id.slice(0, 8);
                    const badgeTone = isCopilot
                      ? 'accent'
                      : item.state === 'idle'
                        ? 'ok'
                        : item.state === 'failed'
                          ? 'fail'
                          : item.state === 'closed'
                            ? 'default'
                            : 'accent';
                    const alias = item.name?.trim();
                    const keywords = [isCopilot ? 'co-pilot copilot' : '', alias ?? '']
                      .filter(Boolean)
                      .join(' ');
                    return html`<option
                      value=${ctx.sessionChoice(item)}
                      data-filter=${filterKey}
                      data-keywords=${keywords}
                      data-subtitle=${isCopilot
                        ? `${item.state} · ${item.cwd} · ${item.executionNodeId} · ${item.profileId ?? 'node default'}`
                        : `${item.cwd} · ${item.executionNodeId} · ${item.profileId ?? 'node default'}`}
                      data-badge=${isCopilot ? 'Co-Pilot' : item.state}
                      data-badge-tone=${badgeTone}
                      .selected=${isSelected}
                    >
                      ${isCopilot
                        ? `Co-Pilot · ${item.runner} · ${item.model ?? 'default'} · ${folder} · ${item.executionNodeId} · ${item.id.slice(0, 8)} · ${item.state}`
                        : `${alias ? `${alias} · ` : ''}${item.runner} · ${item.model ?? 'default'} · ${folder} · ${item.executionNodeId} · ${item.profileId ?? 'node default'} · ${item.id.slice(0, 8)} · ${item.state}`}
                    </option>`;
                  })}
                </sleek-select></label
              >
              ${session
                ? html`<button
                    data-testid="native-new"
                    ?disabled=${ctx.busy}
                    @click=${() => ctx.select('')}
                  >
                    New session
                  </button>`
                : nothing} `}
      ${session && !ctx.worker && ctx.pinAllowed !== false
        ? html`<workspace-pin
            data-testid="native-session-pin"
            .nativeSessionId=${session.id}
            .executionNodeId=${session.executionNodeId}
            .workspaceScope=${ctx.workspaceScope ?? ''}
            .label=${pinLabel}
          ></workspace-pin>`
        : nothing}
      ${session && ctx.workspaceAllowed
        ? html`<button
            aria-pressed=${ctx.workspace}
            data-testid="native-workspace-toggle"
            title="Toggle split Files / Changes drawer (⌘⇧D)"
            @click=${ctx.toggleWorkspace}
          >
            ${ctx.workspace ? 'Conversation' : 'Files / Changes'}${ctx.requestCount
              ? ` · ${ctx.requestCount} waiting`
              : ''}
            <kbd class="drawer-shortcut-kbd" aria-hidden="true">⌘⇧D</kbd>
          </button>`
        : nothing}
      ${ctx.onCycleDisplayMode && ctx.displayMode
        ? html`<button
            type="button"
            class="display-mode-pill"
            data-mode=${ctx.displayMode}
            data-testid="native-display-mode-toggle"
            aria-label=${`Display mode: ${nativeDisplayModeLabel(ctx.displayMode)}. Click to cycle.`}
            title=${`${nativeDisplayModeLabel(ctx.displayMode)} mode: ${nativeDisplayModeDescription(ctx.displayMode)}`}
            @click=${ctx.onCycleDisplayMode}
          >
            <span class="display-mode-dot" aria-hidden="true"></span>
            ${nativeDisplayModeLabel(ctx.displayMode)}
          </button>`
        : nothing}
      ${session && (ctx.artifactCount ?? 0) > 0 && ctx.onToggleArtifacts
        ? html`<button
            type="button"
            class="artifacts-badge"
            aria-pressed=${ctx.artifactsOpen ? 'true' : 'false'}
            data-testid="native-artifacts-toggle"
            title=${ctx.workspaceAllowed
              ? 'Toggle conversation artifacts drawer'
              : 'Toggle conversation artifacts drawer (⌘⇧D)'}
            @click=${ctx.onToggleArtifacts}
          >
            ${`Artifacts (${ctx.artifactCount})`}
            ${!ctx.workspaceAllowed
              ? html`<kbd class="drawer-shortcut-kbd" aria-hidden="true">⌘⇧D</kbd>`
              : nothing}
          </button>`
        : nothing}
      ${session && ctx.contextFill && ctx.onToggleContextPopover
        ? renderContextFillPill({
            metrics: ctx.contextFill,
            open: Boolean(ctx.contextPopoverOpen),
            onToggle: ctx.onToggleContextPopover,
          })
        : nothing}
      <button data-testid="native-fullscreen" @click=${ctx.toggleFullscreen}>
        ${ctx.fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
      </button>
    </div>
    <native-read-status .context=${status}></native-read-status>
  `;
}
