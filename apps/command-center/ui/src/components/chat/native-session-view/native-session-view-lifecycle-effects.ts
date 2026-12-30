import type { PropertyValues } from 'lit';

import { DEFAULT_STANDALONE_APPROVAL_MODE, type NativeSessionEvent } from '@farmslot/protocol';
import {
  buildNativeHistoryWindowSummary,
  SUPERSEDED_READ_GRACE_MS,
} from '@farmslot/protocol/client-cache';
import {
  catalogForNativeRunners,
  nativeLaunchModel,
  nativeLaunchModelSelection,
} from '@farmslot/review-dispatch';

import { gateway } from '../../../gateway-client.js';
import { subscribeResourceCache } from '../../../resource-cache.js';
import { subscribe } from '../../../state.js';
import {
  loadPersistedCardReceipts,
  subscribeCardReceiptListeners,
} from '../../../utils/native-session-card-receipts.js';
import { readOperatorPrefs, subscribeOperatorPrefs } from '../../../utils/operator-prefs.js';
import {
  getQuickAskConfig,
  QUICK_ASKS_CHANGED,
  type QuickAsksChangedDetail,
} from '../../../utils/quick-asks.js';
import { hashParams, parseHashRoute } from '../../../utils/url-state.js';
import { heldDataIsSaved, isSupersededRead } from '../../shared/resource-query-controller.js';
import type { ChatOpenDropDetail } from '../chat-drop-link.js';
import type { ChatOpenFileDetail } from '../chat-open-events.js';
import type { ChatOpenSessionDetail } from '../chat-session-link.js';
import { bindDraftAttachments, unbindDraftAttachments } from '../native-draft-attachments-store.js';
import { nativeWorkerViewKey, type NativeWorkerViewTarget } from '../native-worker-target.js';

import { revokeSentPreviews } from './native-session-view-card-attachment-effects.js';
import { retryUnnamedLaunch } from './native-session-view-launch-memory.js';
import { loadEarlierNearTop } from './native-session-view-paging.js';
import { scrollStreamingTails } from './native-session-view-run-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import {
  followVoiceClips,
  openVoiceClips,
  settleVoiceDraft,
  voiceClipScope,
} from './native-session-view-voice-effects.js';

export function handleWillUpdate(host: NativeSessionViewState): void {
  const nextVoiceScope = voiceClipScope(host);
  if (host.lastVoiceComposerScope !== nextVoiceScope) {
    if (host.lastVoiceComposerScope)
      host.voiceDictation.leave(
        'Recording stopped when you left the conversation. Your recording is safe.',
      );
    host.lastVoiceComposerScope = nextVoiceScope;
    openVoiceClips(host);
  } else settleVoiceDraft(host);
  if (!host.connected || host.pollError || host.inventoryError || host.catalogError) {
    host.readUnavailableSince ??= Date.now();
  } else if (
    isSupersededRead(host.historyObservation.error) ||
    (host.worker || host.compact
      ? host.historyObservation.status === 'ready'
      : host.inventoryCurrent &&
        host.catalogCurrent &&
        (!host.selectedId || host.historyObservation.status === 'ready'))
  ) {
    host.readUnavailableSince = undefined;
  }
  clearTimeout(host.savedHistoryBoundary);
  const observation = host.historyObservation;
  if (
    host.connected &&
    observation.status === 'stale' &&
    observation.data !== undefined &&
    observation.observedAt !== undefined &&
    isSupersededRead(observation.error) &&
    !heldDataIsSaved(observation, host.connected)
  ) {
    // Re-evaluate action controls once when held history becomes saved. Age ticks stay in the row.
    host.savedHistoryBoundary = setTimeout(
      () => {
        if (host.isConnected) host.requestUpdate();
      },
      observation.observedAt + SUPERSEDED_READ_GRACE_MS - Date.now(),
    );
  }
}

function restoreLaunchUrlFromHash(host: NativeSessionViewState): void {
  if (
    host.fixture ||
    host.compact ||
    parseHashRoute().route !== host.navigationRoute ||
    host.worker ||
    host.selectedId ||
    !host.catalog ||
    host.launchUrlRestored
  ) {
    return;
  }
  host.launchUrlRestored = true;
  const params = hashParams();
  const requestedRunner = params.get('runner');
  if (requestedRunner && host.catalog.runners.some((entry) => entry.runner === requestedRunner)) {
    host.runner = requestedRunner;
  }
  const requestedModel = params.get('model');
  const runner = host.executionPicker.catalog.runners.find((entry) => entry.id === host.runner);
  if (requestedModel) host.model = nativeLaunchModel(runner, requestedModel);
  host.mode = params.get('mode') === 'plan' ? 'plan' : 'default';
  host.approvalMode =
    params.get('approvalMode') === 'ask' ? 'ask' : DEFAULT_STANDALONE_APPROVAL_MODE;
  const effort = params.get('effort');
  const row = host.executionPicker.rows[0];
  if (effort && row && runner?.efforts.includes(effort)) {
    host.executionPicker.setEffort(row.id, effort);
  }
}

