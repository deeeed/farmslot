import { html, nothing, type TemplateResult } from 'lit';

import type {
  NativeSessionAnalytics,
  NativeSessionExecutionNode,
  NativeSessionInfo,
  NativeSessionLivenessSummary,
} from '@farmslot/protocol';
import type {
  NativeContextFillMetrics,
  NativeHistoryWindowSummary,
  NativeWork,
  ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import './native-read-status-view.js';
import './native-session-liveness-ui.js';
import '../shared/sleek-select.js';
import '../shared/workspace-pin.js';

import { defaultNativeSessionPinLabel } from '../../utils/pinned-slots.js';
import type { SleekPickerFilterPill } from '../shared/sleek-picker-model.js';

import { renderContextFillPill } from './native-context-meter-ui.js';
import type { NativeDisplayMode } from './native-display-mode.js';
import { nativeDisplayModeDescription, nativeDisplayModeLabel } from './native-display-mode.js';
import type { NativeReadStatusRowContext } from './native-read-status-view.js';
import { renderSessionCwdChip } from './native-session-cwd-chip.js';
import { renderNativeSessionRenameControl } from './native-session-rename-ui.js';
import { renderSubagentsPill } from './native-subagents-ui.js';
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

export const NATIVE_HOST_UPDATE_PENDING_NOTICE =
  'Host update pending — refreshes automatically after this turn';

export function isNativeSessionHostUpdatePending(
  session:
    | Pick<NativeSessionInfo, 'state' | 'processStopped' | 'executionNodeId' | 'hostUpdatePending'>
    | undefined,
  executionNodes?: readonly Pick<
    NativeSessionExecutionNode,
    'executionNodeId' | 'hostUpdatePending'
  >[],
): boolean {
  if (!session || !isLiveNativeSessionState(session.state) || session.processStopped) return false;
  if (session.hostUpdatePending) return true;
  return Boolean(
    executionNodes?.some(
      (node) => node.executionNodeId === session.executionNodeId && node.hostUpdatePending,
    ),
  );
}

export function renderHostUpdatePendingNotice(hostUpdatePending?: boolean) {
  if (!hostUpdatePending) return nothing;
  return html`<div class="host-update-pending-strip" data-testid="native-host-update-pending">
    <span
      class="host-update-pending-pill"
      role="status"
      title="This session is running on an older native host runtime and will refresh automatically once idle."
      ><span class="host-update-pending-dot" aria-hidden="true"></span
      >${NATIVE_HOST_UPDATE_PENDING_NOTICE}</span
    >
  </div>`;
}

interface NativeSessionHeaderContext {
  compact?: boolean;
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
  sessionAnalytics?: NativeSessionAnalytics | null;
  historyWindow?: NativeHistoryWindowSummary | null;
  contextPopoverOpen?: boolean;
  onToggleContextPopover?: () => void;
  subagentsPopoverOpen?: boolean;
  onToggleSubagentsPopover?: () => void;
  canRename?: boolean;
  renameOpen?: boolean;
  renameDraft?: string;
  renameSaving?: boolean;
  renameError?: string;
  onStartRename?: () => void;
  onRenameInput?: (value: string) => void;
  onSaveRename?: () => void;
  onCancelRename?: () => void;
  livenessSummary?: NativeSessionLivenessSummary | null;
  hostUpdatePending?: boolean;
  omissionNotice?: string;
  onReadSavedOutput?: () => void;
  detailsPopover?: TemplateResult | typeof nothing;
  cwdHomeDirectory?: string;
  cwdCopied?: boolean;
  onCopyCwd?: () => void;
}

function renderSessionOption(ctx: NativeSessionHeaderContext, item: NativeSessionInfo) {
  const isCopilot = isCopilotNativeSession(item, ctx.copilotTarget);
  const isSelected = item.id === ctx.selectedId && item.executionNodeId === ctx.selectedNodeId;
  const filterKey = isLiveNativeSessionState(item.state) || isSelected ? 'active' : 'closed';
  const folder = item.cwd.split('/').filter(Boolean).at(-1) || item.id.slice(0, 8);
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
  const keywords = [isCopilot ? 'co-pilot copilot' : '', alias ?? ''].filter(Boolean).join(' ');
  const profileLabel = item.profileId ?? 'node default';
  const modelLabel = item.model ?? 'default';
  return html`<option
    value=${ctx.sessionChoice(item)}
    data-filter=${filterKey}
    data-keywords=${keywords}
    data-subtitle=${isCopilot
      ? `${item.state} · ${item.cwd} · ${item.executionNodeId} · ${profileLabel}`
      : `${item.cwd} · ${item.executionNodeId} · ${profileLabel}`}
    data-badge=${isCopilot ? 'Co-Pilot' : item.state}
    data-badge-tone=${badgeTone}
    .selected=${isSelected}
  >
    ${isCopilot
      ? `Co-Pilot · ${item.runner} · ${modelLabel} · ${folder} · ${item.executionNodeId} · ${item.id.slice(0, 8)} · ${item.state}`
      : `${alias ? `${alias} · ` : ''}${item.runner} · ${modelLabel} · ${folder} · ${item.executionNodeId} · ${profileLabel} · ${item.id.slice(0, 8)} · ${item.state}`}
  </option>`;
}

function renderHeaderTargetControls(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
) {
  if (ctx.fixedTarget) {
    return html`<strong>Co-Pilot</strong><a href="#native">Launch another agent</a>`;
  }
  if (ctx.worker) {
    return html`<strong data-testid="native-worker-label">${ctx.worker.label}</strong>
      <a href=${`#run/${ctx.worker.runId}`}>Task controls</a>`;
  }
  const orderedSessions = ctx.copilotTarget
    ? [
        ...ctx.sessions.filter((item) => isCopilotNativeSession(item, ctx.copilotTarget)),
        ...ctx.sessions.filter((item) => !isCopilotNativeSession(item, ctx.copilotTarget)),
      ]
    : ctx.sessions;
  const filterPills = nativeSessionFilterPills(ctx.sessions);
  const selectedMissing =
    Boolean(ctx.selectedId) &&
    !ctx.sessions.some(
      (item) => item.id === ctx.selectedId && item.executionNodeId === ctx.selectedNodeId,
    );
  return html`<label class="inline"
      >Sessions<sleek-select
        compact
        searchable
        mode="modal"
        heading="Switch Chat"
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
          data-subtitle="Start a new Farmslot Chat session"
          .selected=${!ctx.selectedId}
        >
          Existing sessions
        </option>
        ${selectedMissing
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
        ${orderedSessions.map((item) => renderSessionOption(ctx, item))}
      </sleek-select></label
    >
    ${session
      ? html`<button data-testid="native-new" ?disabled=${ctx.busy} @click=${() => ctx.select('')}>
          New session
        </button>`
      : nothing}`;
}

function renderHeaderContextPill(ctx: NativeSessionHeaderContext) {
  if (!ctx.session || !ctx.onToggleContextPopover) return nothing;
  return renderContextFillPill({
    metrics: ctx.contextFill,
    analytics: ctx.sessionAnalytics,
    historyWindow: ctx.historyWindow,
    open: Boolean(ctx.contextPopoverOpen),
    onToggle: ctx.onToggleContextPopover,
  });
}

function renderHeaderSubagentsPill(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
) {
  if (!session || !ctx.onToggleSubagentsPopover) return nothing;
  return renderSubagentsPill({
    subagents: ctx.sessionAnalytics?.subagents,
    activeSubagentCount: ctx.sessionAnalytics?.activeSubagentCount,
    totalSubagentCount: ctx.sessionAnalytics?.subagentCount,
    sessionState: session.state,
    open: Boolean(ctx.subagentsPopoverOpen),
    onToggle: ctx.onToggleSubagentsPopover,
  });
}

function renderHeaderRenameControl(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
) {
  if (
    !session ||
    !ctx.canRename ||
    !ctx.onStartRename ||
    !ctx.onRenameInput ||
    !ctx.onSaveRename ||
    !ctx.onCancelRename
  ) {
    return nothing;
  }
  return renderNativeSessionRenameControl({
    currentName: session.name,
    open: Boolean(ctx.renameOpen),
    draft: ctx.renameDraft ?? '',
    saving: ctx.renameSaving,
    error: ctx.renameError,
    disabled: ctx.busy || !ctx.connected,
    onStart: ctx.onStartRename,
    onInput: ctx.onRenameInput,
    onSave: ctx.onSaveRename,
    onCancel: ctx.onCancelRename,
  });
}

function shouldShowCompactReadStatus(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
): boolean {
  const runningWork = Boolean(session?.state === 'running' && ctx.work);
  const needsAttention =
    !ctx.connected ||
    Boolean(ctx.readError) ||
    !ctx.caughtUp ||
    Boolean(ctx.unavailableSince) ||
    ctx.historyObservation?.status === 'stale' ||
    Boolean(ctx.unsupported) ||
    Boolean(ctx.refreshingHistory) ||
    ctx.taskHistory;
  return runningWork || needsAttention;
}

function renderSavedJournalButton(ctx: NativeSessionHeaderContext) {
  if (!ctx.omissionNotice || !ctx.onReadSavedOutput) return nothing;
  return html`<button
    type="button"
    class="saved-journal-pill"
    data-testid="native-read-saved-output"
    title=${ctx.omissionNotice}
    aria-label=${`${ctx.omissionNotice} Read saved output`}
    @click=${ctx.onReadSavedOutput}
  >
    ${ctx.compact ? 'Saved journal' : 'Read saved output'}
  </button>`;
}

function renderHeaderUtilityButtons(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
) {
  const filesLabel = ctx.workspace ? 'Conversation' : ctx.compact ? 'Files' : 'Files / Changes';
  return html`${session && ctx.workspaceAllowed
      ? html`<button
          aria-pressed=${ctx.workspace}
          data-testid="native-workspace-toggle"
          title=${ctx.compact
            ? 'Toggle Files / Changes (⌘D / ⌘⇧D)'
            : 'Toggle split Files / Changes drawer (⌘D / ⌘⇧D)'}
          @click=${ctx.toggleWorkspace}
        >
          ${filesLabel}${ctx.requestCount ? ` · ${ctx.requestCount} waiting` : ''}
          ${ctx.compact
            ? nothing
            : html`<kbd class="drawer-shortcut-kbd" aria-hidden="true">⌘D</kbd>`}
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
          ${!ctx.workspaceAllowed && !ctx.compact
            ? html`<kbd class="drawer-shortcut-kbd" aria-hidden="true">⌘⇧D</kbd>`
            : nothing}
        </button>`
      : nothing}
    ${renderHeaderSubagentsPill(ctx, session)} ${renderHeaderContextPill(ctx)}
    <button data-testid="native-fullscreen" @click=${ctx.toggleFullscreen}>
      ${ctx.fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
    </button>`;
}

function renderCompactWorkerHeader(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
  status: NativeReadStatusRowContext,
) {
  return html`
    <div class="bar bar--compact-worker" data-testid="native-compact-worker-bar">
      <div class="bar-group bar-group--left">
        <strong class="worker-role-chip" data-testid="native-worker-label"
          >${ctx.worker!.label}</strong
        >
        ${session && ctx.connected && ctx.caughtUp && ctx.livenessSummary
          ? html`<native-session-liveness-pill
              .sessionState=${session.state}
              .summary=${ctx.livenessSummary}
              .active=${ctx.connected && ctx.caughtUp}
            ></native-session-liveness-pill>`
          : nothing}
        ${shouldShowCompactReadStatus(ctx, session)
          ? html`<native-read-status class="inline-status" .context=${status}></native-read-status>`
          : nothing}
      </div>
      <div class="bar-group bar-group--right">
        ${renderSavedJournalButton(ctx)}
        ${renderSessionCwdChip({
          cwd: session?.cwd,
          homeDirectory: ctx.cwdHomeDirectory,
          copied: ctx.cwdCopied,
          onCopy: ctx.onCopyCwd,
          compact: true,
        })}
        <a class="bar-link" href=${`#run/${ctx.worker!.runId}`}>Task controls</a>
        ${ctx.detailsPopover ?? nothing} ${renderHeaderUtilityButtons(ctx, session)}
      </div>
    </div>
    ${renderHostUpdatePendingNotice(ctx.hostUpdatePending)}
  `;
}

export function renderNativeSessionHeader(ctx: NativeSessionHeaderContext) {
  const session = ctx.session;
  const status: NativeReadStatusRowContext = {
    ...ctx,
    selected: Boolean(ctx.selectedId),
    sessionState: session?.state,
  };
  if (ctx.compact && ctx.worker) {
    return renderCompactWorkerHeader(ctx, session, status);
  }
  const pinLabel =
    session && !ctx.worker
      ? defaultNativeSessionPinLabel(
          session,
          Boolean(ctx.fixedTarget || isCopilotNativeSession(session, ctx.copilotTarget)),
        )
      : '';
  return html`
    <div class="bar">
      ${renderHeaderTargetControls(ctx, session)} ${renderHeaderRenameControl(ctx, session)}
      ${renderSessionCwdChip({
        cwd: session?.cwd,
        homeDirectory: ctx.cwdHomeDirectory,
        copied: ctx.cwdCopied,
        onCopy: ctx.onCopyCwd,
      })}
      ${session && ctx.connected && ctx.caughtUp && ctx.livenessSummary
        ? html`<native-session-liveness-pill
            .sessionState=${session.state}
            .summary=${ctx.livenessSummary}
            .active=${ctx.connected && ctx.caughtUp}
          ></native-session-liveness-pill>`
        : nothing}
      ${session && !ctx.worker && ctx.pinAllowed !== false
        ? html`<workspace-pin
            data-testid="native-session-pin"
            .nativeSessionId=${session.id}
            .executionNodeId=${session.executionNodeId}
            .workspaceScope=${ctx.workspaceScope ?? ''}
            .label=${pinLabel}
          ></workspace-pin>`
        : nothing}
      ${renderSavedJournalButton(ctx)} ${renderHeaderUtilityButtons(ctx, session)}
    </div>
    <native-read-status .context=${status}></native-read-status>
    ${renderHostUpdatePendingNotice(ctx.hostUpdatePending)}
  `;
}
