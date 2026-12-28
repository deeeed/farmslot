import { html, nothing } from 'lit';

import type {
  NativeSessionAnalytics,
  NativeSessionInfo,
  NativeTurnUsage,
} from '@farmslot/protocol';
import {
  buildNativeHistoryWindowSummary,
  NATIVE_FOLLOW_LATEST,
  type NativeContextFillMetrics,
  nativeConversationOmissionNotice,
  nativeFollowLabel,
  nativeFollowScrolled,
  type NativeHistoryWindowSummary,
  nativeImplementableKey,
  nativePlanOpen,
  nativeSendLabel,
  nativeSteerAvailable,
  type NativeTimelineRow,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import '../../config/dispatch-preferences-section.js';
import '../native-subagents-ui.js';

import { gateway } from '../../../gateway-client.js';
import { renderChatSkeleton } from '../../shared/loading-skeletons.js';
import { renderConversationArtifactsDrawer } from '../native-artifacts-drawer.js';
import {
  resolveCommandCenterComposerState,
  resolveNativeQueuedFollowUps,
} from '../native-composer-actions.js';
import { renderContextFillPopover } from '../native-context-meter-ui.js';
import { buildNativeDisplayRowsForMode, renderQuietTurnPill } from '../native-display-mode.js';
import {
  renderHostUpdatePendingNotice,
  renderNativeSessionHeader,
} from '../native-session-header.js';
import { renderHostSessionHealthBanner } from '../native-session-health-banner.js';
import { renderOpeningPromptCard } from '../native-session-origin-ui.js';
import {
  renderSessionRolloverButton,
  renderSessionRolloverPanel,
} from '../native-session-rollover.js';
import {
  isThinkingRowStreaming,
  isToolRowLive,
  resolveTurnUsageByEntryKey,
} from '../native-session-streaming.js';

import { renderSessionIdentityBar } from './native-session-details.js';
import {
  buildHeaderContext,
  HISTORY_NOTICE_STYLE,
  renderActiveSubagentsStripIfPresent,
  renderRunStripIfLinked,
  renderSessionLayout,
  renderSubagentsPopoverIfPresent,
  resolveCachedSessionAnalytics,
} from './native-session-view-chrome-renderers.js';
import { resolveDraftSlashState, toggleQuietTurn } from './native-session-view-composer-effects.js';
import { renderPastePreview } from './native-session-view-composer-extras.js';
import { renderSessionComposer } from './native-session-view-composer-renderers.js';
import { renderPendingLocalCommand } from './native-session-view-entry-renderers.js';
import { renderNewSessionView } from './native-session-view-launch-renderers.js';
import {
  computeCanResume,
  computeCanResumeSend,
  computeCanStop,
  getCachedArtifacts,
} from './native-session-view-model.js';
import {
  jumpToSequence,
  renderSessionOutline,
  renderTimelineRows,
} from './native-session-view-outline.js';
import {
  loadEarlierNearTop,
  loadOmittedOutput,
  renderHistoryEdge,
} from './native-session-view-paging.js';
import { renderQuotaBanner } from './native-session-view-quota.js';
import { scrollTimelineToEnd, scrollToArtifact } from './native-session-view-run-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import {
  renderSubagentSwitcher,
  renderSubagentTimeline,
} from './native-session-view-subagent-effects.js';
import { type SupersededCards, timelineDistance } from './native-session-view-types.js';
import { sessionFiles } from './native-workspace-files.js';

type DisplayRowItem = ReturnType<typeof buildNativeDisplayRowsForMode>[number];

