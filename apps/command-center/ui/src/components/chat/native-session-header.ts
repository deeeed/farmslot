import { html, nothing, type TemplateResult } from 'lit';

import type {
  NativeSessionAnalytics,
  NativeSessionExecutionNode,
  NativeSessionInfo,
  NativeSessionLivenessSummary,
  NativeSessionObservableWork,
} from '@farmslot/protocol';
import type {
  NativeContextFillMetrics,
  NativeHistoryWindowSummary,
  NativeWork,
  ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import './native-linked-work-bar.js';
import './native-session-cockpit-chips.js';
import './native-read-status-view.js';
import './native-work-bar.js';
import './native-session-liveness-ui.js';
import '../shared/workspace-pin.js';

import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { defaultNativeSessionPinLabel } from '../../utils/pinned-slots.js';
import type { UiToolbarControls } from '../../utils/ui-preferences-storage.js';

import type { NativeDisplayMode } from './native-display-mode.js';
import { nativeDisplayModeDescription, nativeDisplayModeLabel } from './native-display-mode.js';
import type { NativeReadStatusRowContext } from './native-read-status-view.js';
import { renderHeaderTelemetryPills } from './native-session-cost-ui.js';
import { renderSessionCwdChip } from './native-session-cwd-chip.js';
import type { NativeActivityPanel } from './native-session-liveness-ui.js';
import { type NativeModelSwitchContext, renderHeaderModel } from './native-session-model-switch.js';
import { renderNativeSessionRenameControl } from './native-session-rename-ui.js';
import {
  isLiveNativeSessionState,
  type NativeSessionSwitcher,
  renderNativeSessionSwitcher,
} from './native-session-switcher.js';
import { renderSubagentsPill } from './native-subagents-ui.js';
import type { WorkInspectorSource } from './native-work-bar.js';
import type { NativeWorkerViewTarget } from './native-worker-target.js';

export interface NativeSessionCopilotTarget {
  sessionId: string;
  executionNodeId: string;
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
  /** Operator-facing Co-Pilot persona name; routing stays on `#copilot`. */
  copilotLabel?: string;
  pinAllowed?: boolean;
  /** Native-only shell: no Sessions screen or Quick Actions, so the header keeps the switcher. */
  sessionSwitcher?: NativeSessionSwitcher;
  workspaceScope?: string;
  /** Interface & Toolbar visibility; omitted means every optional control shows. */
  toolbar?: Pick<
    UiToolbarControls,
    'workspace' | 'contextMeter' | 'linkedWork' | 'livePlan' | 'skills'
  >;
  selectedId: string;
  selectedNodeId: string;
  session?: NativeSessionInfo;
  connected: boolean;
  caughtUp: boolean;
  refreshingHistory?: boolean;
  busy: boolean;
  workspace: boolean;
  workspaceAllowed: boolean;
  /** The view around the chat has the files, so the chat offers none. */
  externalWorkspace?: boolean;
  taskHistory: boolean;
  fullscreen: boolean;
  toggleFullscreen(): void;
  requestCount: number;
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
  chatCards?: readonly import('@farmslot/protocol').LivePlanChatCard[];
  onOpenCard?: (event: CustomEvent<string>) => void;
  /** Decision cards still waiting on the operator; the badge leads with this when non-zero. */
  openDecisionCount?: number;
  artifactsOpen?: boolean;
  onToggleArtifacts?: () => void;
  contextFill?: NativeContextFillMetrics | null;
  sessionAnalytics?: NativeSessionAnalytics | null;
  historyWindow?: NativeHistoryWindowSummary | null;
  contextPopoverOpen?: boolean;
  onToggleContextPopover?: () => void;
  subagentsPopoverOpen?: boolean;
  onToggleSubagentsPopover?: () => void;
  /** Model and effort picker; absent where the session's model is fixed. */
  modelSwitch?: NativeModelSwitchContext;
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
  /** Live Activity inputs and controls behind the clickable liveness pill. */
  activity?: NativeActivityPanel;
  hostUpdatePending?: boolean;
  /** The live list row's unit; a history read carries an older one or none. */
  observableWork?: NativeSessionObservableWork;
  /** The rest of what the Work Inspector needs, for a session with a unit. */
  workInspector?: WorkInspectorSource;
  /** Why the session's node needs a redeploy or host refresh (`sessionNodeDrift`). */
  nodeDrift?: string;
  omissionNotice?: string;
  loadingOmitted?: boolean;
  onLoadOmitted?: () => void;
  detailsPopover?: TemplateResult | typeof nothing;
  cwdHomeDirectory?: string;
  cwdCopied?: boolean;
  onCopyCwd?: () => void;
}

/**
 * Compact badge naming the node that hosts the session, kept apart from the CWD chip. Amber with
 * the reason in its tooltip when that node is behind, incompatible or waits for a host refresh.
 */
export function renderSessionNodeBadge(executionNodeId?: string, drift?: string) {
  const node = executionNodeId?.trim();
  if (!node) return nothing;
  return html`<span
    class=${drift ? 'node-badge node-badge--drift' : 'node-badge'}
    data-testid="native-session-node-badge"
    data-node-drift=${drift ? 'true' : 'false'}
    title=${drift ? `Session runs on node ${node}\n${drift}` : `Session runs on node ${node}`}
    ><span class="node-badge-label">node</span>${node}</span
  >`;
}

function renderHeaderTargetControls(ctx: NativeSessionHeaderContext) {
  if (ctx.fixedTarget) {
    return html`<strong data-testid="native-copilot-label">${ctx.copilotLabel ?? 'Co-Pilot'}</strong
      ><a href="#native">Launch another agent</a>`;
  }
  if (ctx.worker) {
    return html`<strong data-testid="native-worker-label">${ctx.worker.label}</strong>
      <a href=${`#run/${ctx.worker.runId}`}>Task controls</a>`;
  }
  // Farm users switch and start sessions from the Sessions screen, Quick Actions and Co-Pilot.
  if (!ctx.sessionSwitcher) return nothing;
  return renderNativeSessionSwitcher({
    switcher: ctx.sessionSwitcher,
    selectedId: ctx.selectedId,
    selectedNodeId: ctx.selectedNodeId,
    hasSession: Boolean(ctx.session),
    busy: ctx.busy,
  });
}

function renderHeaderContextPill(ctx: NativeSessionHeaderContext) {
  return renderHeaderTelemetryPills({
    session: ctx.session,
    // The subagents pill owns the subagent count; the context pill must not repeat it.
    hideSubagentLabel: Boolean(ctx.session && ctx.onToggleSubagentsPopover),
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

function renderLoadOmittedButton(ctx: NativeSessionHeaderContext) {
  if (!ctx.omissionNotice || !ctx.onLoadOmitted) return nothing;
  const label = ctx.loadingOmitted ? 'Loading…' : 'Load full output';
  return html`<button
    type="button"
    class="load-omitted-pill"
    data-testid="native-load-omitted"
    title=${ctx.omissionNotice}
    aria-label=${`${ctx.omissionNotice} ${label}`}
    ?disabled=${ctx.loadingOmitted}
    @click=${ctx.onLoadOmitted}
  >
    ${label}
  </button>`;
}

function showsWorkspaceToggle(ctx: NativeSessionHeaderContext): boolean {
  if (!ctx.workspaceAllowed || ctx.externalWorkspace) return false;
  // An open Workspace keeps its toggle so a hidden control can still close it.
  return ctx.toolbar?.workspace !== false || ctx.workspace;
}

function renderHeaderUtilityButtons(
  ctx: NativeSessionHeaderContext,
  session: NativeSessionInfo | undefined,
) {
  const filesLabel = ctx.workspace ? 'Conversation' : ctx.compact ? 'Files' : 'Files / Changes';
  // The Cmd+D alias exists on a Mac only; the chord itself follows the operator's binding.
  const workspaceKey =
    shortcutHint('sessions.workspaceBesideAlias') || shortcutHint('sessions.workspaceBeside');
  const workspaceKeys = [
    shortcutHint('sessions.workspaceBesideAlias'),
    shortcutHint('sessions.workspaceBeside'),
  ]
    .filter(Boolean)
    .join(' / ');
  return html`${session && showsWorkspaceToggle(ctx)
      ? html`<button
          aria-pressed=${ctx.workspace}
          data-testid="native-workspace-toggle"
          title=${`${ctx.compact ? 'Toggle Files / Changes' : 'Toggle split Files / Changes drawer'} (${workspaceKeys})`}
          data-workbench-opener
          @click=${ctx.toggleWorkspace}
        >
          ${filesLabel}${ctx.requestCount ? ` · ${ctx.requestCount} waiting` : ''}
          ${ctx.compact
            ? nothing
            : html`<kbd class="drawer-shortcut-kbd" aria-hidden="true">${workspaceKey}</kbd>`}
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
            ? 'Toggle conversation cards drawer'
            : `Toggle conversation cards drawer (${shortcutHint('sessions.workspaceBeside')})`}
          data-open-count=${ctx.openDecisionCount ?? 0}
          @click=${ctx.onToggleArtifacts}
        >
          ${ctx.openDecisionCount
            ? `Cards: ${ctx.openDecisionCount} open`
            : `Cards (${ctx.artifactCount})`}
          ${!ctx.workspaceAllowed && !ctx.compact
            ? html`<kbd class="drawer-shortcut-kbd" aria-hidden="true"
                >${shortcutHint('sessions.workspaceBeside')}</kbd
              >`
            : nothing}
        </button>`
      : nothing}
    ${renderHeaderSubagentsPill(ctx, session)}
    ${ctx.toolbar?.contextMeter === false ? nothing : renderHeaderContextPill(ctx)}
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
        ${renderSessionNodeBadge(session?.executionNodeId, ctx.nodeDrift)}
        ${session && ctx.connected && ctx.caughtUp && ctx.livenessSummary
          ? html`<native-session-liveness-pill
              .sessionState=${session.state}
              .summary=${ctx.livenessSummary}
              .active=${ctx.connected && ctx.caughtUp}
              .activity=${ctx.activity}
            ></native-session-liveness-pill>`
          : nothing}
        ${shouldShowCompactReadStatus(ctx, session)
          ? html`<native-read-status class="inline-status" .context=${status}></native-read-status>`
          : nothing}
      </div>
      <div class="bar-group bar-group--right">
        ${renderLoadOmittedButton(ctx)}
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
          ctx.copilotLabel,
        )
      : '';
  return html`
    <div class="bar">
      <div class="bar-group bar-group--identity">
        ${renderHeaderTargetControls(ctx)} ${renderHeaderModel(ctx, session)}
        ${renderSessionNodeBadge(session?.executionNodeId, ctx.nodeDrift)}
        ${renderHeaderRenameControl(ctx, session)}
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
              .activity=${ctx.activity}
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
      </div>
      <div class="bar-group bar-group--actions">
        ${session && !ctx.worker
          ? html`<native-session-cockpit-chips
              .session=${session}
              .chatCards=${ctx.chatCards ?? []}
              .toolbar=${ctx.toolbar}
              @live-plan-card=${ctx.onOpenCard}
            ></native-session-cockpit-chips>`
          : nothing}
        ${renderLoadOmittedButton(ctx)} ${renderHeaderUtilityButtons(ctx, session)}
      </div>
    </div>
    ${session && !ctx.worker && ctx.toolbar?.linkedWork !== false
      ? html`<native-linked-work-bar
          data-testid="native-linked-work-bar"
          .session=${session}
        ></native-linked-work-bar>`
      : nothing}
    ${session && !ctx.worker && ctx.observableWork
      ? html`<native-work-bar
          data-testid="native-work-bar"
          .work=${ctx.observableWork}
          .source=${ctx.workInspector ?? { session }}
          .analytics=${ctx.sessionAnalytics}
          .activeToolName=${ctx.livenessSummary?.activeToolName}
        ></native-work-bar>`
      : nothing}
    <native-read-status .context=${status}></native-read-status>
    ${renderHostUpdatePendingNotice(ctx.hostUpdatePending)}
  `;
}
