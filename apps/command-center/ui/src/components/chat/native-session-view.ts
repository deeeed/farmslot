import { type PropertyValues, unsafeCSS } from 'lit';
import { customElement } from 'lit/decorators.js';

import type {
  InteractiveCardReceipt,
  NativeApprovalMode,
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionResponse,
  NativeSessionSendResult,
  NativeTurnUsage,
  RunCreateParams,
} from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import '../shared/review-dispatch-picker.js';
import '../shared/sleek-select.js';
import '../shared/unified-session-launcher.js';
import './chat-message.js';
import './native-interactive-card.js';
import '../diff-viewer/pierre-views.js';
import './native-workspace.js';
import './native-workspace-picker.js';
import './native-profiles.js';

import type { QuickAsksChangedDetail } from '../../utils/quick-asks.js';
import { UiDensityController } from '../../utils/ui-density.js';
import { unifiedLauncherModeTabStyles } from '../shared/unified-session-launcher-styles.js';
import { workbenchStyles } from '../workbench/workbench-styles.js';

import { manualSlotCloseStyles } from './native-session-view/native-session-manual-slot-close.js';
import { NativeSessionMentionsController } from './native-session-view/native-session-mentions-controller.js';
import { renderSessionPeek } from './native-session-view/native-session-peek-renderers.js';
import {
  dispatchCompactPrompt,
  isResponseDisabled,
  respondToRequest,
  setSessionApprovalMode,
} from './native-session-view/native-session-view-action-effects.js';
import {
  handleInteractiveCardDispatch,
  handleInteractiveCardSubmit,
  reconcileQueuedCardReceipts,
  recordCardReceipt,
} from './native-session-view/native-session-view-card-attachment-effects.js';
import {
  renderSessionTab,
  resolveCachedSessionAnalytics,
} from './native-session-view/native-session-view-chrome-renderers.js';
import {
  canSubmitPrompt,
  deliverLocalCommand,
  editQueuedCommand,
  handleSelectSlashCommand,
  prepareUnsentDraft,
  releaseLocalCommand,
  sendNativeMessage,
  submitPrompt,
  takeUnsentDraft,
} from './native-session-view/native-session-view-composer-effects.js';
import {
  resetComposerExtras,
  showPastePreview,
} from './native-session-view/native-session-view-composer-extras.js';
import {
  flushDraftPersist,
  isTypedDraftOnlyUpdate,
} from './native-session-view/native-session-view-composer-renderers.js';
import {
  renderPlanEntry,
  renderTimelineEntry,
} from './native-session-view/native-session-view-entry-renderers.js';
import {
  observeNativeHistory,
  pollFixtureHistory,
  schedulePoll,
  toggleTurnDiff,
} from './native-session-view/native-session-view-history-effects.js';
import {
  connectSessionState,
  loadLocalSessionState,
  refreshNativeSessions,
  selectRoutedSession,
  selectSession,
} from './native-session-view/native-session-view-inventory-effects.js';
import { renderApprovalModeControl } from './native-session-view/native-session-view-launch-choices.js';
import {
  focusComposer,
  handleOpenFile,
  handleWindowKeyDown,
  startNewSessionHere,
  syncLaunchUrl,
} from './native-session-view/native-session-view-launch-effects.js';
import {
  connectNativeSessionView,
  disconnectNativeSessionView,
  handleQuickAsksChanged,
  handleUpdated,
  handleWillUpdate,
} from './native-session-view/native-session-view-lifecycle-effects.js';
import {
  computeFoldIsOpen,
  computeRunStripModel,
  computeSupersededCards,
  computeTimeline,
  computeTimelineRows,
  computeWork,
  getCachedAssistantSegments,
  isLaunchReady,
  legacyCopilotSessionKeyForView,
  resolveDefaultLaunchChoice,
  resolveLaunchChoices,
  resolveLaunchSelectionKey,
  sessionStorageKeyForView,
  storageKeyForView,
} from './native-session-view/native-session-view-model.js';
import {
  followTimeline,
  revealNewRequests,
  stopRunProgressObservation,
  syncCopilotObservation,
  syncRunProgressObservation,
  syncTaskProgressObservation,
  toggleInPlace,
} from './native-session-view/native-session-view-run-effects.js';
import {
  createNativeSession,
  implementPlan,
} from './native-session-view/native-session-view-session-effects.js';
import { applyNativeSkillsChoice } from './native-session-view/native-session-view-skill-effects.js';
import { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import { handleSubagentSwitchKey } from './native-session-view/native-session-view-subagent-effects.js';
import { renderNativeSessionView } from './native-session-view/native-session-view-timeline-renderers.js';
import type { LocalCommand } from './native-session-view/native-session-view-types.js';
import {
  createSessionWorkbench,
  openDropAlone,
  syncWorkspaceWithUrl,
} from './native-session-view/native-workspace-open.js';
import { timelineFrameStyles } from './session-outline/outline-styles.js';
import {
  canPreviewDrop,
  type ChatOpenDropDetail,
  handleOpenDrop,
  restoreDropDrawer,
} from './chat-drop-link.js';
import type { ChatOpenFileDetail } from './chat-open-events.js';
import {
  type ChatOpenSessionDetail,
  closeSessionPeek,
  handleOpenSession,
  isOwnSessionEvent,
  leaveSessionPeekOnChange,
} from './chat-session-link.js';
import { nativeSessionAnalyticsStyles } from './native-analytics-styles.js';
import { nativeArtifactsDrawerStyles } from './native-artifacts-drawer.js';
import type { DraftNativeAttachment } from './native-attachments.js';
import { nativeComposerExtrasStyles } from './native-composer-extras-styles.js';
import type { NativeInteractiveCardSubmitDetail } from './native-interactive-card.js';
import { nativeLaunchChoiceStyles } from './native-launch-choice-styles.js';
import { COMPOSER_PASTE_OPEN } from './native-pasted-text.js';
import { nativeSessionCockpitHostStyles } from './native-session-cockpit-chips.js';
import { nativeSessionCompactStyles } from './native-session-compact-styles.js';
import { nativeSessionCwdChipStyles } from './native-session-cwd-chip.js';
import { nativeSessionLivenessStyles } from './native-session-liveness-ui.js';
import { nativeSessionOriginStyles } from './native-session-origin-ui.js';
import { nativeSessionPeekStyles } from './native-session-peek-styles.js';
import { nativeSessionRenameStyles } from './native-session-rename-ui.js';
import { nativeSessionStyles } from './native-session-styles.js';
import { NATIVE_SKILLS_APPLY_EVENT } from './native-skills-picker-model.js';
import type { NativeSlashCommandSpec } from './native-slash-commands.js';
import { nativeSubagentsStyles } from './native-subagents-ui.js';
import { nativeWorkInspectorHostStyles } from './native-work-bar.js';

export type { NativeSessionFixture } from './native-session-view/native-session-view-types.js';

@customElement('native-session-view')
export class NativeSessionView extends NativeSessionViewState {
  static styles = [
    nativeSessionStyles,
    nativeComposerExtrasStyles,
    nativeSessionAnalyticsStyles,
    timelineFrameStyles,
    nativeArtifactsDrawerStyles,
    nativeSessionCompactStyles,
    unsafeCSS(workbenchStyles),
    nativeSessionPeekStyles,
    nativeSessionCwdChipStyles,
    nativeSessionLivenessStyles,
    nativeSessionOriginStyles,
    nativeSessionRenameStyles,
    nativeSubagentsStyles,
    manualSlotCloseStyles,
    unifiedLauncherModeTabStyles,
    nativeLaunchChoiceStyles,
    nativeSessionCockpitHostStyles,
    nativeWorkInspectorHostStyles,
  ];

  readonly workbench = createSessionWorkbench(this, {
    render: (tab) => renderSessionTab(this, tab),
    cover: () => renderSessionPeek(this),
  });
  /** Re-render when Interface & Toolbar choices hide or reveal header controls. */
  readonly uiDensity = new UiDensityController(this);
  /** Sessions inline code in this view's messages may link to. */
  readonly sessionMentions = new NativeSessionMentionsController(this);
  private readonly fullscreenChanged = () => {
    this.fullscreen = this.matches(':fullscreen');
  };
  private readonly openFile = (event: CustomEvent<ChatOpenFileDetail>) => {
    if (!isOwnSessionEvent(this, event)) return;
    handleOpenFile(this, event);
    if (this.workspace) closeSessionPeek(this);
  };
  private readonly openDrop = (event: CustomEvent<ChatOpenDropDetail>) => {
    if (!isOwnSessionEvent(this, event)) return;
    const { key, otherPane = false } = event.detail;
    if (canPreviewDrop(this) && openDropAlone(this, key, otherPane)) event.preventDefault();
    else handleOpenDrop(this, event);
    if (event.defaultPrevented) closeSessionPeek(this);
  };
  private readonly openSession = (event: CustomEvent<ChatOpenSessionDetail>) => {
    handleOpenSession(this, event);
  };
  private readonly restoreDrop = () => {
    syncWorkspaceWithUrl(this);
    restoreDropDrawer(this);
  };
  private readonly onWindowKeyDown = (event: KeyboardEvent) => {
    const analytics = this.session ? resolveCachedSessionAnalytics(this, this.session) : null;
    if (handleSubagentSwitchKey(this, event, analytics)) return;
    handleWindowKeyDown(this, event);
  };
  private readonly onQuickAsksChanged = (event: CustomEvent<QuickAsksChangedDetail>) => {
    handleQuickAsksChanged(this, event);
  };

  private get lifecycleListeners() {
    return {
      openFile: this.openFile,
      openDrop: this.openDrop,
      openSession: this.openSession,
      restoreDrop: this.restoreDrop,
      fullscreenChanged: this.fullscreenChanged,
      onWindowKeyDown: this.onWindowKeyDown,
      onQuickAsksChanged: this.onQuickAsksChanged,
    };
  }

  protected get launchChoices() {
    return resolveLaunchChoices(this);
  }
  protected get launchSelectionKey() {
    return resolveLaunchSelectionKey(this);
  }
  protected get defaultLaunchChoice() {
    return resolveDefaultLaunchChoice(this);
  }
  protected get launchReady() {
    return isLaunchReady(this);
  }

  protected override shouldUpdate(changed: PropertyValues): boolean {
    // A switch writes the draft still waiting on its typing pause to the session it came from.
    if (changed.has('selectedId')) flushDraftPersist(this);
    return !isTypedDraftOnlyUpdate(this, changed);
  }
  protected override willUpdate(changed: PropertyValues) {
    leaveSessionPeekOnChange(this, changed);
    if (changed.has('selectedId') || changed.has('selectedNodeId')) resetComposerExtras(this);
    handleWillUpdate(this);
  }
  protected override updated(changed: PropertyValues): void {
    handleUpdated(this, changed);
    if (changed.has('pastePreviewId')) showPastePreview(this);
  }
  private readonly flushDraft = () => flushDraftPersist(this);
  private readonly openPaste = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    event.stopPropagation();
    this.pastePreviewId = String(event.detail);
  };
  private readonly onSkillsApply = (event: Event) => applyNativeSkillsChoice(this, event);
  override connectedCallback() {
    super.connectedCallback();
    connectNativeSessionView(this, this.lifecycleListeners);
    window.addEventListener('pagehide', this.flushDraft);
    this.addEventListener(NATIVE_SKILLS_APPLY_EVENT, this.onSkillsApply);
    this.addEventListener(COMPOSER_PASTE_OPEN, this.openPaste);
  }
  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('pagehide', this.flushDraft);
    this.removeEventListener(NATIVE_SKILLS_APPLY_EVENT, this.onSkillsApply);
    this.removeEventListener(COMPOSER_PASTE_OPEN, this.openPaste);
    flushDraftPersist(this);
    disconnectNativeSessionView(this, this.lifecycleListeners);
  }

  /** Focuses the message box, caret at the end. False when this view has none to type in. */
  public focusComposer(): boolean {
    return focusComposer(this);
  }

  /** Move only unsent composer text when the operator changes launch targets. */
  public takeUnsentDraft(): string {
    return takeUnsentDraft(this);
  }
  public prepareUnsentDraft(text: string): void {
    prepareUnsentDraft(this, text);
  }
  /** Explicit caller intent, through the same persisted command path as the composer. */
  public get canSubmitPrompt(): boolean {
    return canSubmitPrompt(this);
  }
  public async submitPrompt(text: string): Promise<void> {
    return submitPrompt(this, text);
  }

  timeline() {
    return computeTimeline(this);
  }
  timelineRows() {
    return computeTimelineRows(this);
  }
  foldIsOpen(key: number) {
    return computeFoldIsOpen(this, key);
  }
  work() {
    return computeWork(this);
  }
  key(suffix: string) {
    return storageKeyForView(this, suffix);
  }
  sessionKey(suffix: string) {
    return sessionStorageKeyForView(this, suffix);
  }
  legacyCopilotSessionKey(suffix: string) {
    return legacyCopilotSessionKeyForView(this, suffix);
  }
  connect() {
    return connectSessionState(this);
  }
  loadLocal() {
    loadLocalSessionState(this);
  }
  refreshSessions() {
    return refreshNativeSessions(this);
  }
  observeHistory() {
    observeNativeHistory(this);
  }
  schedule(delay = 0) {
    schedulePoll(this, delay);
  }
  poll() {
    return pollFixtureHistory(this);
  }
  select(id: string, executionNodeId = 'local') {
    selectSession(this, id, executionNodeId);
  }
  selectRouted(id: string, executionNodeId = 'local') {
    selectRoutedSession(this, id, executionNodeId);
  }
  create(
    resume?: NativeSessionInfo,
    resumeDraft?: { text: string; attachments?: DraftNativeAttachment[] },
  ) {
    return createNativeSession(this, resume, resumeDraft);
  }
  send(delivery?: 'steer') {
    return sendNativeMessage(this, delivery);
  }
  deliver(command: LocalCommand, delivery?: 'steer'): Promise<NativeSessionSendResult | undefined> {
    return deliverLocalCommand(this, command, delivery);
  }
  releaseLocalCommand(receipt?: NativeCommandReceipt) {
    releaseLocalCommand(this, receipt);
  }
  setApprovalMode(approvalMode: NativeApprovalMode) {
    return setSessionApprovalMode(this, approvalMode);
  }
  implement(plan: string) {
    return implementPlan(this, plan);
  }
  editQueued() {
    return editQueuedCommand(this);
  }
  respond(event: NativeSessionEvent, response: NativeSessionResponse) {
    return respondToRequest(this, event, response);
  }
  responseDisabled(event: NativeSessionEvent) {
    return isResponseDisabled(this, event);
  }
  followTimeline(before: number) {
    followTimeline(this, before);
  }
  revealNewRequests(previous: readonly NativeSessionEvent[] | undefined) {
    revealNewRequests(this, previous);
  }
  syncLaunchUrl() {
    syncLaunchUrl(this);
  }
  syncRunProgressObservation() {
    syncRunProgressObservation(this);
  }
  syncTaskProgressObservation() {
    syncTaskProgressObservation(this);
  }
  stopRunProgressObservation() {
    stopRunProgressObservation(this);
  }
  syncCopilotObservation() {
    syncCopilotObservation(this);
  }
  runStripModel() {
    return computeRunStripModel(this);
  }
  cachedAssistantSegments(entry: NativeTimelineEntry) {
    return getCachedAssistantSegments(this, entry);
  }
  resolveSupersededCards(entries: readonly NativeTimelineEntry[]) {
    return computeSupersededCards(this, entries);
  }
  reconcileQueuedCardReceipts(extraReceipts?: readonly NativeCommandReceipt[]) {
    reconcileQueuedCardReceipts(this, extraReceipts);
  }
  recordCardReceipt(cardKey: string, receipt: InteractiveCardReceipt) {
    recordCardReceipt(this, cardKey, receipt);
  }
  handleInteractiveCardSubmit(cardKey: string, detail: NativeInteractiveCardSubmitDetail) {
    return handleInteractiveCardSubmit(this, cardKey, detail);
  }
  handleInteractiveCardDispatch(cardKey: string, params: RunCreateParams) {
    return handleInteractiveCardDispatch(this, cardKey, params);
  }
  toggleInPlace(target: EventTarget | null, collapsing: boolean, toggle: () => void) {
    return toggleInPlace(this, target, collapsing, toggle);
  }
  toggleTurnDiff(sequence: number, path: string) {
    toggleTurnDiff(this, sequence, path);
  }
  handleSelectSlashCommand(spec: NativeSlashCommandSpec) {
    handleSelectSlashCommand(this, spec);
  }
  dispatchCompact() {
    return dispatchCompactPrompt(this);
  }
  startNewSessionHere(session: NativeSessionInfo) {
    startNewSessionHere(this, session);
  }
  renderEntry(
    entry: NativeTimelineEntry,
    session: NativeSessionInfo,
    hidden = false,
    planOpen = true,
    options?: {
      thinkingStreaming?: boolean;
      toolLive?: boolean;
      turnUsage?: NativeTurnUsage;
      supersededCards?: ReadonlySet<number>;
    },
  ) {
    return renderTimelineEntry(this, entry, session, hidden, planOpen, options);
  }
  renderApprovalMode(session?: NativeSessionInfo) {
    return renderApprovalModeControl(this, session);
  }
  renderPlan(entry: NativeTimelineEntry, open: boolean) {
    return renderPlanEntry(this, entry, open);
  }
  override render() {
    return renderNativeSessionView(this);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-session-view': NativeSessionView;
  }
}
