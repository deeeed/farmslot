import {
  Methods,
  type NativeSessionCatalogResult,
  type NativeSessionListResult,
} from '@farmslot/protocol';
import { NATIVE_FOLLOW_LATEST, nativeObservationQuery } from '@farmslot/protocol/client-cache';
import { catalogForNativeRunners } from '@farmslot/review-dispatch';

import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../../resource-cache.js';
import { loadPersistedCardReceipts } from '../../../utils/native-session-card-receipts.js';
import { safeLsGet, safeLsRemove, safeLsSet } from '../../../utils/storage.js';
import { buildHash, hashParams, navigateHash, parseHashRoute } from '../../../utils/url-state.js';
import { browserViewState } from '../../../utils/view-state.js';
import { leaveWorkspaceItemOnSessionChange } from '../chat-drop-link.js';
import { draftWithContext, takeNativeChatContext } from '../native-chat-context.js';
import {
  draftAttachmentsKey,
  putDraftAttachments,
  readDraftAttachments,
  releaseDraftAttachments,
  restoreDraftAttachments,
} from '../native-draft-attachments-store.js';
import { observeNativeResource } from '../native-session-observation.js';
import { nativeWorkerAttemptKey } from '../native-worker-target.js';

import { revokeSentPreviews } from './native-session-view-card-attachment-effects.js';
import { chooseLaunch } from './native-session-view-launch-effects.js';
import { dropFilledLaunch, settleLaunch } from './native-session-view-launch-memory.js';
import {
  parseStoredLocalCommand,
  resolveDefaultLaunchChoice,
  storedLocalCommand,
} from './native-session-view-model.js';
import { readStoredQueuedCommands } from './native-session-view-sent-commands.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import { disclosureFields, restoredFolds } from './native-session-view-types.js';
import { subagentSelectionField } from './native-session-view-url-bindings.js';

function resetStorageScope(host: NativeSessionViewState, scope: string): void {
  dropFilledLaunch(host);
  host.storageScope = scope;
  host.creatingAttempt = undefined;
  host.recoveredFirstPrompt = undefined;
  host.busy = false;
  host.readUnavailableSince = undefined;
  host.inventoryCurrent = false;
  host.inventoryUnsupported = false;
  host.catalogUnsupported = false;
  host.revision++;
  host.selectedId = host.fixture ? (safeLsGet(host.key('selected')) ?? '') : host.initialSessionId;
  host.selectedNodeId = host.compact
    ? host.initialExecutionNodeId || 'local'
    : (safeLsGet(host.key('selected-node')) ?? 'local');
  host.session = undefined;
  host.sessions = [];
  host.catalog = undefined;
  host.responseAttempts = new Set();
  host.transcript = { events: [], cursor: 0 };
  host.timelineEntries = [];
  host.rows = [];
  host.thinkingOpen = new Map();
  host.expandedToolDiffs = new Set();
  host.expandedActivityGroups = new Set();
  host.expandedQuietTurns = new Set();
  host.collapsedVerboseTools = new Set();
  host.artifactsDrawerOpen = false;
  host.contextPopoverOpen = false;
  host.subagentsPopoverOpen = false;
  host.renameOpen = false;
  host.renameDraft = '';
  host.renameSaving = false;
  host.renameError = '';
  host.sessionName = '';
  host.openingPromptOpen = false;
  host.instructionsOpen = false;
  host.instructionFile = '';
  host.retainedContextFill = undefined;
  host.slashNotice = '';
  host.slashDismissedDraft = '';
  host.follow = NATIVE_FOLLOW_LATEST;
  host.historyScope = undefined;
  host.requests = [];
  host.receipts = [];
  // The URL's subagent belongs to a standalone session, and connecting read the URL before one was selected.
  if (!host.fixture && !host.worker && !host.compact && host.initialSessionId) {
    host.displayChoices.restore();
  }
  host.loadLocal();
}

