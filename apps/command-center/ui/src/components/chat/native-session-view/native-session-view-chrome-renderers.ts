import { html, nothing } from 'lit';

import {
  copilotDisplayName,
  Methods,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
  summarizeNativeSessionLiveness,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  nativeConversationOmissionNotice,
  type NativeHistoryWindowSummary,
  nativeObservationQuery,
  nativeTimeline,
} from '@farmslot/protocol/client-cache';
import type { ConversationArtifactCounts } from '@farmslot/protocol/native-session-models/artifacts';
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
import { renderNativeRunProgressStrip } from '../native-run-progress-model.js';
import { renderSessionCostDetail } from '../native-session-cost-ui.js';
import {
  isCopilotNativeSession,
  isNativeSessionHostUpdatePending,
} from '../native-session-header.js';
import { sessionNodeDrift } from '../native-session-node-drift.js';
import { renderSessionInstructionsDisclosure } from '../native-session-origin-ui.js';
import { headerSessionSwitcher } from '../native-session-switcher.js';
import { nativeWorkerViewPin } from '../native-worker-target.js';
import { workspaceRefreshToken } from '../native-workspace/workspace-cache.js';

import { renderChatWorkspaceDivider, workspaceExpandListener } from './native-session-split.js';
import {
  cancelSessionRename,
  copySessionCwd,
  saveSessionRename,
  startSessionRename,
} from './native-session-view-action-effects.js';
import { cycleDisplayMode } from './native-session-view-composer-effects.js';
import { readSavedPage } from './native-session-view-history-effects.js';
import { toggleFullscreen } from './native-session-view-launch-effects.js';
import { resolvedCopilotTarget } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import { selectSubagentView } from './native-session-view-subagent-effects.js';

export const SAVED_PAGE_STYLE = html`<style>
  .saved-native-page {
    position: fixed;
    inset: 24px;
    z-index: 1000;
    overflow: auto;
    max-height: calc(100vh - 48px);
    max-width: calc(100vw - 48px);
    background: var(--fs-bg-surface, #181818);
    color: inherit;
  }
  .saved-native-page pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .native-history-notice {
    min-height: 26px;
    max-height: 26px;
    overflow: hidden;
    font-size: 12px;
  }
</style>`;

export function renderSavedPageDialog(host: NativeSessionViewState) {
  const history = host.historyObservation.history;
  if (!history) return nothing;
  return html`<dialog open class="saved-native-page" aria-label="Saved journal page">
    <button
      @click=${() =>
        host.historyTarget && getResourceCache()?.conversations?.dismissHistory(host.historyTarget)}
    >
      Close saved output
    </button>
    <p>${history.loading ? 'Reading saved page…' : history.error || 'Saved output, read-only'}</p>
    ${history.page
      ? nativeTimeline(history.page.events).map(
          (entry) =>
            html`<article>
              <small>${entry.kind}</small>
              <pre>${entry.text}</pre>
            </article>`,
        )
      : nothing}
    ${history.page?.hasMore
      ? html`<button @click=${() => readSavedPage(host, history.page!.cursor)}>
          Next saved page
        </button>`
      : nothing}
  </dialog>`;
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
      <div class="compact-details-controls">
        ${renderSessionInstructionsDisclosure({
          instructions: session.instructions,
          expanded: host.instructionsOpen,
          onToggle: () => {
            host.instructionsOpen = !host.instructionsOpen;
          },
        })}
      </div>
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
    ${host.renderApprovalMode(session)}
    ${renderSessionInstructionsDisclosure({
      instructions: session.instructions,
      expanded: host.instructionsOpen,
      onToggle: () => {
        host.instructionsOpen = !host.instructionsOpen;
      },
    })}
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
  if (!host.workspace || !host.workspaceAllowed) return nothing;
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
            host.workspace = false;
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
  return html`${renderChatWorkspaceDivider(host)}<native-workspace
      expandable
      .expanded=${host.workspaceExpanded}
      @workspace-expand-toggle=${workspaceExpandListener(host)}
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

function resolveCachedLivenessSummary(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
) {
  if (!session || !host.connected || !host.caughtUp) return null;
  const events = host.transcript.events;
  const lastEventAt = host.historyObservation.data?.lastEventAt;
  const cached = host.livenessSummaryCache;
  if (cached && cached.events === events && cached.lastEventAt === lastEventAt) {
    return cached.summary;
  }
  const summary = summarizeNativeSessionLiveness({ events, lastEventAt });
  host.livenessSummaryCache = { events, lastEventAt, summary };
  return summary;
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
    cwdCopied: host.cwdCopied,
    onCopyCwd: session?.cwd ? () => void copySessionCwd(host) : undefined,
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
  const omissionNotice = nativeConversationOmissionNotice(host.historyObservation.data, {
    inlineHistorySupported: true,
  });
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
      host.workspace = !host.workspace;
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
    hostUpdatePending,
    omissionNotice,
    onReadSavedOutput: omissionNotice ? () => readSavedPage(host) : undefined,
    detailsPopover:
      host.compact && host.worker && session
        ? renderCompactSessionDetails(host, session, sessionAnalytics)
        : undefined,
    ...buildHeaderNodeContext(host, session),
  };
}