function syncInitialSessionProps(host: NativeSessionViewState, changed: PropertyValues): void {
  if (
    changed.has('initialSessionId') &&
    changed.get('initialSessionId') &&
    !host.initialSessionId &&
    host.connected &&
    !host.worker
  ) {
    host.select('');
  }
  if (
    (changed.has('initialSessionId') || changed.has('initialExecutionNodeId')) &&
    host.initialSessionId &&
    (host.initialExecutionNodeId || host.compact) &&
    host.connected &&
    !host.worker &&
    (host.selectedId !== host.initialSessionId ||
      host.selectedNodeId !== (host.initialExecutionNodeId || 'local'))
  ) {
    host.select(host.initialSessionId, host.initialExecutionNodeId || 'local');
  }
}

function syncExecutionPickerCatalog(host: NativeSessionViewState, changed: PropertyValues): void {
  if (
    !(changed.has('profile') || changed.has('catalog') || changed.has('executionNodeId')) ||
    !host.catalog
  ) {
    return;
  }
  host.executionPicker.setCatalog(
    catalogForNativeRunners(
      host.catalog.runners.filter(
        (runner) => !host.profile || runner.runner === host.profile.runner,
      ),
      undefined,
      host.executionNodeId,
    ),
  );
  // Another node may not list the previous model or saved global default.
  const row = host.executionPicker.rows[0];
  const preserved = host.preservedLaunchModel;
  host.preservedLaunchModel = undefined;
  const keepPrefilledModel =
    preserved &&
    preserved.executionNodeId === host.executionNodeId &&
    preserved.runner === row?.selection.runner &&
    preserved.model === row?.selection.model;
  if (!changed.has('executionNodeId') || keepPrefilledModel || !row?.selection.model) return;
  const runnerOption = host.executionPicker.catalog.runners.find(
    (option) => option.id === row.selection.runner,
  );
  if (!nativeLaunchModelSelection(runnerOption, row.selection.model, true)) {
    host.executionPicker.setModel(row.id, runnerOption?.defaultModel ?? null);
    // Choosing the node wrote the address with the model just replaced.
    host.syncLaunchUrl();
  }
}

function syncWorkerPropChange(host: NativeSessionViewState, changed: PropertyValues): void {
  if (!changed.has('worker') || !host.isConnected) return;
  const previous = changed.get('worker') as NativeWorkerViewTarget | undefined;
  if (
    host.worker &&
    (!previous || nativeWorkerViewKey(previous) !== nativeWorkerViewKey(host.worker))
  ) {
    host.select(host.worker.binding.sessionId, host.worker.binding.executionNodeId);
  } else if (host.worker && previous?.binding.generation !== host.worker.binding.generation) {
    host.schedule(0);
  } else if (!host.worker && previous) {
    void host.connect();
  }
}

export function handleUpdated(host: NativeSessionViewState, changed: PropertyValues): void {
  try {
    host.renderedRevision = host.revision;
    scrollStreamingTails(host);
    if (changed.has('requests')) {
      host.revealNewRequests(changed.get('requests') as NativeSessionEvent[] | undefined);
    }
    restoreLaunchUrlFromHash(host);
    syncInitialSessionProps(host, changed);
    syncExecutionPickerCatalog(host, changed);
    if (
      (changed.has('worker') || changed.has('fixedTarget') || changed.has('compact')) &&
      host.isConnected
    ) {
      host.syncRunProgressObservation();
      host.syncCopilotObservation();
    }
    syncWorkerPropChange(host, changed);
    const history = buildNativeHistoryWindowSummary(host.historyObservation);
    // After a view that follows the end has scrolled there.
    if (history?.windowed) void host.updateComplete.then(() => loadEarlierNearTop(host, history));
  } finally {
    host.dispatchEvent(
      new CustomEvent('native-command-readiness', { bubbles: true, composed: true }),
    );
  }
}

export interface LifecycleListeners {
  openFile: (event: CustomEvent<ChatOpenFileDetail>) => void;
  openDrop: (event: CustomEvent<ChatOpenDropDetail>) => void;
  openSession: (event: CustomEvent<ChatOpenSessionDetail>) => void;
  restoreDrop: () => void;
  fullscreenChanged: () => void;
  onWindowKeyDown: (event: KeyboardEvent) => void;
  onQuickAsksChanged: (event: CustomEvent<QuickAsksChangedDetail>) => void;
}

