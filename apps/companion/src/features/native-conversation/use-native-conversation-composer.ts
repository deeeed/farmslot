import { type ComponentRef, type RefObject, useCallback, useEffect, useMemo, useRef } from 'react';
import type { TextInput } from 'react-native';

import { type QuickAskContext, resolveQuickAsksForContext } from '@farmslot/protocol';
import {
  normalizePastedText,
  splitPastedDraft,
} from '@farmslot/protocol/native-session-models/composer-extras';
import type { NativeQueuedFollowUp } from '@farmslot/protocol/native-session-models/queued-followups';
import { voiceContextForConversation } from '@farmslot/protocol/voice';

import { triggerImpactLight, triggerSelectionHaptic } from '../../lib/haptics';
import { type NativeComposerState, resolveNativeComposerState } from '../../lib/native-composer';
import {
  isLocalSessionSlashReady,
  matchSessionSlashCommands,
  type NativeSlashCommandSpec,
  resolveCompanionSlashSend,
  selectSessionSlashCommand,
} from '../../lib/native-slash-commands';
import { useFleetStore } from '../../store/fleet';
import { useQuickAsksStore } from '../../store/quick-asks';

import { buildQuickSteerChips, type QuickSteerChip } from './native-quick-steer-model';
import {
  type LocalVoiceDictationController,
  useLocalVoiceDictation,
} from './use-local-voice-dictation';
import type { useNativeConversationController } from './use-native-conversation-controller';
import type { NativeDisplayModeController } from './use-native-display-mode';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface UseNativeConversationComposerOptions {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  selected: boolean;
  cardSessionScope: string;
  displayModeController: NativeDisplayModeController;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
  attachModalOpen: boolean;
  hasUploadingAttachments: boolean;
  voiceTriggerSeq?: number;
  contextFillPercent: number | null;
  quickAskContext: QuickAskContext;
  hideQuickAsks: boolean;
}

export interface NativeConversationComposerModel {
  draftInputRef: RefObject<ComponentRef<typeof TextInput> | null>;
  composerVisible: boolean;
  composerEditable: boolean;
  streaming: boolean;
  composer: NativeComposerState;
  slashMatches: NativeSlashCommandSpec[];
  localSlashReady: boolean;
  quickSteerChips: QuickSteerChip[];
  voiceDictation: LocalVoiceDictationController;
  handleSelectSlashCommand: (spec: NativeSlashCommandSpec) => void;
  handleSend: (delivery?: 'steer') => void;
  handleSelectQuickSteerChip: (chip: QuickSteerChip) => void;
  handleVoiceMicPress: () => void;
  handleVoiceMicLongPress: () => void;
  handleChangeDraft: (value: string) => void;
  handleSelectDraft: (selection: { start: number; end: number }) => void;
  handleBlurDraft: () => void;
  handleRetryOutbox: (commandId: string) => void;
  handleDismissOutbox: (commandId: string) => void;
  handleCancelQueued: (item: NativeQueuedFollowUp) => void;
  handleEditQueued: (
    item: NativeQueuedFollowUp,
    text: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  handleSteerAllQueued: (items: readonly NativeQueuedFollowUp[]) => void;
  handleStop: () => void;
}

function useComposerSlashCommands(params: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  composerVisible: boolean;
  composerEditable: boolean;
  displayModeController: NativeDisplayModeController;
  setSlashNotice: (notice: string) => void;
}) {
  const { vm, actions, composerVisible, composerEditable, displayModeController, setSlashNotice } =
    params;

  const slashMatches = useMemo(
    () =>
      composerVisible && composerEditable ? matchSessionSlashCommands(vm.draft, vm.session) : [],
    [composerVisible, composerEditable, vm.draft, vm.session],
  );
  const localSlashReady = isLocalSessionSlashReady(vm.draft, vm.session);

  const handleSelectSlashCommand = useCallback(
    (spec: NativeSlashCommandSpec) => {
      const action = selectSessionSlashCommand(spec, vm.session);
      if (action.kind === 'set-display-mode') {
        displayModeController.setMode(action.mode);
        actions.setDraft('');
        setSlashNotice(action.notice);
      } else if (action.kind === 'update-draft') {
        actions.setDraft(action.draft);
        setSlashNotice(action.notice ?? '');
      }
    },
    [displayModeController, actions, setSlashNotice, vm.session],
  );

  const handleSend = useCallback(
    (delivery?: 'steer') => {
      const resolved = resolveCompanionSlashSend(vm.draft, vm.session);
      if (resolved.kind === 'set-display-mode') {
        displayModeController.setMode(resolved.mode);
        actions.setDraft('');
        setSlashNotice(resolved.notice);
        return;
      }
      if (resolved.kind === 'update-draft') {
        actions.setDraft(resolved.draft);
        setSlashNotice(resolved.notice ?? '');
        return;
      }
      if (resolved.kind === 'send-prompt' || resolved.kind === 'send-raw') {
        setSlashNotice(
          resolved.kind === 'send-prompt' && resolved.native ? 'Compacting context natively…' : '',
        );
        const text = resolved.kind === 'send-prompt' ? resolved.prompt : resolved.text;
        void actions.send(delivery, text, (raw) => raw);
        return;
      }
      setSlashNotice('');
      void actions.send(delivery);
    },
    [vm.draft, vm.session, displayModeController, actions, setSlashNotice],
  );

  return { slashMatches, localSlashReady, handleSelectSlashCommand, handleSend };
}