function renderTimelineRow(
  host: NativeSessionViewState,
  item: DisplayRowItem,
  rows: readonly NativeTimelineRow[],
  session: NativeSessionInfo,
  turnUsageByEntryKey: ReadonlyMap<number, NativeTurnUsage>,
  supersededCardKeys: SupersededCards,
) {
  if (item.kind === 'quiet-turn') {
    return renderQuietTurnPill({
      item,
      expanded: host.expandedQuietTurns.has(item.turnKey),
      onToggle: (turnKey) => toggleQuietTurn(host, turnKey),
      renderHiddenEntry: ({ row, rowIndex }) =>
        host.renderEntry(row.entry, session, false, nativePlanOpen(row, host.watchedTools), {
          thinkingStreaming: isThinkingRowStreaming(rows, rowIndex),
          toolLive: isToolRowLive(rows, rowIndex, session.state),
          turnUsage: turnUsageByEntryKey.get(row.key),
          supersededCards: supersededCardKeys.get(row.key),
        }),
    });
  }
  if (item.kind === 'work') {
    return html`<article class="work">
      <button
        class="work-toggle"
        data-testid="native-work-fold"
        aria-expanded=${host.foldIsOpen(item.key) ? 'true' : 'false'}
        @click=${(event: Event) => {
          const open = host.foldIsOpen(item.key);
          const toggle = () => {
            host.foldOpen = new Map(host.foldOpen).set(item.key, !open);
          };
          void host.toggleInPlace(event.currentTarget, open, toggle);
        }}
      >
        ${item.label}
      </button>
    </article>`;
  }
  if (item.kind === 'activity-group') {
    return html`<article
      class="activity-group-row"
      data-sequence=${item.key}
      ?hidden=${item.fold !== undefined && !host.foldIsOpen(item.fold)}
    >
      <details
        class="activity-group"
        data-testid="native-activity-group"
        .open=${host.expandedActivityGroups.has(item.key)}
        @toggle=${(event: Event) => {
          const details = event.currentTarget as HTMLDetailsElement;
          if (details.open === host.expandedActivityGroups.has(item.key)) return;
          const next = new Set(host.expandedActivityGroups);
          if (details.open) next.add(item.key);
          else next.delete(item.key);
          host.expandedActivityGroups = next;
        }}
      >
        <summary>${item.summary}</summary>
        <div class="activity-group-items">
          ${host.expandedActivityGroups.has(item.key)
            ? item.entries.map(({ row }) =>
                host.renderEntry(row.entry, session, false, nativePlanOpen(row, host.watchedTools)),
              )
            : nothing}
        </div>
      </details>
    </article>`;
  }
  return host.renderEntry(
    item.row.entry,
    session,
    item.row.fold !== undefined && !host.foldIsOpen(item.row.fold),
    nativePlanOpen(item.row, host.watchedTools),
    {
      thinkingStreaming: isThinkingRowStreaming(rows, item.rowIndex),
      toolLive: isToolRowLive(rows, item.rowIndex, session.state),
      turnUsage: turnUsageByEntryKey.get(item.row.key),
      supersededCards: supersededCardKeys.get(item.row.key),
    },
  );
}

function renderJumpLatestButton(host: NativeSessionViewState) {
  const label = nativeFollowLabel(host.follow);
  return label
    ? html`<button
        class="jump-latest"
        data-testid="native-jump-latest"
        @click=${() => {
          host.follow = NATIVE_FOLLOW_LATEST;
          scrollTimelineToEnd(host);
        }}
      >
        ${label}
      </button>`
    : nothing;
}

function renderTimelineOpeningPrompt(
  host: NativeSessionViewState,
  historyWindow: NativeHistoryWindowSummary | null,
) {
  const showStart = () => jumpToSequence(host, 0);
  return html`${renderOpeningPromptCard({
    openingPrompt: host.historyObservation.data?.openingPrompt,
    events: host.transcript.events,
    historyBefore: host.historyObservation.data?.historyBefore,
    expanded: host.openingPromptOpen,
    onToggle: () => {
      host.openingPromptOpen = !host.openingPromptOpen;
    },
    onReadEarlier: showStart,
  })}${renderHistoryEdge(host, historyWindow, showStart)}`;
}

