import {
  type ChatMessage,
  type InteractiveCardReceipt,
  nativeMultimodalCapabilities,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
  parseInteractiveCards,
  type QuickAskContext,
  resolveSupersededInteractiveCards,
} from '@farmslot/protocol';
import {
  nativeTimeline,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  nativeTimelineRows,
  nativeWatchTools,
  type NativeWork,
  nativeWork,
} from '@farmslot/protocol/client-cache';
import { queuedCardReplyReceipts } from '@farmslot/protocol/native-session-models/artifacts';
import { nativeLaunchChoices, nativeLaunchContextKey } from '@farmslot/review-dispatch';

import { getState } from '../../../state.js';
import { hashParams } from '../../../utils/url-state.js';
import {
  type ConversationArtifactItem,
  countConversationArtifactDecisions,
  extractConversationArtifacts,
  inferredCardReceipts,
} from '../native-artifacts-drawer.js';
import { resolveFoldOpenForMode } from '../native-display-mode.js';
import {
  buildNativeRunStripModel,
  type NativeRunStripModel,
} from '../native-run-progress-model.js';
import type { NativeSessionCopilotTarget } from '../native-session-header.js';
import { nativeWorkerViewKey } from '../native-worker-target.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import type {
  LocalCommand,
  ParsedCardCacheEntry,
  SupersededCards,
} from './native-session-view-types.js';

export function resolveLaunchChoices(host: NativeSessionViewState) {
  return host.catalog
    ? nativeLaunchChoices(host.catalog, getState().globalFilters, getState().fleet?.slots ?? [])
    : [];
}

export function resolveLaunchSelectionKey(host: NativeSessionViewState): string {
  const choices = resolveLaunchChoices(host);
  const key = host.customCwd
    ? `custom:${host.executionNodeId}`
    : nativeLaunchContextKey({ cwd: host.cwd, executionNodeId: host.executionNodeId });
  return choices.some((choice) => choice.key === key) ? key : '';
}

export function resolveDefaultLaunchChoice(host: NativeSessionViewState) {
  return resolveLaunchChoices(host).find(
    (choice) =>
      !choice.unavailableReason &&
      (!host.initialExecutionNodeId || choice.executionNodeId === host.initialExecutionNodeId),
  );
}

export function isLaunchReady(host: NativeSessionViewState): boolean {
  return (
    !!host.cwd.trim() &&
    resolveLaunchChoices(host).some(
      (choice) =>
        choice.executionNodeId === host.executionNodeId &&
        !choice.unavailableReason &&
        (host.customCwd
          ? choice.kind === 'custom'
          : choice.kind === 'workspace' && choice.cwd === host.cwd),
    )
  );
}

export function storageKeyForView(host: NativeSessionViewState, suffix: string): string {
  return `${host.fixedTarget ? 'farmslot-copilot' : 'farmslot-native'}:${host.storageScope}:${suffix}`;
}

/** Session-scoped storage key (drafts, delivery locks, response locks), invariant across Co-Pilot/native view modes. */
export function sessionStorageKeyForView(host: NativeSessionViewState, suffix: string): string {
  if (host.worker)
    return `farmslot-native:${host.storageScope}:worker:${nativeWorkerViewKey(host.worker)}:${suffix}`;
  const scopedSuffix =
    host.selectedNodeId === 'local'
      ? suffix
      : `node:${encodeURIComponent(host.selectedNodeId)}:${suffix}`;
  return `farmslot-native:${host.storageScope}:${scopedSuffix}`;
}

export function legacyCopilotSessionKeyForView(
  host: NativeSessionViewState,
  suffix: string,
): string {
  const scopedSuffix =
    host.selectedNodeId === 'local'
      ? suffix
      : `node:${encodeURIComponent(host.selectedNodeId)}:${suffix}`;
  return `farmslot-copilot:${host.storageScope}:${scopedSuffix}`;
}

export function computeTimeline(host: NativeSessionViewState): NativeTimelineEntry[] {
  if (host.timelineEvents !== host.transcript.events) {
    host.timelineEvents = host.transcript.events;
    // Unchanged entries stay the same objects, so their rows and messages are not rendered again.
    host.timelineEntries = nativeTimeline(host.transcript.events, host.timelineEntries, {
      includeThinking: true,
    });
  }
  return host.timelineEntries;
}

export function computeTimelineRows(host: NativeSessionViewState): NativeTimelineRow[] {
  const entries = host.timeline();
  if (host.rowsEntries !== entries) {
    host.rowsEntries = entries;
    host.rows = nativeTimelineRows(entries, host.rows);
    host.folds = new Map(
      host.rows.flatMap((row) => (row.kind === 'work' ? [[row.key, row] as const] : [])),
    );
  }
  nativeWatchTools(
    host.rows,
    host.watchedTools,
    Boolean(host.fixture) || host.historyObservation.status === 'ready',
  );
  return host.rows;
}

export function computeFoldIsOpen(host: NativeSessionViewState, key: number): boolean {
  const fold = host.folds.get(key);
  return resolveFoldOpenForMode(key, fold, host.watchedTools, host.foldOpen, host.displayMode);
}