function useComposerVoiceControls(params: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  selected: boolean;
  cardSessionScope: string;
  composerVisible: boolean;
  composerEditable: boolean;
  attachModalOpen: boolean;
  hasUploadingAttachments: boolean;
  voiceTriggerSeq?: number;
}) {
  const {
    vm,
    actions,
    selected,
    cardSessionScope,
    composerVisible,
    composerEditable,
    attachModalOpen,
    hasUploadingAttachments,
    voiceTriggerSeq,
  } = params;

  const voiceDictation = useLocalVoiceDictation({
    sessionScope: cardSessionScope,
    editable: composerVisible && composerEditable,
    composerVisible,
    canSendInput: vm.canSendInput,
    hasUploadingAttachments,
    attachModalOpen,
    focused: vm.focused,
    onHoldComposer: actions.holdForVoice,
    onComposerKept: actions.clearHeldDraft,
    voiceContext: () =>
      voiceContextForConversation(vm.session, useFleetStore.getState().fleet?.slots),
  });

  const handleVoiceMicPress = useCallback(() => {
    if (voiceDictation.active) triggerSelectionHaptic();
    else triggerImpactLight();
    voiceDictation.toggleDictation();
  }, [voiceDictation]);

  const handleVoiceMicLongPress = useCallback(() => {
    if (voiceDictation.active || voiceDictation.micButton.disabled) return;
    triggerImpactLight();
    voiceDictation.toggleDictation();
  }, [voiceDictation]);

  const handledVoiceTriggerSeqRef = useRef(0);
  useEffect(() => {
    if (!voiceTriggerSeq || voiceTriggerSeq <= handledVoiceTriggerSeqRef.current) return;
    if (!selected || !composerVisible || !composerEditable) return;
    if (voiceDictation.active) {
      handledVoiceTriggerSeqRef.current = voiceTriggerSeq;
      return;
    }
    if (voiceDictation.micButton.disabled) return;
    handledVoiceTriggerSeqRef.current = voiceTriggerSeq;
    triggerImpactLight();
    voiceDictation.toggleDictation();
  }, [composerEditable, composerVisible, selected, voiceDictation, voiceTriggerSeq]);

  return { voiceDictation, handleVoiceMicPress, handleVoiceMicLongPress };
}