function renderActiveSessionBody(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  rows: readonly NativeTimelineRow[],
  contextFill: NativeContextFillMetrics | null,
  sessionAnalytics: NativeSessionAnalytics | null,
  historyWindow: NativeHistoryWindowSummary | null,
) {
  const displayRows = buildNativeDisplayRowsForMode(rows, {
    mode: host.displayMode,
    expandedMessages: host.expandedMessages,
    sessionState: session.state,
    inspectVerb: 'Click',
  });
  const turnUsageByEntryKey = resolveTurnUsageByEntryKey(rows);
  const supersededCardKeys = host.resolveSupersededCards(host.timeline());
  const { slashMatches, localSlashReady } = resolveDraftSlashState(host, session);
  const uploadingAttachments = (host.draftAttachments ?? []).some(
    (item) => item.status === 'uploading',
  );
  const canStop = computeCanStop(host, session);
  const composerState = resolveCommandCenterComposerState({
    session,
    draft: host.draft,
    shortcut: host.composerShortcut,
    delivery: host.composerDelivery,
    hasAttachments: (host.draftAttachments?.length ?? 0) > 0,
    uploadingAttachments,
    canSend: host.canSend,
    canResumeSend: computeCanResumeSend(host, session),
    canStop,
    steerAvailable: nativeSteerAvailable(session, host.requests),
    runningWork: Boolean(host.work()?.tool) || (sessionAnalytics?.activeSubagentCount ?? 0) > 0,
    localSlashReady,
    sendLabel: nativeSendLabel(session.state),
  });
  const queuedFollowUps = resolveNativeQueuedFollowUps({
    session,
    localCommand: [...host.queuedCommands, ...(host.localCommand ? [host.localCommand] : [])],
    receipts: host.receipts,
    events: host.transcript.events,
  });
  const lastReceipt = host.localCommand
    ? host.receipts.find((receipt) => receipt.commandId === host.localCommand?.commandId)
    : host.receipts.at(-1);
  return html`
    ${renderSessionIdentityBar(host, session, sessionAnalytics)}
    ${renderSessionLayout(
      host,
      session,
      html`<section class="conversation">
        ${renderSubagentSwitcher(host, session, sessionAnalytics)}
        <div class="timeline-frame" ?hidden=${Boolean(host.subagentView)}>
          <div
            class="timeline"
            data-parent-timeline
            aria-label="Agent conversation"
            @scroll=${(event: Event) => {
              host.follow = nativeFollowScrolled(
                host.follow,
                timelineDistance(event.currentTarget as Element),
              );
              loadEarlierNearTop(host, historyWindow);
            }}
            @cm-mermaid-layout=${(event: Event) => {
              const timeline = event.currentTarget as Element | null;
              if (host.follow.following && timeline) timeline.scrollTop = timeline.scrollHeight;
            }}
          >
            ${renderTimelineOpeningPrompt(host, historyWindow)}
            ${renderTimelineRows(
              host,
              displayRows,
              (item) =>
                renderTimelineRow(
                  host,
                  item,
                  rows,
                  session,
                  turnUsageByEntryKey,
                  supersededCardKeys,
                ),
              historyWindow,
            )}
            ${renderPendingLocalCommand(host, session, lastReceipt)}
            ${!host.transcript.events.length
              ? host.caughtUp
                ? html`<p class="empty">Send a task to begin.</p>`
                : renderChatSkeleton(
                    host.connected ? 'Loading conversation' : 'Reconnecting to the gateway',
                  )
              : nothing}
            <div class="jump-anchor">${renderJumpLatestButton(host)}</div>
          </div>
          ${renderSessionOutline(host, historyWindow)}
        </div>
        ${renderSubagentTimeline(host, session, sessionAnalytics)}
        ${renderActiveSubagentsStripIfPresent(host, session, sessionAnalytics)}
        ${renderSessionComposer(host, {
          session,
          composerState,
          queuedFollowUps,
          canStop,
          slashMatches,
          contextFill,
          lastReceipt,
          canResume: computeCanResume(host, session),
        })}
      </section>`,
    )}
    ${sessionFiles(host).renderQuickOpen()}
  `;
}

function resolveSessionContextFill(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
  sessionScope: string,
): NativeContextFillMetrics | null {
  if (!session) return null;
  const retained =
    host.retainedContextFill?.scope === sessionScope ? host.retainedContextFill.metrics : null;
  const contextFill = resolveNativeSessionContextFill(session, host.transcript.events, retained);
  if (contextFill) host.retainedContextFill = { scope: sessionScope, metrics: contextFill };
  return contextFill;
}

function renderHistoryNotice(host: NativeSessionViewState) {
  if (!host.compact || host.worker) return nothing;
  const notice = nativeConversationOmissionNotice(host.historyObservation);
  return notice
    ? html`<div class="native-history-notice" role="status">
        ${notice}
        <button
          data-testid="native-load-omitted"
          ?disabled=${host.historyObservation.loadingOmitted}
          @click=${() => loadOmittedOutput(host)}
        >
          ${host.historyObservation.loadingOmitted ? 'Loading…' : 'Load full output'}
        </button>
      </div>`
    : nothing;
}

function renderHeaderOrCompactStatus(
  host: NativeSessionViewState,
  headerContext: ReturnType<typeof buildHeaderContext>,
  session: NativeSessionInfo | undefined,
  readError: string,
) {
  if (!host.compact || host.worker) return renderNativeSessionHeader(headerContext);
  const showCompactStatus =
    !host.connected ||
    Boolean(readError) ||
    !host.caughtUp ||
    Boolean(host.readUnavailableSince) ||
    host.historyObservation.status === 'stale' ||
    headerContext.unsupported;
  if (!showCompactStatus && !headerContext.hostUpdatePending) return nothing;
  return html`${showCompactStatus
    ? html`<native-read-status
        .context=${{
          ...headerContext,
          selected: Boolean(host.selectedId),
          sessionState: session?.state,
        }}
      ></native-read-status>`
    : nothing}${renderHostUpdatePendingNotice(headerContext.hostUpdatePending)}`;
}