export async function connectSessionState(host: NativeSessionViewState): Promise<void> {
  const scope = host.fixture ? 'fixture' : (getResourceWorkspaceKey() ?? '');
  if (scope !== host.storageScope) resetStorageScope(host, scope);
  if (host.fixedTarget) {
    host.stopRunProgressObservation();
    const targetNode = host.initialExecutionNodeId || 'local';
    if (host.selectedId !== host.initialSessionId || host.selectedNodeId !== targetNode)
      host.select(host.initialSessionId, targetNode);
    if (!host.selectedId && !host.compact) host.creating = true;
    host.observeHistory();
    return;
  }
  if (host.worker) {
    if (host.compact) host.stopRunProgressObservation();
    else host.syncRunProgressObservation();
    host.select(host.worker.binding.sessionId, host.worker.binding.executionNodeId);
    return;
  }
  if (host.compact) {
    host.stopRunProgressObservation();
    const targetNode = host.initialExecutionNodeId || 'local';
    if (
      host.initialSessionId &&
      (host.selectedId !== host.initialSessionId || host.selectedNodeId !== targetNode)
    ) {
      host.select(host.initialSessionId, targetNode);
      return;
    }
    host.observeHistory();
    return;
  }
  host.syncRunProgressObservation();
  if (
    host.initialSessionId &&
    host.initialExecutionNodeId &&
    (host.selectedId !== host.initialSessionId ||
      host.selectedNodeId !== host.initialExecutionNodeId)
  ) {
    host.select(host.initialSessionId, host.initialExecutionNodeId);
  }
  await host.refreshSessions();
  host.schedule(0);
}

function recoverFixedTargetFirstPrompt(host: NativeSessionViewState): void {
  if (!host.fixedTarget || host.compact || !host.selectedId || host.localCommand) return;
  const launchKey = draftAttachmentsKey(host, true);
  const attached = readDraftAttachments(launchKey);
  if (attached.length) {
    putDraftAttachments(draftAttachmentsKey(host, false), attached);
    releaseDraftAttachments(launchKey, attached);
    restoreDraftAttachments(host);
  }
  const pending = safeLsGet(host.key('new-prompt'));
  if (!pending) return;
  const previous = host.draft;
  host.draft = previous ? `${previous}\n\n${pending}` : pending;
  host.recoveredFirstPrompt = {
    sessionId: host.selectedId,
    text: pending,
    previous,
    visible: host.draft,
  };
  host.prompt = '';
  if (safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft)) {
    safeLsRemove(host.key('new-prompt'));
  }
}

export function loadLocalSessionState(host: NativeSessionViewState): void {
  restoreDraftAttachments(host);
  host.draft =
    safeLsGet(host.sessionKey(`draft:${host.selectedId}`)) ??
    (host.fixedTarget
      ? safeLsGet(host.legacyCopilotSessionKey(`draft:${host.selectedId}`))
      : null) ??
    '';
  if (!host.selectedId) host.prompt = safeLsGet(host.key('new-prompt')) ?? '';
  // Terminal text the reader added to this conversation before it opened: taken only once the
  // view reads the worker's own session (connect() first loads the standalone selection).
  const context =
    host.worker &&
    host.selectedId === host.worker.binding.sessionId &&
    host.selectedNodeId === host.worker.binding.executionNodeId &&
    takeNativeChatContext(nativeWorkerAttemptKey(host.worker));
  if (context) {
    host.draft = draftWithContext(host.draft, context);
    safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
  }
  const raw =
    safeLsGet(host.sessionKey(`command:${host.selectedId}`)) ??
    (host.fixedTarget
      ? safeLsGet(host.legacyCopilotSessionKey(`command:${host.selectedId}`))
      : null);
  host.localCommand = undefined;
  loadQueuedCommands(host);
  host.invalidDelivery = false;
  if (raw) {
    const parsed = parseStoredLocalCommand(raw, host.selectedId, host.selectedNodeId);
    if (parsed.command) {
      host.localCommand = parsed.command;
    } else if (parsed.error) {
      host.invalidDelivery = true;
      host.error = parsed.error;
    }
  }
  recoverFixedTargetFirstPrompt(host);
}

/** Restores the messages this client left in the selected session's host queue. */
function loadQueuedCommands(host: NativeSessionViewState): void {
  host.queuedCommands = readStoredQueuedCommands(host, host.selectedId).flatMap(
    (item) => storedLocalCommand(item, host.selectedId, host.selectedNodeId) ?? [],
  );
}