function useComposerQuickSteer(params: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  streaming: boolean;
  composerEditable: boolean;
  voiceActive: boolean;
  contextFillPercent: number | null;
  quickAskContext: QuickAskContext;
  hideQuickAsks: boolean;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
  draftInputRef: RefObject<ComponentRef<typeof TextInput> | null>;
}) {
  const {
    vm,
    actions,
    streaming,
    composerEditable,
    voiceActive,
    contextFillPercent,
    quickAskContext,
    hideQuickAsks,
    slashNotice,
    setSlashNotice,
    draftInputRef,
  } = params;

  const quickAskConfig = useQuickAsksStore((s) => s.config);
  const resolvedQuickAsks = useMemo(
    () => (hideQuickAsks ? [] : resolveQuickAsksForContext(quickAskContext, quickAskConfig)),
    [hideQuickAsks, quickAskConfig, quickAskContext],
  );
  const quickSteerChips = useMemo(
    () =>
      hideQuickAsks
        ? []
        : buildQuickSteerChips({
            streaming,
            hasDraft: vm.draft.trim().length > 0,
            contextFillPercent,
            hasActiveRun: Boolean(vm.runProgress),
            canStop: vm.canStop,
            voiceActive,
            disabled: !composerEditable || !vm.connected,
            quickAsks: resolvedQuickAsks,
          }),
    [
      hideQuickAsks,
      streaming,
      vm.draft,
      contextFillPercent,
      vm.runProgress,
      vm.canStop,
      voiceActive,
      composerEditable,
      vm.connected,
      resolvedQuickAsks,
    ],
  );

  const handleSelectQuickSteerChip = useCallback(
    (chip: QuickSteerChip) => {
      if (chip.action.kind === 'stop') {
        void actions.stop();
        return;
      }
      if (slashNotice) setSlashNotice('');
      if (chip.action.kind === 'send') {
        if (vm.canSendInput && !vm.busy && !streaming) {
          void actions.send(undefined, chip.action.text);
          return;
        }
        actions.setDraft(chip.action.text);
        draftInputRef.current?.focus();
        return;
      }
      actions.setDraft(chip.action.text);
      if (chip.action.focus) draftInputRef.current?.focus();
    },
    [actions, draftInputRef, setSlashNotice, slashNotice, streaming, vm.busy, vm.canSendInput],
  );

  return { quickSteerChips, handleSelectQuickSteerChip };
}

function useComposerDraftCallbacks(
  draft: string,
  actions: Controller['actions'],
  slashNotice: string,
  setSlashNotice: (notice: string) => void,
) {
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const selectionRef = useRef<{ start: number; end: number }>(undefined);
  const handleSelectDraft = useCallback((selection: { start: number; end: number }) => {
    selectionRef.current = selection;
  }, []);
  const handleChangeDraft = useCallback(
    (value: string) => {
      if (slashNotice) setSlashNotice('');
      // The text field reports no paste, only its new value.
      const pasted = splitPastedDraft(draftRef.current, value, selectionRef.current);
      if (pasted) actions.collapsePaste(normalizePastedText(pasted.paste), pasted.draft);
      else actions.setDraft(value);
    },
    [actions, setSlashNotice, slashNotice],
  );
  const handleBlurDraft = useCallback(() => void actions.saveDraft(), [actions]);
  const handleRetryOutbox = useCallback(
    (commandId: string) => void actions.retry(commandId),
    [actions],
  );
  const handleDismissOutbox = useCallback(
    (commandId: string) => void actions.dismiss(commandId),
    [actions],
  );
  const handleCancelQueued = useCallback(
    (item: NativeQueuedFollowUp) => void actions.cancelQueued(item.commandId),
    [actions],
  );
  const handleEditQueued = useCallback(
    (item: NativeQueuedFollowUp, text: string) => actions.editQueued(item.commandId, text),
    [actions],
  );
  const handleSteerAllQueued = useCallback(
    (items: readonly NativeQueuedFollowUp[]) =>
      void actions.steerAllQueued(items.map((entry) => entry.commandId)),
    [actions],
  );
  const handleStop = useCallback(() => void actions.stop(), [actions]);
  return {
    handleChangeDraft,
    handleSelectDraft,
    handleBlurDraft,
    handleRetryOutbox,
    handleDismissOutbox,
    handleCancelQueued,
    handleEditQueued,
    handleSteerAllQueued,
    handleStop,
  };
}

