import { html, nothing } from 'lit';

import {
  copilotDisplayName,
  Methods,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  nativeConversationOmissionNotice,
  type NativeHistoryWindowSummary,
  nativeObservationQuery,
} from '@farmslot/protocol/client-cache';
import type { ConversationArtifactCounts } from '@farmslot/protocol/native-session-models/artifacts';
import { deriveNativeSessionAnalytics } from '@farmslot/protocol/native-session-models/session-analytics-derive';

import '../native-instruction-preview.js';

import {
  getResourceCache,
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
} from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { resolveNativeEditorHost } from '../../../utils/editor-links.js';
import { readChatToolbarControls } from '../../../utils/ui-density.js';
import { isSupersededRead } from '../../shared/resource-query-controller.js';
import { renderNativeRunProgressStrip } from '../native-run-progress-model.js';
import { renderSessionCostDetail } from '../native-session-cost-ui.js';
import {
  isCopilotNativeSession,
  isNativeSessionHostUpdatePending,
} from '../native-session-header.js';
import { sessionNodeDrift } from '../native-session-node-drift.js';
import { renderSessionInstructionsDisclosure } from '../native-session-origin-ui.js';
import { sessionRolloverAction } from '../native-session-rollover.js';
import { headerSessionSwitcher } from '../native-session-switcher.js';
import { nativeWorkerViewPin } from '../native-worker-target.js';
import { workspaceRefreshToken } from '../native-workspace/workspace-cache.js';

import { renderSessionPeek } from './native-session-peek-renderers.js';
import { renderChatWorkspaceDivider, workspaceExpandListener } from './native-session-split.js';
import {
  cancelSessionRename,
  copySessionCwd,
  saveSessionRename,
  startSessionRename,
} from './native-session-view-action-effects.js';
import {
  resolveActivityPanel,
  resolveCachedLivenessSummary,
} from './native-session-view-activity-effects.js';
import { cycleDisplayMode } from './native-session-view-composer-effects.js';
import { toggleFullscreen } from './native-session-view-launch-effects.js';
import { resolvedCopilotTarget } from './native-session-view-model.js';
import { loadOmittedOutput } from './native-session-view-paging.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import { selectSubagentView } from './native-session-view-subagent-effects.js';
import { endWorkspaceDropVisit, setWorkspaceOpen } from './native-workspace-open.js';

export const HISTORY_NOTICE_STYLE = html`<style>
  .native-history-notice {
    min-height: 26px;
    max-height: 26px;
    overflow: hidden;
    font-size: 12px;
  }
</style>`;

/** The instructions pill, and the file its chips opened, for the header and the compact menu. */
function renderSessionInstructions(host: NativeSessionViewState, session: NativeSessionInfo) {
  const { instructions } = session;
  return html`${renderSessionInstructionsDisclosure({
    instructions,
    expanded: host.instructionsOpen,
    canOpen: host.workspaceAllowed,
    onToggle: () => {
      host.instructionsOpen = !host.instructionsOpen;
    },
    onOpen: (source) => {
      host.instructionFile = source;
    },
  })}
  ${host.instructionFile && host.workspaceAllowed
    ? html`<native-instruction-preview
        .file=${host.instructionFile}
        .path=${instructions?.sourceTargets?.[host.instructionFile] ?? host.instructionFile}
        .cwd=${session.cwd}
        .sessionId=${session.id}
        .executionNodeId=${session.executionNodeId}
        .worker=${host.worker ? nativeWorkerViewPin(host.worker) : undefined}
        @preview-close=${() => {
          host.instructionFile = '';
        }}
      ></native-instruction-preview>`
    : nothing}`;
}

export function renderCompactSessionDetails(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  sessionAnalytics?: NativeSessionAnalytics | null,
) {
  return html`<details
    class="compact-details-menu"
    data-testid="native-session-details"
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        (event.currentTarget as HTMLDetailsElement).open = false;
        event.stopPropagation();
      }
    }}
  >
    <summary
      class="compact-details-trigger"
      data-testid="native-session-details-toggle"
      aria-label="Session details"
      title="Session details (runner, model, working directory, instructions)"
    >
      Details
    </summary>
    <div class="compact-details-popover" data-testid="native-session-details-popover">
      <div class="compact-details-heading">
        <strong
          >${session.name ? `${session.name} · ` : ''}${session.runner} ·
          ${session.model ?? 'Runner default'} · ${session.mode}</strong
        >
        <span class="meta"
          >${session.cwd}${session.profileId ? ` · Profile ${session.profileId}` : ''}</span
        >
      </div>
      <div class="compact-details-controls">${renderSessionInstructions(host, session)}</div>
      <div class="meta compact-details-ids">
        ${renderSessionCostDetail({ session, analytics: sessionAnalytics })}<br />Session
        ${session.id}<br />Conversation ${session.nativeSessionId}<br />Version
        ${session.version}<br />${session.executionNodeId} · ${session.accountContextId}
      </div>
    </div>
  </details>`;
}