export function computeWork(host: NativeSessionViewState): NativeWork | undefined {
  if (host.workEvents !== host.transcript.events) {
    host.workEvents = host.transcript.events;
    host.workState = nativeWork(host.transcript.events);
  }
  return host.workState;
}

export function getCachedArtifacts(
  host: NativeSessionViewState,
  entries: readonly NativeTimelineEntry[],
  sessionScope: string,
): ConversationArtifactItem[] {
  if (
    host.artifactsCache &&
    host.artifactsCache.entries === entries &&
    host.artifactsCache.receipts === host.cardReceipts &&
    host.artifactsCache.sessionScope === sessionScope
  ) {
    return host.artifactsCache.items;
  }
  const items = extractConversationArtifacts(entries, {
    sessionScope,
    cardReceipts: host.cardReceipts,
  });
  host.artifactsCache = {
    entries,
    receipts: host.cardReceipts,
    sessionScope,
    items,
  };
  return items;
}

const inferredReceiptsByItems = new WeakMap<
  readonly ConversationArtifactItem[],
  Record<string, InteractiveCardReceipt>
>();

const queuedReceiptsByItems = new WeakMap<
  readonly ConversationArtifactItem[],
  { commands: NativeSessionViewState['receipts']; receipts: Record<string, InteractiveCardReceipt> }
>();

/**
 * This view's receipt for a card, else one inferred from its reply sent on another device, else a
 * queued one for a reply still waiting in the host queue.
 */
export function effectiveCardReceipt(
  host: NativeSessionViewState,
  cardKey: string,
): InteractiveCardReceipt | undefined {
  const local = host.cardReceipts.get(cardKey);
  const items = host.artifactsCache?.items;
  if (local || !items) return local;
  let inferred = inferredReceiptsByItems.get(items);
  if (!inferred) inferredReceiptsByItems.set(items, (inferred = inferredCardReceipts(items)));
  if (inferred[cardKey]) return inferred[cardKey];
  let queued = queuedReceiptsByItems.get(items);
  if (queued?.commands !== host.receipts) {
    queued = { commands: host.receipts, receipts: queuedCardReplyReceipts(items, host.receipts) };
    queuedReceiptsByItems.set(items, queued);
  }
  return queued.receipts[cardKey];
}

/** Header card counts, where a card whose reply waits in the host queue is no longer open. */
export function countCardDecisions(
  host: NativeSessionViewState,
  items: readonly ConversationArtifactItem[],
): ReturnType<typeof countConversationArtifactDecisions> {
  const counts = countConversationArtifactDecisions(items);
  for (const item of items)
    if (item.decisionState === 'open' && effectiveCardReceipt(host, item.cardKey))
      counts.openDecisionCount -= 1;
  return counts;
}

export function getCachedAssistantSegments(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
): ParsedCardCacheEntry {
  const cached = host.parsedCardCache.get(entry);
  if (cached && cached.text === entry.text) return cached;
  const segments = parseInteractiveCards(entry.text);
  const messages = new Map<number, ChatMessage>();
  segments.forEach((segment, index) => {
    if (segment.type === 'markdown') {
      messages.set(index, {
        id: `${entry.event.sessionId}:${entry.key}:md:${index}`,
        role: 'assistant',
        content: segment.text,
        timestamp: entry.event.at,
      });
    }
  });
  const next: ParsedCardCacheEntry = { text: entry.text, segments, messages };
  host.parsedCardCache.set(entry, next);
  return next;
}

export function computeSupersededCards(
  host: NativeSessionViewState,
  entries: readonly NativeTimelineEntry[],
): SupersededCards {
  if (host.supersededCardsCache?.entries === entries) {
    return host.supersededCardsCache.keys;
  }
  const keys = resolveSupersededInteractiveCards(entries, (entry) =>
    host
      .cachedAssistantSegments(entry)
      .segments.flatMap((segment) => (segment.type === 'card' ? [segment.card] : [])),
  );
  host.supersededCardsCache = { entries, keys };
  return keys;
}

export function computeRunStripModel(host: NativeSessionViewState): NativeRunStripModel | null {
  const run = host.linkedRun;
  const progress = host.linkedRunProgress;
  const expanded = host.runStripExpanded;
  if (
    host.runStripMemo &&
    host.runStripMemo.run === run &&
    host.runStripMemo.progress === progress &&
    host.runStripMemo.expanded === expanded
  ) {
    return host.runStripMemo.model;
  }
  const model = buildNativeRunStripModel(run, progress, { includeItems: expanded });
  host.runStripMemo = { run, progress, expanded, model };
  return model;
}

export function currentVoiceComposerScope(host: NativeSessionViewState): string {
  return host.creating ? 'new-prompt' : `${host.selectedNodeId}:${host.selectedId}`;
}