function renderStatusBanners(host: NativeSessionViewState) {
  const showWorkerReadOnly =
    host.worker && (host.taskHistory || (host.session && !host.workerControl));
  // The launcher keeps a row for its error so the form does not move; a conversation shows the
  // row only while there is an error to read.
  return html`${host.error || (!host.compact && host.creating)
    ? html`<div
        class="error launch-error"
        role=${host.error ? 'alert' : 'status'}
        aria-live="polite"
      >
        ${host.error || nothing}
      </div>`
    : nothing}${showWorkerReadOnly
    ? html`<p class="meta" data-testid="native-worker-read-only">
        ${host.taskHistory
          ? 'This task history is read-only. Slot files reflect the current workspace.'
          : 'Input unavailable for this task. Use its task controls for recovery, or select the current worker.'}
      </p>`
    : nothing}`;
}

function renderMainContent(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
  rows: readonly NativeTimelineRow[],
  contextFill: NativeContextFillMetrics | null,
  sessionAnalytics: NativeSessionAnalytics | null,
  historyWindow: NativeHistoryWindowSummary | null,
) {
  if (host.creating) return renderNewSessionView(host);
  if (session)
    return renderActiveSessionBody(
      host,
      session,
      rows,
      contextFill,
      sessionAnalytics,
      historyWindow,
    );
  if (host.selectedId) return renderChatSkeleton('Loading saved session');
  if (gateway.connectionState === 'connecting')
    return renderChatSkeleton('Connecting to the gateway');
  return html`<p class="empty">Connect to the gateway to choose a runner.</p>`;
}

export function renderNativeSessionView(host: NativeSessionViewState) {
  const session = host.session;
  const implementable = Boolean(
    session && !host.worker && !host.compact && host.historyCurrent && host.inputAllowed,
  );
  // Rows once per render: they feed both Implement and the timeline.
  const rows = implementable || (session && !host.creating) ? host.timelineRows() : [];
  const sessionScope = session ? `${session.executionNodeId}:${session.id}` : '';
  const artifacts = session ? getCachedArtifacts(host, host.timeline(), sessionScope) : [];
  const contextFill = resolveSessionContextFill(host, session, sessionScope);
  const sessionAnalytics = resolveCachedSessionAnalytics(host, session);
  const historyWindow = buildNativeHistoryWindowSummary(host.historyObservation) ?? null;
  host.implementKey =
    session && implementable
      ? nativeImplementableKey(session, rows, host.requests, Boolean(host.localCommand))
      : undefined;
  const readError = host.pollError || host.inventoryError || host.catalogError;
  const headerContext = buildHeaderContext(
    host,
    session,
    artifacts,
    contextFill,
    readError,
    sessionAnalytics,
    historyWindow,
  );
  return html`
    ${HISTORY_NOTICE_STYLE} ${renderHistoryNotice(host)}
    ${renderHeaderOrCompactStatus(host, headerContext, session, readError)}
    ${headerContext.sessionSwitcher && !host.compact
      ? html`<details>
          <summary>Chat composer settings</summary>
          <dispatch-preferences-section composer-only></dispatch-preferences-section>
        </details>`
      : nothing}
    ${renderConversationArtifactsDrawer({
      open: host.artifactsDrawerOpen,
      items: artifacts,
      onClose: () => {
        host.artifactsDrawerOpen = false;
      },
      onSelect: (item) => scrollToArtifact(host, item),
      onDismiss: (item) => host.recordCardReceipt(item.cardKey, { phase: 'dismissed' }),
    })}
    ${renderContextFillPopover({
      open: host.contextPopoverOpen,
      metrics: contextFill,
      analytics: sessionAnalytics,
      historyWindow,
      canCompact: Boolean(session && host.canSend),
      compactPending: host.busy,
      canNewSessionHere: Boolean(session && !host.worker && !host.fixedTarget && !host.compact),
      onClose: () => {
        host.contextPopoverOpen = false;
      },
      onCompact: () => {
        void host.dispatchCompact();
      },
      onNewSessionHere: () => {
        if (session) host.startNewSessionHere(session);
      },
      rollover: session ? renderSessionRolloverButton(host, session) : nothing,
    })}
    ${renderSubagentsPopoverIfPresent(host, session, sessionAnalytics)}
    ${renderRunStripIfLinked(host)} ${renderStatusBanners(host)}
    ${renderHostSessionHealthBanner(host, session, contextFill, (evaluation) =>
      session ? renderSessionRolloverButton(host, session, evaluation) : nothing,
    )}
    ${renderQuotaBanner(host, session)} ${renderSessionRolloverPanel(host, session)}
    ${renderMainContent(host, session, rows, contextFill, sessionAnalytics, historyWindow)}
    ${renderPastePreview(host)}
  `;
}