export function renderSessionIdentityBar(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  sessionAnalytics?: NativeSessionAnalytics | null,
) {
  if (host.compact) return nothing;
  return html`<div class="identity">
    <strong
      >${session.name ? `${session.name} · ` : ''}${session.runner} ·
      ${session.model ?? 'Runner default'} · ${session.mode}</strong
    ><span class="meta"
      >${session.cwd}${session.profileId ? ` · Profile ${session.profileId}` : ''}</span
    >
    ${host.renderApprovalMode(session)} ${renderSessionInstructions(host, session)}
    <details>
      <summary>Session details</summary>
      <div class="meta">
        ${renderSessionCostDetail({ session, analytics: sessionAnalytics })}<br />Session
        ${session.id}<br />Conversation ${session.nativeSessionId}<br />Version
        ${session.version}<br />${session.executionNodeId} · ${session.accountContextId}
      </div>
    </details>
  </div>`;
}

export function renderWorkspacePane(host: NativeSessionViewState, session: NativeSessionInfo) {
  const workspace = host.workspace && host.workspaceAllowed;
  if (!workspace && !(host.peekSession && !host.compact)) return nothing;
  const sessionHost = resolveNativeEditorHost(session.executionNodeId, getState().fleet?.slots);
  const refreshToken = workspaceRefreshToken(host.transcript.events);
  if (host.compact) {
    return html`<div class="compact-workspace-pane">
      <div class="compact-workspace-bar">
        <span>Files / Changes</span>
        <button
          type="button"
          data-testid="native-compact-workspace-close"
          @click=${() => {
            setWorkspaceOpen(host, false);
          }}
        >
          Close workspace
        </button>
      </div>
      <native-workspace
        disableUrlSync
        .sessionId=${session.id}
        .executionNodeId=${session.executionNodeId}
        .sessionCwd=${session.cwd}
        .sessionHost=${sessionHost}
        .refreshToken=${refreshToken}
        .api=${host.api}
        .worker=${host.worker ? nativeWorkerViewPin(host.worker) : undefined}
      ></native-workspace>
    </div>`;
  }
  // A peeked session covers Workspace, which stays mounted to keep its open files and drops.
  return html`${renderChatWorkspaceDivider(host)}${workspace
    ? renderDesktopWorkspace(host, session, sessionHost, refreshToken)
    : nothing}${renderSessionPeek(host)}`;
}

function renderDesktopWorkspace(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  sessionHost: ReturnType<typeof resolveNativeEditorHost>,
  refreshToken: ReturnType<typeof workspaceRefreshToken>,
) {
  return html`<native-workspace
    ?hidden=${Boolean(host.peekSession)}
    expandable
    .expanded=${host.workspaceExpanded}
    @workspace-expand-toggle=${workspaceExpandListener(host)}
    @workspace-close=${() => endWorkspaceDropVisit(host)}
    .sessionId=${session.id}
    .executionNodeId=${session.executionNodeId}
    .sessionCwd=${session.cwd}
    .sessionHost=${sessionHost}
    .refreshToken=${refreshToken}
    .api=${host.api}
    .worker=${host.worker ? nativeWorkerViewPin(host.worker) : undefined}
  ></native-workspace>`;
}

export function renderActiveSubagentsStripIfPresent(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  sessionAnalytics: NativeSessionAnalytics | null,
) {
  if (
    !sessionAnalytics ||
    (!sessionAnalytics.subagents?.length && !sessionAnalytics.activeSubagentCount)
  ) {
    return nothing;
  }
  return html`<native-active-subagents-strip
    .subagents=${sessionAnalytics.subagents}
    .activeSubagentCount=${sessionAnalytics.activeSubagentCount}
    .sessionState=${session.state}
    .onInspect=${() => {
      host.subagentsPopoverOpen = true;
      host.contextPopoverOpen = false;
      host.artifactsDrawerOpen = false;
    }}
    .onSelect=${(id: string) => selectSubagentView(host, id)}
  ></native-active-subagents-strip>`;
}