function syncChatPreferences(host: NativeSessionViewState): void {
  const preferences = readOperatorPrefs();
  host.showAccountProfiles = preferences['ui.showAccountProfiles'];
  host.composerShortcut = preferences['chat.composer.shortcut'];
  host.composerDelivery = preferences['chat.composer.delivery'];
}

export function connectNativeSessionView(
  host: NativeSessionViewState,
  listeners: LifecycleListeners,
): void {
  bindDraftAttachments(host);
  syncChatPreferences(host);
  host.preferencesStop = subscribeOperatorPrefs(() => syncChatPreferences(host));
  host.cardReceiptStop = subscribeCardReceiptListeners(() => {
    host.cardReceipts = loadPersistedCardReceipts();
  });
  host.cardReceipts = loadPersistedCardReceipts();
  host.addEventListener('chat-open-file', listeners.openFile);
  host.addEventListener('chat-open-drop', listeners.openDrop);
  host.addEventListener('chat-open-session', listeners.openSession);
  host.syncCopilotObservation();
  host.globalStop = subscribe(() => {
    host.syncRunProgressObservation();
    host.syncCopilotObservation();
    retryUnnamedLaunch(host);
    host.requestUpdate();
  });
  const params = hashParams();
  if (host.initialExecutionNodeId) host.executionNodeId = host.initialExecutionNodeId;
  if (!host.compact && host.initialSessionId && params.has('nativeFile')) host.workspace = true;
  listeners.restoreDrop();
  if (!host.compact && params.has('cwd')) {
    host.cwd = params.get('cwd') ?? '';
    host.executionNodeId = params.get('executionNodeId') ?? 'local';
    host.customCwd = params.get('custom') === 'true';
  }
  document.addEventListener('fullscreenchange', listeners.fullscreenChanged);
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', listeners.onWindowKeyDown);
    window.addEventListener('popstate', listeners.restoreDrop);
    window.addEventListener(QUICK_ASKS_CHANGED, listeners.onQuickAsksChanged as EventListener);
  }
  host.voiceClipsStop = followVoiceClips(host);
  host.connected = Boolean(host.fixture) || gateway.connectionState === 'connected';
  if (host.fixture) {
    void host.connect();
    return;
  }
  host.ownerStop = subscribeResourceCache(() => {
    void host.connect();
  });
  void host.connect();
  host.unsubscribe = gateway.onConnectionChange((status) => {
    host.connected = status === 'connected';
    if (host.connected) void host.connect();
    else {
      host.caughtUp = false;
      clearTimeout(host.timer);
      host.inventoryRevision++;
    }
  });
  if (host.connected) void host.connect();
}

export function disconnectNativeSessionView(
  host: NativeSessionViewState,
  listeners: LifecycleListeners,
): void {
  if (host.artifactHighlightTimer) {
    clearTimeout(host.artifactHighlightTimer);
    host.artifactHighlightTimer = undefined;
  }
  if (host.cwdCopyTimer) {
    clearTimeout(host.cwdCopyTimer);
    host.cwdCopyTimer = undefined;
  }
  host.preferencesStop?.();
  host.preferencesStop = undefined;
  host.cardReceiptStop?.();
  host.cardReceiptStop = undefined;
  host.removeEventListener('chat-open-file', listeners.openFile);
  host.removeEventListener('chat-open-drop', listeners.openDrop);
  host.removeEventListener('chat-open-session', listeners.openSession);
  clearTimeout(host.savedHistoryBoundary);
  document.removeEventListener('fullscreenchange', listeners.fullscreenChanged);
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', listeners.onWindowKeyDown);
    window.removeEventListener('popstate', listeners.restoreDrop);
    window.removeEventListener(QUICK_ASKS_CHANGED, listeners.onQuickAsksChanged as EventListener);
  }
  host.revision++;
  clearTimeout(host.timer);
  host.globalStop?.();
  host.unsubscribe?.();
  host.voiceClipsStop?.();
  host.historyStop?.();
  host.ownerStop?.();
  host.stopRunProgressObservation();
  host.inventoryStops.forEach((stop) => stop());
  host.inventoryStops = [];
  unbindDraftAttachments(host);
  revokeSentPreviews(host);
}

export function handleQuickAsksChanged(
  host: NativeSessionViewState,
  event: CustomEvent<QuickAsksChangedDetail>,
): void {
  host.quickAskConfig = event.detail?.config ?? getQuickAskConfig();
}
