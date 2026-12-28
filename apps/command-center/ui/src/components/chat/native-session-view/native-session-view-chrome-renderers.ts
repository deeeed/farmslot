import { html, nothing, type TemplateResult } from 'lit';

import {
  canSetNativeSessionModel,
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
import {
  type ConversationArtifactItem,
  countConversationArtifactDecisions,
} from '@farmslot/protocol/native-session-models/artifacts';
import { deriveNativeSessionAnalytics } from '@farmslot/protocol/native-session-models/session-analytics-derive';

import {
  getResourceCache,
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
} from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { resolveNativeEditorHost } from '../../../utils/editor-links.js';
import { readChatToolbarControls } from '../../../utils/ui-density.js';
import { isSupersededRead } from '../../shared/resource-query-controller.js';
import type { WorkbenchTab } from '../../workbench/workbench-model.js';
import { commentDraftItem } from '../native-pasted-text.js';
import { renderNativeRunProgressStrip } from '../native-run-progress-model.js';
import {
  isCopilotNativeSession,
  isNativeSessionHostUpdatePending,
} from '../native-session-header.js';
import type { NativeModelSwitchContext } from '../native-session-model-switch.js';
import { sessionNodeDrift } from '../native-session-node-drift.js';
import { openSessionContinuation, sessionRolloverAction } from '../native-session-rollover.js';
import { headerSessionSwitcher } from '../native-session-switcher.js';
import { nativeWorkerViewPin } from '../native-worker-target.js';
import { workspaceRefreshToken } from '../native-workspace/workspace-cache.js';

import { renderSessionDetails } from './native-session-details.js';
import {
  cancelSessionRename,
  copySessionCwd,
  saveSessionRename,
  showChangedSession,
  startSessionRename,
} from './native-session-view-action-effects.js';
import {
  resolveActivityPanel,
  resolveCachedLivenessSummary,
} from './native-session-view-activity-effects.js';
import { cycleDisplayMode } from './native-session-view-composer-effects.js';
import { addComposerItems } from './native-session-view-composer-field.js';
import { toggleFullscreen } from './native-session-view-launch-effects.js';
import { resolvedCopilotTarget } from './native-session-view-model.js';
import { loadOmittedOutput } from './native-session-view-paging.js';
import { scrollToArtifact } from './native-session-view-run-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import { selectSubagentView } from './native-session-view-subagent-effects.js';
import { sessionFilesTarget } from './native-workspace-files.js';
import { endWorkspaceDropVisit, setWorkspaceOpen } from './native-workspace-open.js';

export const HISTORY_NOTICE_STYLE = html`<style>
  .native-history-notice {
    min-height: 26px;
    max-height: 26px;
    overflow: hidden;
    font-size: 12px;
  }
</style>`;

/** Workspace in place of a compact view's conversation. */
function renderCompactWorkspace(host: NativeSessionViewState, session: NativeSessionInfo) {
  if (!host.workspace) return nothing;
  return html`<div class="compact-workspace-pane">
    <div class="compact-workspace-bar">
      <span>Files / Changes</span>
      <button
        type="button"
        data-testid="native-compact-workspace-close"
        @click=${() => setWorkspaceOpen(host, false)}
      >
        Close workspace
      </button>
    </div>
    ${renderWorkspace(host, session)}
  </div>`;
}

/** What one workbench tab of a session shows. */
export function renderSessionTab(host: NativeSessionViewState, tab: WorkbenchTab) {
  const { session } = host;
  if (!session) return nothing;
  if (tab.kind === 'file') {
    void import('../../workspace-files/workspace-file-pane.js');
    return html`<workspace-file-pane
      .target=${sessionFilesTarget(host)}
      .file=${{ path: tab.ref, line: host.fileLines.get(tab.ref) ?? 0, column: 0 }}
    ></workspace-file-pane>`;
  }
  if (tab.kind === 'drop') {
    void import('../native-workspace/workspace-drop-preview.js');
    return html`<workspace-drop-preview
      .dropKey=${tab.ref}
      .sessionTarget=${{ sessionId: session.id, executionNodeId: session.executionNodeId }}
      @drop-preview-close=${() => host.workbench.close(tab)}
    ></workspace-drop-preview>`;
  }
  return renderWorkspace(host, session);
}

function renderWorkspace(host: NativeSessionViewState, session: NativeSessionInfo) {
  return html`<native-workspace
    ?disableUrlSync=${host.compact}
    ?expandable=${!host.compact}
    ?allowComments=${host.inputAllowed}
    @diff-line-comment=${(event: HTMLElementEventMap['diff-line-comment']) =>
      addComposerItems(host, [commentDraftItem(event.detail)], false)}
    .expanded=${host.workspaceExpanded}
    @workspace-expand-toggle=${(event: CustomEvent<{ expanded: boolean }>) => {
      event.stopPropagation();
      host.workspaceExpanded = event.detail.expanded;
    }}
    @workspace-close=${() => endWorkspaceDropVisit(host)}
    .sessionId=${session.id}
    .executionNodeId=${session.executionNodeId}
    .sessionCwd=${session.cwd}
    .sessionHost=${resolveNativeEditorHost(session.executionNodeId, getState().fleet?.slots)}
    .refreshToken=${workspaceRefreshToken(host.transcript.events)}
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

/** The model picker of a standalone chat; a worker's and the Co-Pilot's model is set elsewhere. */
function headerModelSwitch(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
): NativeModelSwitchContext | undefined {
  const { catalog } = host;
  if (
    !session ||
    host.worker ||
    host.fixedTarget ||
    isCopilotNativeSession(session, resolvedCopilotTarget(host)) ||
    !canSetNativeSessionModel(session) ||
    !catalog?.sessionTargets ||
    !catalog.runners.some((entry) => entry.runner === session.runner)
  )
    return undefined;
  return {
    api: host.api,
    catalog,
    onSwitched: (next) => showChangedSession(host, next),
    onContinueElsewhere: openSessionContinuation(host, session),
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

/** Decision counts for the header, and the same cards for the Live Plan to list and jump to. */
function headerCards(host: NativeSessionViewState, artifacts: readonly ConversationArtifactItem[]) {
  const counts = countConversationArtifactDecisions(artifacts);
  return {
    artifactCount: counts.total,
    openDecisionCount: counts.openDecisionCount,
    chatCards: artifacts,
    onOpenCard: ({ detail }: CustomEvent<string>) => {
      const item = artifacts.find(({ cardKey }) => cardKey === detail);
      if (item) scrollToArtifact(host, item);
    },
  };
}

/** Reads again what the header reports as failed. */
function refreshHeaderReads(host: NativeSessionViewState): void {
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
}

export function buildHeaderContext(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
  artifacts: readonly ConversationArtifactItem[],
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
    modelSwitch: headerModelSwitch(host, session),
    connected: host.connected,
    caughtUp: host.caughtUp,
    refreshingHistory:
      isSupersededRead(host.historyObservation.error) ||
      Boolean(host.currentApprovalAcknowledgement),
    work: host.work(),
    busy: host.busy,
    workspace: host.workspace,
    workspaceAllowed: host.workspaceAllowed,
    externalWorkspace: host.externalWorkspace,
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
    refresh: () => refreshHeaderReads(host),
    toggleWorkspace: () => {
      setWorkspaceOpen(host, !host.workspace);
      host.workspaceExpanded = false;
    },
    displayMode: host.displayMode,
    onCycleDisplayMode: () => cycleDisplayMode(host),
    ...headerCards(host, artifacts),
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
        ? renderSessionDetails(host, session, sessionAnalytics)
        : undefined,
    ...buildHeaderNodeContext(host, session),
  };
}

/** A compact view shows Workspace in place of the conversation, any other one beside it. */
export function renderSessionLayout(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  conversation: TemplateResult,
) {
  if (!host.compact) return host.workbench.render(conversation);
  return html`<div class="layout ${host.workspace ? 'workspace-visible' : ''}">
    ${conversation}${renderCompactWorkspace(host, session)}
  </div>`;
}