export function renderSubagentsPopoverIfPresent(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
  sessionAnalytics: NativeSessionAnalytics | null,
) {
  if (!session || !sessionAnalytics?.subagents?.length) return nothing;
  return html`<native-subagents-popover
    .open=${host.subagentsPopoverOpen}
    .subagents=${sessionAnalytics.subagents}
    .sessionState=${session.state}
    .onClose=${() => {
      host.subagentsPopoverOpen = false;
    }}
    .onSelect=${(id: string) => selectSubagentView(host, id)}
  ></native-subagents-popover>`;
}

export function renderRunStripIfLinked(host: NativeSessionViewState) {
  if (host.compact || !host.linkedRun) return nothing;
  return renderNativeRunProgressStrip({
    run: host.linkedRun,
    model: host.runStripModel(),
    progress: host.linkedRunProgress,
    stale: host.linkedRunProgressStale,
    progressError: host.linkedRunProgressError || undefined,
    expanded: host.runStripExpanded,
    onToggle: () => {
      host.runStripExpanded = !host.runStripExpanded;
    },
    onRetryProgress: host.observedProgressQuery
      ? () => {
          const cache = getResourceCache();
          if (cache && host.observedProgressQuery) void cache.retry(host.observedProgressQuery);
        }
      : undefined,
  });
}

const sessionAnalyticsMemo = new WeakMap<
  NativeSessionViewState,
  {
    session: NativeSessionInfo;
    events: readonly unknown[];
    cumulative: unknown;
    value: NativeSessionAnalytics;
  }
>();

export function resolveCachedSessionAnalytics(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
): NativeSessionAnalytics | null {
  if (!session) return null;
  const events = host.transcript.events;
  const observation = host.historyObservation.data;
  const cumulative = observation?.session.id === session.id ? observation.analytics : undefined;
  const cached = sessionAnalyticsMemo.get(host);
  if (
    cached &&
    cached.session === session &&
    cached.events === events &&
    cached.cumulative === cumulative
  ) {
    return cached.value;
  }
  const value = deriveNativeSessionAnalytics({ session, events, cumulative });
  sessionAnalyticsMemo.set(host, { session, events, cumulative, value });
  return value;
}

function buildHeaderRenameContext(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
) {
  return {
    canRename: Boolean(
      session &&
      !host.worker &&
      !host.fixedTarget &&
      !session.workerManaged &&
      !isCopilotNativeSession(session, resolvedCopilotTarget(host)),
    ),
    renameOpen: host.renameOpen,
    renameDraft: host.renameDraft,
    renameSaving: host.renameSaving,
    renameError: host.renameError,
    onStartRename: () => startSessionRename(host),
    onRenameInput: (value: string) => {
      host.renameDraft = value;
      host.renameError = '';
    },
    onSaveRename: () => void saveSessionRename(host),
    onCancelRename: () => cancelSessionRename(host),
  };
}

function buildHeaderNodeContext(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
) {
  const nodes = host.catalog?.executionNodes;
  const node = nodes?.find((row) => row.executionNodeId === session?.executionNodeId);
  return {
    cwdHomeDirectory: node?.homeDirectory,
    nodeDrift: sessionNodeDrift(session, nodes),
    ...currentObservableWork(host, session),
    cwdCopied: host.cwdCopied,
    onCopyCwd: session?.cwd ? () => void copySessionCwd(host) : undefined,
  };
}

/** The unit moves in the live list; an opened history page keeps the one it was read with. */
function currentObservableWork(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
) {
  const listed = host.sessions.find(
    (row) => row.id === session?.id && row.executionNodeId === session.executionNodeId,
  );
  const row = listed ?? session;
  if (!row?.observableWork) return {};
  return {
    observableWork: row.observableWork,
    workInspector: { session: row, rollOver: sessionRolloverAction(host, row) },
  };
}