/**
 * Owns active composer state: slash command autocomplete/dispatch, local voice dictation
 * lifecycle (always mounted so hidden/resumable transitions cleanly cancel dictation),
 * contextual quick-steer chips, and draft input callbacks.
 */
export function useNativeConversationComposer(
  options: UseNativeConversationComposerOptions,
): NativeConversationComposerModel {
  const { vm, actions, selected, slashNotice, setSlashNotice } = options;
  const draftInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const composerVisible = selected && !vm.resume.available;
  const composerEditable = vm.writable && !vm.busy;
  const streaming = vm.session?.state === 'running';

  const slash = useComposerSlashCommands({
    vm,
    actions,
    composerVisible,
    composerEditable,
    displayModeController: options.displayModeController,
    setSlashNotice,
  });

  const voice = useComposerVoiceControls({
    vm,
    actions,
    selected,
    cardSessionScope: options.cardSessionScope,
    composerVisible,
    composerEditable,
    attachModalOpen: options.attachModalOpen,
    hasUploadingAttachments: options.hasUploadingAttachments,
    voiceTriggerSeq: options.voiceTriggerSeq,
  });

  const quickSteer = useComposerQuickSteer({
    vm,
    actions,
    streaming,
    composerEditable,
    voiceActive: voice.voiceDictation.active,
    contextFillPercent: options.contextFillPercent,
    quickAskContext: options.quickAskContext,
    hideQuickAsks: options.hideQuickAsks,
    slashNotice,
    setSlashNotice,
    draftInputRef,
  });

  const composer = useMemo(
    () =>
      resolveNativeComposerState({
        sessionState: vm.session?.state,
        draft: vm.draft,
        hasAttachments: (vm.attachments?.length ?? 0) + vm.pastes.length > 0,
        canSend: vm.canSend,
        canSteer: vm.canSteer,
        canStop: vm.canStop,
        steerable: vm.steerable,
        nativeSteer: Boolean(vm.session?.capabilities.steer),
        interruptible: Boolean(vm.session?.capabilities.interrupt),
        sendLabel: vm.sendLabel,
      }),
    [
      vm.session?.state,
      vm.session?.capabilities.steer,
      vm.session?.capabilities.interrupt,
      vm.draft,
      vm.attachments?.length,
      vm.pastes.length,
      vm.canSend,
      vm.canSteer,
      vm.canStop,
      vm.steerable,
      vm.sendLabel,
    ],
  );

  const draftCallbacks = useComposerDraftCallbacks(vm.draft, actions, slashNotice, setSlashNotice);

  useEffect(() => {
    if (vm.reply) draftInputRef.current?.focus();
  }, [vm.reply]);

  return useMemo(
    () => ({
      draftInputRef,
      composerVisible,
      composerEditable,
      streaming,
      composer,
      ...slash,
      ...quickSteer,
      ...voice,
      ...draftCallbacks,
    }),
    [
      composerVisible,
      composerEditable,
      streaming,
      composer,
      slash.slashMatches,
      slash.localSlashReady,
      slash.handleSelectSlashCommand,
      slash.handleSend,
      quickSteer.quickSteerChips,
      quickSteer.handleSelectQuickSteerChip,
      voice.voiceDictation,
      voice.handleVoiceMicPress,
      voice.handleVoiceMicLongPress,
      draftCallbacks.handleChangeDraft,
      draftCallbacks.handleSelectDraft,
      draftCallbacks.handleBlurDraft,
      draftCallbacks.handleRetryOutbox,
      draftCallbacks.handleDismissOutbox,
      draftCallbacks.handleCancelQueued,
      draftCallbacks.handleEditQueued,
      draftCallbacks.handleSteerAllQueued,
      draftCallbacks.handleStop,
    ],
  );
}