export function resolvedCopilotTarget(
  host: NativeSessionViewState,
): NativeSessionCopilotTarget | undefined {
  if (host.copilotTarget) return host.copilotTarget;
  const runtime = host.copilotSession;
  if (
    !runtime ||
    !['starting', 'running', 'reconnecting'].includes(runtime.status) ||
    !runtime.nativeSession?.sessionId
  )
    return undefined;
  return {
    sessionId: runtime.nativeSession.sessionId,
    executionNodeId: runtime.nativeSession.executionNodeId ?? 'local',
  };
}

export function resolveEffectiveQuickAskContext(host: NativeSessionViewState): QuickAskContext {
  if (host.quickAskContext) return host.quickAskContext;
  if (host.worker?.runId || host.linkedRun?.id) return 'run';
  if (host.navigationRoute === 'terminal' && hashParams().get('slot')) return 'slot';
  return 'session';
}

export function currentMultimodalCapabilities(host: NativeSessionViewState) {
  if (host.creating) {
    const selectedRunner = host.executionPicker?.selection?.runner;
    const selectedModel = host.executionPicker?.selection?.model ?? undefined;
    return nativeMultimodalCapabilities(selectedRunner, selectedModel);
  }
  return nativeMultimodalCapabilities(
    host.session?.runner,
    host.session?.observedModel ?? host.session?.model,
    host.session?.capabilities,
  );
}

export function currentAttachmentTarget(
  host: NativeSessionViewState,
): NativeSessionTargetParams | undefined {
  if (!host.session) return undefined;
  return {
    sessionId: host.session.id,
    executionNodeId: host.session.executionNodeId,
    ...(host.worker && host.workerControl ? { worker: host.workerControl } : {}),
  };
}

export function applyMessageContextPrefix(host: NativeSessionViewState, text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const prefix = host.messageContextPrefix?.trim();
  if (!prefix || trimmed.startsWith('[Current screen:')) return trimmed;
  return `${prefix}\n\n${trimmed}`;
}

/** A saved local command for the selected session, or undefined when the record is not one. */
export function storedLocalCommand(
  value: unknown,
  selectedId: string,
  selectedNodeId: string,
): LocalCommand | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const sessionId = 'sessionId' in value ? Reflect.get(value, 'sessionId') : undefined;
  const executionNodeId =
    ('executionNodeId' in value ? Reflect.get(value, 'executionNodeId') : undefined) ?? 'local';
  const generation = 'generation' in value ? Reflect.get(value, 'generation') : undefined;
  const commandId = 'commandId' in value ? Reflect.get(value, 'commandId') : undefined;
  const text = 'text' in value ? Reflect.get(value, 'text') : undefined;
  const editedText = 'editedText' in value ? Reflect.get(value, 'editedText') : undefined;
  if (
    sessionId === selectedId &&
    executionNodeId === selectedNodeId &&
    typeof generation === 'string' &&
    typeof commandId === 'string' &&
    typeof text === 'string' &&
    (editedText === undefined || typeof editedText === 'string')
  ) {
    return value as LocalCommand;
  }
  return undefined;
}

export function parseStoredLocalCommand(
  raw: string,
  selectedId: string,
  selectedNodeId: string,
): { command?: LocalCommand; error?: string } {
  try {
    const command = storedLocalCommand(JSON.parse(raw), selectedId, selectedNodeId);
    if (command) return { command };
    return {
      error: 'Saved delivery receipt is invalid. Use another session to avoid duplicate delivery.',
    };
  } catch {
    return {
      error:
        'Saved delivery receipt could not be read. Use another session to avoid duplicate delivery.',
    };
  }
}

export function computeCanStop(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
): boolean {
  return Boolean(
    session &&
    host.connected &&
    host.inputAllowed &&
    !host.busy &&
    session.capabilities.interrupt &&
    ['running', 'waiting'].includes(session.state),
  );
}

export function computeCanResume(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
): boolean {
  return Boolean(
    !host.worker &&
    (!host.compact || (host.fixedTarget && Boolean(host.ensureSession))) &&
    session &&
    session.capabilities.resume &&
    session.nativeSessionId &&
    ['closed', 'failed'].includes(session.state) &&
    (!session.processPid || session.processStopped),
  );
}

export function computeCanResumeSend(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
): boolean {
  return Boolean(
    computeCanResume(host, session) &&
    host.connected &&
    host.historyCurrent &&
    !host.invalidDelivery &&
    !host.busy &&
    !host.localCommand,
  );
}

export function isCreateButtonDisabled(host: NativeSessionViewState): boolean {
  const hasInput = Boolean(host.prompt.trim() || (host.newSessionAttachments?.length ?? 0));
  if (host.fixedTarget) {
    return !host.connected || host.busy || !hasInput || !host.ensureSession;
  }
  const unavailable = Boolean(
    host.catalog?.executionNodes?.find((node) => node.executionNodeId === host.executionNodeId)
      ?.unavailableReason,
  );
  return (
    unavailable ||
    !host.connected ||
    (!host.fixture && !host.catalogCurrent) ||
    host.busy ||
    !isLaunchReady(host) ||
    !hasInput ||
    !host.cwd.trim() ||
    !host.runner ||
    !host.profileReady
  );
}