function observeLiveInventory(host: NativeSessionViewState): void {
  host.inventoryStops.forEach((stop) => stop());
  host.inventoryStops = [];
  if (host.worker) {
    host.observeHistory();
    return;
  }
  const owner = getResourceNativeOwnerId();
  if (!owner) return;
  host.inventoryStops.push(
    observeNativeResource(
      nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner),
      (state) => {
        host.inventoryCurrent = state.status === 'ready';
        host.inventoryUnsupported = state.status === 'unsupported';
        host.inventoryError = state.error?.message ?? '';
        host.inventoryErrorCode = state.error?.code;
        const sessions = state.data?.sessions ?? [];
        host.sessions = sessions
          .filter((session) => !session.workerManaged)
          .slice()
          .reverse();
        host.unavailableNodes = state.data?.unavailableExecutionNodes ?? [];
        const selectedWorkerManaged = sessions.some(
          (session) =>
            session.workerManaged &&
            session.id === host.selectedId &&
            session.executionNodeId === host.selectedNodeId,
        );
        if (selectedWorkerManaged) {
          host.select('');
          if (host.initialSessionId) host.error = 'Open this task conversation from its run.';
        }
      },
    ),
  );
  host.inventoryStops.push(
    observeNativeResource(
      nativeObservationQuery<NativeSessionCatalogResult>(Methods.NATIVE_SESSION_CATALOG, {}, owner),
      (state) => {
        host.catalogUnsupported = state.status === 'unsupported';
        host.catalogError = state.error?.message ?? '';
        host.catalogErrorCode = state.error?.code;
        host.catalog = state.data;
        host.catalogCurrent = state.status === 'ready';
        if (host.catalog && !host.selectedId) host.creating = true;
        if (host.catalog) {
          host.executionPicker.setCatalog(
            catalogForNativeRunners(host.catalog.runners, undefined, host.executionNodeId),
          );
        }
        void settleLaunch(host);
      },
    ),
  );
}

async function fetchFixtureInventory(host: NativeSessionViewState): Promise<void> {
  const fixture = host.fixture;
  if (!fixture) return;
  if (host.worker) {
    host.schedule(0);
    return;
  }
  // Connection status represents transport loss; reconnect reloads inventory.
  if (!host.connected) return;
  // Inventory belongs to the principal, independent of the selected conversation.
  // Selecting New while the catalog loads must not discard the only catalog response.
  const storageScope = host.storageScope;
  const inventoryRevision = ++host.inventoryRevision;
  try {
    const [catalog, result] = await Promise.all([fixture.catalog(), fixture.list()]);
    if (
      !host.isConnected ||
      !host.connected ||
      storageScope !== host.storageScope ||
      inventoryRevision !== host.inventoryRevision
    ) {
      return;
    }
    host.catalog = catalog;
    host.sessions = result.sessions.filter((session) => !session.workerManaged).reverse();
    const selectedWorkerManaged = result.sessions.some(
      (session) =>
        session.workerManaged &&
        session.id === host.selectedId &&
        session.executionNodeId === host.selectedNodeId,
    );
    host.unavailableNodes = result.unavailableExecutionNodes ?? [];
    host.executionPicker.setCatalog(
      catalogForNativeRunners(catalog.runners, undefined, host.executionNodeId),
    );
    if (selectedWorkerManaged) {
      host.select('');
      if (host.initialSessionId) {
        host.error = 'Open this task conversation from its run.';
        return;
      }
    }
    if (!catalog.runners.some((option) => option.runner === host.runner)) {
      host.runner = catalog.runners[0]?.runner ?? '';
      host.model = catalog.runners[0]?.defaultModel ?? '';
    }
    if (!host.cwd && !host.customCwd) {
      const choice = resolveDefaultLaunchChoice(host);
      if (choice) chooseLaunch(host, choice.key);
    }
    if (!host.selectedId) host.creating = true;
  } catch (error) {
    if (
      host.connected &&
      storageScope === host.storageScope &&
      inventoryRevision === host.inventoryRevision
    ) {
      host.error = (error as Error).message;
    }
  }
}

export async function refreshNativeSessions(host: NativeSessionViewState): Promise<void> {
  if (host.fixedTarget || host.compact) {
    host.observeHistory();
    return;
  }
  if (!host.fixture) {
    observeLiveInventory(host);
    return;
  }
  await fetchFixtureInventory(host);
}