export function buildHeaderContext(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
  artifactCounts: ConversationArtifactCounts,
  contextFill: NativeContextFillMetrics | null,
  readError: string,
  sessionAnalytics?: NativeSessionAnalytics | null,
  historyWindow?: NativeHistoryWindowSummary | null,
) {
  const livenessSummary = resolveCachedLivenessSummary(host, session);
  const hostUpdatePending = isNativeSessionHostUpdatePending(session, host.catalog?.executionNodes);
  const omissionNotice =
    host.historyObservation.omittedError ??
    nativeConversationOmissionNotice(host.historyObservation);
  return {
    compact: host.compact,
    worker: host.worker,
    fixedTarget: host.fixedTarget,
    copilotTarget: resolvedCopilotTarget(host),
    copilotLabel: host.copilotLabel || copilotDisplayName(host.copilotSession),
    pinAllowed: host.hasFarmWorkspaceAccess,
    toolbar: readChatToolbarControls(host.toolbarReveal.revealed),
    sessionSwitcher: headerSessionSwitcher(host),
    workspaceScope: host.storageScope || getResourceWorkspaceKey() || '',
    selectedId: host.selectedId,
    selectedNodeId: host.selectedNodeId,
    session,
    connected: host.connected,
    caughtUp: host.caughtUp,
    refreshingHistory:
      isSupersededRead(host.historyObservation.error) ||
      Boolean(host.currentApprovalAcknowledgement),
    work: host.work(),
    busy: host.busy,
    workspace: host.workspace,
    workspaceAllowed: host.workspaceAllowed,
    taskHistory: host.taskHistory,
    fullscreen: host.fullscreen,
    toggleFullscreen: () => void toggleFullscreen(host),
    requestCount: host.requests.length,
    readError,
    readErrorCode: host.pollError
      ? host.historyObservation.error?.code
      : host.inventoryError
        ? host.inventoryErrorCode
        : host.catalogErrorCode,
    unavailableSince: host.readUnavailableSince,
    observedAt: host.historyObservation.observedAt,
    historyObservation: host.historyObservation,
    unsupported:
      host.historyObservation.status === 'unsupported' ||
      host.inventoryUnsupported ||
      host.catalogUnsupported,
    refresh: () => {
      const cache = getResourceCache();
      const owner = getResourceNativeOwnerId();
      if (!cache || !owner) return;
      if (host.historyTarget) {
        cache.conversations?.retry(host.historyTarget);
        return;
      }
      const queries = [
        nativeObservationQuery(Methods.NATIVE_SESSION_LIST, {}, owner),
        nativeObservationQuery(Methods.NATIVE_SESSION_CATALOG, {}, owner),
      ];
      void Promise.all(
        queries.filter((query) => cache.read(query).error).map((query) => cache.retry(query)),
      ).catch((cause) => {
        host.error = cause instanceof Error ? cause.message : String(cause);
      });
    },
    toggleWorkspace: () => {
      setWorkspaceOpen(host, !host.workspace);
      host.workspaceExpanded = false;
    },
    displayMode: host.displayMode,
    onCycleDisplayMode: () => cycleDisplayMode(host),
    artifactCount: artifactCounts.total,
    openDecisionCount: artifactCounts.openDecisionCount,
    artifactsOpen: host.artifactsDrawerOpen,
    onToggleArtifacts: () => {
      host.artifactsDrawerOpen = !host.artifactsDrawerOpen;
      if (host.artifactsDrawerOpen) {
        host.contextPopoverOpen = false;
        host.subagentsPopoverOpen = false;
      }
    },
    contextFill,
    sessionAnalytics,
    historyWindow,
    contextPopoverOpen: host.contextPopoverOpen,
    onToggleContextPopover: () => {
      host.contextPopoverOpen = !host.contextPopoverOpen;
      if (host.contextPopoverOpen) {
        host.artifactsDrawerOpen = false;
        host.subagentsPopoverOpen = false;
      }
    },
    subagentsPopoverOpen: host.subagentsPopoverOpen,
    onToggleSubagentsPopover: () => {
      host.subagentsPopoverOpen = !host.subagentsPopoverOpen;
      if (host.subagentsPopoverOpen) {
        host.artifactsDrawerOpen = false;
        host.contextPopoverOpen = false;
      }
    },
    ...buildHeaderRenameContext(host, session),
    livenessSummary,
    activity: resolveActivityPanel(host, session),
    hostUpdatePending,
    omissionNotice,
    loadingOmitted: host.historyObservation.loadingOmitted,
    onLoadOmitted: omissionNotice ? () => loadOmittedOutput(host) : undefined,
    detailsPopover:
      host.compact && host.worker && session
        ? renderCompactSessionDetails(host, session, sessionAnalytics)
        : undefined,
    ...buildHeaderNodeContext(host, session),
  };
}