/** Selects a session and keeps it in the page address, so a refresh reopens it. */
export function selectRoutedSession(
  host: NativeSessionViewState,
  id: string,
  executionNodeId = 'local',
): void {
  host.select(id, executionNodeId);
  if (
    host.worker ||
    host.compact ||
    host.fixture ||
    parseHashRoute().route !== host.navigationRoute
  ) {
    return;
  }
  host.initialSessionId = id;
  host.initialExecutionNodeId = id ? executionNodeId : host.executionNodeId;
  const params = hashParams();
  leaveWorkspaceItemOnSessionChange(params, id, executionNodeId);
  if (id) {
    params.set('sessionId', id);
    params.set('executionNodeId', executionNodeId);
  } else {
    params.delete('sessionId');
    params.set('executionNodeId', host.executionNodeId);
  }
  navigateHash(buildHash(host.navigationRoute, params), 'replace');
}

export function selectSession(
  host: NativeSessionViewState,
  id: string,
  executionNodeId = 'local',
): void {
  host.revision++;
  const params = typeof location === 'undefined' ? new URLSearchParams() : hashParams();
  const addressed =
    (!host.compact || Boolean(host.worker)) &&
    (Boolean(host.worker) ||
      (params.get('sessionId') === id &&
        (params.get('executionNodeId') || 'local') === executionNodeId));
  host.expandedMessages = new Set(addressed ? browserViewState.get(disclosureFields.messages) : []);
  host.thinkingOpen = new Map();
  host.expandedToolDiffs = new Set();
  host.expandedActivityGroups = new Set();
  host.expandedQuietTurns = new Set();
  host.collapsedVerboseTools = new Set();
  host.artifactsDrawerOpen = false;
  host.contextPopoverOpen = false;
  host.subagentsPopoverOpen = false;
  // A copied or reloaded link opens on its subagent; the parent then follows its latest output.
  const subagent = addressed
    ? browserViewState.get(subagentSelectionField(host, id, executionNodeId))
    : '';
  host.subagentView = subagent ? { id: subagent } : undefined;
  host.renameOpen = false;
  host.renameDraft = '';
  host.renameSaving = false;
  host.renameError = '';
  host.sessionName = '';
  host.openingPromptOpen = false;
  host.instructionsOpen = false;
  host.instructionFile = '';
  host.retainedContextFill = undefined;
  host.slashNotice = '';
  host.slashDismissedDraft = '';
  host.cardReceipts = loadPersistedCardReceipts();
  host.supersededCardsCache = undefined;
  host.planCopy = undefined;
  host.turnDiffs = new Map();
  host.openTurnFiles = new Set(addressed ? browserViewState.get(disclosureFields.files) : []);
  host.watchedTools = new Set();
  host.foldOpen = addressed
    ? restoredFolds(browserViewState.get(disclosureFields.folds))
    : new Map();
  host.follow = NATIVE_FOLLOW_LATEST;
  host.selectedId = id;
  host.selectedNodeId = executionNodeId;
  host.responseAttempts = new Set();
  host.creating = !id;
  host.profile = undefined;
  host.profileReady = true;
  host.session = undefined;
  host.transcript = { events: [], cursor: 0 };
  // Another conversation's entries and rows are never reused.
  host.timelineEntries = [];
  host.rows = [];
  host.historyScope = undefined;
  host.historyObservation = { status: 'loading' };
  host.receipts = [];
  host.requests = [];
  host.caughtUp = false;
  host.error = '';
  host.pollError = '';
  revokeSentPreviews(host);
  host.dragOver = false;
  host.readUnavailableSince = undefined;
  if (host.fixedTarget && host.creatingAttempt && id) {
    host.creatingAttempt.target ??= id;
    if (host.creatingAttempt.target !== id) host.creatingAttempt = undefined;
  }
  host.busy = host.fixedTarget && Boolean(host.creatingAttempt);
  if (!host.worker && !host.compact) {
    safeLsSet(host.key('selected'), id);
    safeLsSet(host.key('selected-node'), executionNodeId);
  }
  host.loadLocal();
  if (
    host.fixedTarget &&
    !host.compact &&
    typeof location !== 'undefined' &&
    parseHashRoute().route === 'copilot'
  ) {
    const copilotParams = hashParams();
    if (id) {
      copilotParams.set('sessionId', id);
      copilotParams.set('executionNodeId', executionNodeId);
    } else {
      copilotParams.delete('sessionId');
      copilotParams.delete('executionNodeId');
    }
    navigateHash(buildHash('copilot', copilotParams), 'replace');
  }
  host.schedule(0);
}
