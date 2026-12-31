import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { type RecordingConfig, useAudioRecorder } from '@siteed/audio-studio';
import { ChatRecordWidget, SPEECH_AMPLITUDE_RANGE, type WaveformPoint } from '@siteed/audio-ui';
import * as Haptics from 'expo-haptics';
import { useFocusEffect, useIsFocused, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  type CopilotFormatInstructionResult,
  formatTerminalQuickAskPrompt,
  Methods,
  type SlotAgentTargetParams,
  type TerminalData,
  type TerminalWorkerSnapshotResult,
  type TmuxWorkerListResult,
  type TmuxWorkerRef,
  type TmuxWorkerSummary,
  viewChoiceField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { type OperatorMessageInput, operatorMessageInput } from '@farmslot/review-dispatch';

import { TerminalControlKeyBar } from '../../components/TerminalControlKeyBar';
import {
  TerminalInputLine,
  type TerminalInputLineHandle,
} from '../../components/TerminalInputLine';
import { TerminalOrientationButton } from '../../components/TerminalOrientationButton';
import { useViewChoice, useViewToggle } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { ensureMicrophonePermission } from '../../lib/audio-permissions';
import { showConfirm } from '../../lib/feedback';
import { usePersistentFlag } from '../../lib/held-connection';
import { quickVoiceInstruction, quickVoiceWorkerKey } from '../../lib/quick-actions';
import { getResourceCache } from '../../lib/resource-cache';
import { savedForDisplay, visibleReadError } from '../../lib/resource-read-status';
import {
  isKeysRetryingNotice,
  keysRetryingNotice,
  TerminalInputCancelledError,
  withoutKeysRetryingNotice,
} from '../../lib/terminal-input-queue';
import { useTerminalOrientationControls } from '../../lib/terminal-orientation';
import {
  createTerminalRemoteScrollQueue,
  sendTerminalScrollRequest,
  type TerminalRemoteScrollEvent,
  type TerminalRemoteScrollQueue,
} from '../../lib/terminal-scroll';
import { terminalTailLinesFromText, trimTrailingTerminalBlankLines } from '../../lib/terminal-tail';
import { terminalTextRequest } from '../../lib/terminal-text-request';
import { colors, spacing } from '../../lib/theme';
import { inventoryLacksPane } from '../../lib/tmux-workers';
import {
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getVoiceAsrModelState,
  getVoiceCopilotAvailability,
  resolveVoiceAsrModelPreference,
  VOICE_MODEL_STORAGE_KEY,
  type VoiceAsrModelState,
  type VoiceCopilotStatus,
} from '../../lib/voice-copilot';
import {
  buildPersistedVoiceDraft,
  parsePersistedVoiceDraft,
  voiceDraftPane,
  voiceDraftStorageKey,
} from '../../lib/voice-draft-storage';
import {
  buildWorkerVoiceFormatRequest,
  workerVoiceInstructionInput,
} from '../../lib/worker-voice-nudge';
import { useConnectionStore } from '../../store/connection';
import { heldConnectionCurrent, useHeldConnection } from '../../store/held-connection';
import { TMUX_PREFIX_BYTES, useTerminalPrefsStore } from '../../store/terminal-prefs';
import {
  useQuickActionVoiceTarget,
  useSharedViewSelection,
} from '../quick-actions/QuickActionsProvider';
import { useQuickActionComposerInset } from '../quick-actions/use-quick-action-composer-inset';
import { VoiceClipList } from '../voice-clips/components/VoiceClipList';

import {
  TerminalModeToggle,
  type TerminalSize,
  type TerminalViewMode,
  TerminalViewSurface,
  type XtermTerminalViewHandle,
} from './components/terminal-history-viewer';
import { TerminalQuickAsksBar } from './components/TerminalQuickAsksBar';
import { WindowPickerModal, WorkerTmuxShortcutPanel } from './components/worker-terminal-panels';
import { workerTerminalStyles as styles } from './styles/worker-terminal.styles';
import { buildTerminalVoiceWaveform } from './terminal-voice-waveform';
import { useTerminalTailLines } from './use-terminal-tail-lines';
import { type TerminalVoiceDraft, useTerminalVoiceClips } from './use-terminal-voice-clips';
import { useTerminalVoiceRuntime } from './use-terminal-voice-runtime';
import { useWorkerTerminalInput } from './use-worker-terminal-input';

const TERMINAL_DATA_EVENT = 'terminal.data';
const TERMINAL_TAIL_MAX_CHARS = 20_000;
const TERMINAL_WORKER_SNAPSHOT_LINES = 1000;
const VOICE_RECORDING_CONFIG: RecordingConfig = {
  sampleRate: 16000,
  channels: 1,
  encoding: 'pcm_16bit',
  intervalAnalysis: 100,
  segmentDurationMs: 100,
  keepAwake: false,
  showNotification: false,
  enableProcessing: true,
  keepFullAnalysis: false,
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatVoiceElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function LazyWindowPickerModal(props: React.ComponentProps<typeof WindowPickerModal>) {
  return props.visible ? <WindowPickerModal {...props} /> : null;
}

/** What a slot or run link reads back from the pane in development proofs. */
export interface TerminalPaneProof {
  stream: 'connecting' | 'live';
  inputs: number;
  subscriptionStarts: number;
  error: string | null;
  readOnlyReason: string | null;
  readText: () => string;
  /** The unsent draft in the composer. */
  draft: string;
  /** How each Send went out: the runner's `terminal.send`, or typed into the pane. */
  sends: Array<'terminal.send' | 'terminal.worker.input'>;
}

/**
 * The one terminal: Terminals opens it on a pane, and every slot, run or decision link opens it
 * on the pane it resolves to. Typing always writes to the pane; Send from a slot or run link
 * goes through the runner's own submission, which a PR-completion run records as an instruction.
 */
export function TerminalPane({
  worker,
  title: titleText,
  slotTarget = null,
  embedded = false,
  suppressSharedViewSelection = false,
  initialDraft = '',
  unavailableReason,
  proof,
}: {
  worker: TmuxWorkerRef | null;
  title?: string;
  slotTarget?: SlotAgentTargetParams | null;
  /** Inside the slot workspace tabs, which own back navigation and the top inset. */
  embedded?: boolean;
  suppressSharedViewSelection?: boolean;
  initialDraft?: string;
  /** Why there is no pane yet, in a few words. */
  unavailableReason?: string;
  proof?: MutableRefObject<TerminalPaneProof>;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const draftParam = initialDraft.trim();
  const focused = useIsFocused();
  const client = useConnectionStore((s) => s.client);
  const status = useConnectionStore((s) => s.status);
  const terminalRef = useRef<XtermTerminalViewHandle>(null);
  const voiceRecorder = useAudioRecorder();
  const [error, setError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceCopilotStatus>('idle');
  const [voiceMessage, setVoiceMessage] = useState(getVoiceCopilotAvailability().message);
  const [voiceTranscript, setVoiceTranscript] = useState(draftParam);
  const [voiceDraft, setVoiceDraft] = useState('');
  const [voiceContext, setVoiceContext] = useState('');
  const [voiceWarning, setVoiceWarning] = useState<string | null>(null);
  const [voiceModelState, setVoiceModelState] = useState<VoiceAsrModelState | null>(null);
  const [selectedVoiceModelId, setSelectedVoiceModelId] = useState(getPreferredVoiceAsrModelId);
  const { ready: voiceRuntimeReady, showModelWarning } = useTerminalVoiceRuntime(
    selectedVoiceModelId,
    setVoiceWarning,
    setVoiceMessage,
  );
  const [isPreparingVoiceRecorder, setIsPreparingVoiceRecorder] = useState(false);
  const [isFormattingVoice, setIsFormattingVoice] = useState(false);
  const [voiceComposerOpen, setVoiceComposerOpen] = useState(Boolean(draftParam));
  const [voicePanelWidth, setVoicePanelWidth] = useState(0);
  const [terminalFullscreen, setTerminalFullscreen] = useViewToggle('terminal-fullscreen');
  const [showTmuxShortcuts, setShowTmuxShortcuts] = useViewToggle('tmux-shortcuts');
  const [terminalViewMode, setTerminalViewMode] = useViewChoice(
    viewChoiceField<TerminalViewMode>('terminalView', 'tmux', ['tmux', 'history']),
  );
  const {
    lines,
    tailTextRef: terminalTailTextRef,
    appendChunk: appendTerminalTail,
    resetLines: resetTerminalLines,
  } = useTerminalTailLines(
    terminalViewMode === 'history',
    TERMINAL_TAIL_MAX_CHARS,
    TERMINAL_WORKER_SNAPSHOT_LINES,
  );
  const [windowPickerOpen, setWindowPickerOpen] = useState(false);
  const [windowPickerPanes, setWindowPickerPanes] = useState<TmuxWorkerSummary[]>([]);
  const [windowPickerError, setWindowPickerError] = useState<string | null>(null);
  const [windowPickerLoading, setWindowPickerLoading] = useState(false);
  const terminalDirectInput = useTerminalPrefsStore((s) => s.terminalDirectInput);
  const setTerminalDirectInput = useTerminalPrefsStore((s) => s.setTerminalDirectInput);
  const inputLineRef = useRef<TerminalInputLineHandle>(null);
  const tmuxPrefixOption = useTerminalPrefsStore((s) => s.tmuxPrefix);
  const tmuxPrefix = TMUX_PREFIX_BYTES[tmuxPrefixOption];
  const orientationControls = useTerminalOrientationControls(terminalFullscreen);

  const title = titleText || worker?.target || 'Terminal';
  const workerSubtitle = worker
    ? `${worker.nodeId} · ${worker.session}:${worker.windowName ?? worker.window ?? '0'}.${worker.pane ?? '0'}`
    : (unavailableReason ?? 'Missing worker target');
  // Connected, or within a short reconnect: the pane stays usable and keys queue.
  const heldConnected = useHeldConnection();
  const connectionReady = heldConnected && Boolean(client);
  const workerQuery = useMemo(
    () =>
      worker
        ? resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, { machine: worker.nodeId })
        : undefined,
    [worker?.nodeId],
  );
  const inventory = useResourceQuery(focused ? workerQuery : undefined);
  // Keys need only the pane from the route; the gateway refuses input for a pane that is gone.
  // The inventory can be slow (its read times out under load and is not saved), so it never
  // holds keys back: it only stops them once it positively no longer lists this pane.
  const paneGone = worker ? inventoryLacksPane(inventory.data, worker) : false;
  const paneGoneMessage = worker
    ? `${worker.nodeId} no longer lists this pane (${worker.target}). Go back and choose it again.`
    : '';
  const workerReady = connectionReady && Boolean(worker) && !paneGone;
  const inventorySaved = savedForDisplay(inventory, heldConnected);
  // A read that keeps failing with nothing held is mentioned only past the shared grace.
  const inventoryFailing = usePersistentFlag(
    Boolean(inventory.error) && inventory.data === undefined,
  );
  const inventoryError =
    inventory.data !== undefined
      ? visibleReadError(inventory, inventorySaved)
      : inventoryFailing
        ? inventory.error
        : undefined;
  const requireWorkerInventory = useCallback(() => {
    if (
      !focused ||
      !worker ||
      !client ||
      client !== useConnectionStore.getState().client ||
      !heldConnectionCurrent()
    )
      throw new Error('Not connected to the gateway.');
    const current = workerQuery ? getResourceCache()?.read(workerQuery) : undefined;
    if (inventoryLacksPane(current?.data, worker))
      throw new Error(
        `${worker.nodeId} no longer lists this pane (${worker.target}). Go back and choose it again.`,
      );
    return current?.data;
  }, [client, workerQuery, worker, focused]);
  const hasVoiceDraft = voiceDraft.trim().length > 0;
  const voiceEditableInstruction = hasVoiceDraft ? voiceDraft : voiceTranscript;
  const hasVoiceEditableInstruction = voiceEditableInstruction.trim().length > 0;
  const voiceModelNeedsSetup = Boolean(voiceModelState && voiceModelState.status !== 'ready');
  const voiceRuntimePending = voiceRuntimeReady === null;
  const voiceBusy = isPreparingVoiceRecorder || voiceStatus === 'transcribing' || isFormattingVoice;
  const voiceInputLocked = voiceStatus === 'transcribing' || isFormattingVoice;
  const draftPane = worker ? voiceDraftPane(worker) : '';
  const [draftHydratedPane, setDraftHydratedPane] = useState('');
  const showVoiceDraft = useCallback((next: TerminalVoiceDraft) => {
    setVoiceTranscript(next.transcript);
    setVoiceDraft(next.draft);
    setVoiceComposerOpen(true);
  }, []);
  const {
    cells: voiceClipCells,
    openRecording,
    finishRecording,
  } = useTerminalVoiceClips({
    pane: draftPane,
    recorder: voiceRecorder,
    modelId: selectedVoiceModelId,
    hydratedPane: draftHydratedPane,
    draftBusy: [isSending, isFormattingVoice, isPreparingVoiceRecorder],
    current: { transcript: voiceTranscript, draft: voiceDraft },
    onDraft: showVoiceDraft,
  });
  const showVoiceComposer =
    voiceClipCells.clips.length > 0 ||
    voiceComposerOpen ||
    voiceStatus !== 'idle' ||
    hasVoiceEditableInstruction ||
    voiceBusy;
  const onVoiceComposerLayout = useQuickActionComposerInset(showVoiceComposer);
  const voiceWidgetWidth = Math.max(1, voicePanelWidth - spacing.md * 2);
  const voiceWaveform = useMemo<WaveformPoint[]>(
    () => buildTerminalVoiceWaveform(voiceRecorder.analysisData?.dataPoints),
    [voiceRecorder.analysisData?.dataPoints],
  );

  // A request the dropped socket rejected belongs to the outage: quiet within the reconnect
  // grace, and the terminal's own status past it. Only a failure on a live socket shows here.
  const requestFailed = useCallback(
    (err: unknown) => {
      if (client?.connectionState === 'connected') setError(getErrorMessage(err));
    },
    [client],
  );

  const loadSnapshot = useCallback(async () => {
    if (!client || status !== 'connected' || !worker) return;
    try {
      const result = await client.request<TerminalWorkerSnapshotResult>(
        Methods.TERMINAL_WORKER_SNAPSHOT,
        { worker, lines: TERMINAL_WORKER_SNAPSHOT_LINES },
        10_000,
      );
      const visibleLines = trimTrailingTerminalBlankLines(result.lines);
      const text = visibleLines.join('\r\n');
      resetTerminalLines(visibleLines);
      terminalRef.current?.reset(text);
      setError((prev) => (prev === null ? prev : null));
    } catch (err) {
      requestFailed(err);
    }
  }, [client, requestFailed, resetTerminalLines, status, worker]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  // The gateway repaints the whole screen for a viewer that subscribes again. Unlike a snapshot,
  // the repaint is part of the stream, so it cannot overwrite newer output.
  const [streamStarts, restartStream] = useReducer((starts: number) => starts + 1, 0);
  useEffect(() => {
    if (!client || status !== 'connected' || !worker) return;
    let mounted = true;
    if (proof) {
      proof.current.subscriptionStarts++;
      proof.current.stream = 'connecting';
    }
    const matches = (data: TerminalData) =>
      data.worker?.nodeId === worker.nodeId && data.worker?.target === worker.target;
    const unsub = client.subscribe(TERMINAL_DATA_EVENT, (payload) => {
      const data = payload as TerminalData;
      if (!mounted || !matches(data)) return;
      terminalRef.current?.write(data.data);
      appendTerminalTail(data.data);
      setError((prev) => (prev === null ? prev : null));
    });
    client
      .request(Methods.TERMINAL_WORKER_SUBSCRIBE, { worker }, 10_000)
      .then(() => {
        if (mounted && proof) proof.current.stream = 'live';
        setError(null);
      })
      .catch(requestFailed);
    return () => {
      mounted = false;
      if (proof) proof.current.stream = 'connecting';
      unsub();
      client.request(Methods.TERMINAL_WORKER_UNSUBSCRIBE, { worker }, 5_000).catch((err: Error) => {
        // Unsubscribe can race with tmux pane teardown; after unmount there is no visible
        // worker terminal state to update, and socket cleanup releases handlers too.
        console.warn(`[terminal-worker] unsubscribe failed for ${worker.target}: ${err.message}`);
      });
    };
  }, [appendTerminalTail, client, proof, requestFailed, status, streamStarts, worker]);

  useFocusEffect(
    useCallback(() => {
      let disposed = false;
      const refreshFocusedVoiceConfiguration = async () => {
        try {
          const configuredModelId = getConfiguredSherpaAsrModelId();
          const storedModelId = await AsyncStorage.getItem(VOICE_MODEL_STORAGE_KEY);
          const preference = resolveVoiceAsrModelPreference({
            configuredModelId,
            storedModelId,
            currentModelId: selectedVoiceModelId,
          });
          if (preference.shouldRemoveStoredPreference) {
            await AsyncStorage.removeItem(VOICE_MODEL_STORAGE_KEY);
            if (!disposed) setVoiceWarning(preference.message);
          }
          const state = await getVoiceAsrModelState(preference.modelId);
          if (disposed) return;
          setSelectedVoiceModelId(preference.modelId);
          setVoiceModelState(state);
        } catch (err) {
          if (!disposed)
            setVoiceWarning(`Failed to refresh voice ASR configuration: ${getErrorMessage(err)}`);
        }
      };
      void refreshFocusedVoiceConfiguration();
      return () => {
        disposed = true;
      };
    }, [selectedVoiceModelId]),
  );

  // While the connection is down the screen's own status says so: no keys-waiting notice too.
  const visibleError = status === 'connected' ? error : withoutKeysRetryingNotice(error);
  const workerInput = useWorkerTerminalInput(client, worker, {
    onRetry: (failure, attempt) =>
      setError((current) => keysRetryingNotice(failure, attempt) ?? current),
  });
  const writeWorkerInput = workerInput.write;
  const sendInput = useCallback(
    (data: string) => {
      if (!client || !worker) return;
      try {
        requireWorkerInventory();
      } catch (error) {
        setError(getErrorMessage(error));
        return;
      }
      if (proof) proof.current.inputs++;
      writeWorkerInput(data).then(
        () => setError(withoutKeysRetryingNotice),
        (err: unknown) => {
          if (err instanceof TerminalInputCancelledError) return;
          // Keys that failed for good never reached the pane as typed: the line starts over.
          inputLineRef.current?.reset();
          setError(getErrorMessage(err));
        },
      );
    },
    [client, proof, worker, requireWorkerInventory, writeWorkerInput],
  );

  // A key from the key bar or tmux shortcuts changes the pane's line, so the input line starts over.
  const sendKey = useCallback(
    (data: string) => {
      inputLineRef.current?.reset();
      sendInput(data);
    },
    [sendInput],
  );

  const sendQuickAsk = useCallback(
    (prompt: string) => {
      const singleLine = formatTerminalQuickAskPrompt(prompt);
      if (!singleLine || !client || !worker) return;
      try {
        requireWorkerInventory();
      } catch (err) {
        setError(getErrorMessage(err));
        return;
      }
      if (slotTarget) {
        const message = operatorMessageInput(singleLine);
        const request = terminalTextRequest(slotTarget, message);
        client
          .request(request.method, request.params, undefined, {
            onSent: () => inputLineRef.current?.reset(),
          })
          .then(
            () => {
              proof?.current.sends.push('terminal.send');
              setError(withoutKeysRetryingNotice);
            },
            (err: unknown) => {
              if (!(err instanceof TerminalInputCancelledError)) {
                setError(getErrorMessage(err));
              }
            },
          );
        return;
      }
      const data = workerVoiceInstructionInput(singleLine);
      if (!data) return;
      sendKey(data);
    },
    [client, proof, requireWorkerInventory, sendKey, slotTarget, worker],
  );

  const openQuickAsksSettings = useCallback(() => {
    router.push({ pathname: '/(tabs)/settings', params: { sheet: 'quick-asks' } });
  }, [router]);
  const handleControlKeyPress = useCallback(
    (control: { data: string }) => sendKey(control.data),
    [sendKey],
  );
  const handleToggleDirectInput = useCallback(
    () => setTerminalDirectInput(!useTerminalPrefsStore.getState().terminalDirectInput),
    [setTerminalDirectInput],
  );
  const handleCloseWindowPicker = useCallback(() => setWindowPickerOpen(false), []);

  const openWindowPicker = useCallback(async () => {
    if (!client || !worker) return;
    setWindowPickerOpen(true);
    setWindowPickerLoading(true);
    setWindowPickerError(null);
    try {
      const result = requireWorkerInventory();
      if (!result) {
        setWindowPickerError('The window list is still loading. Try again in a moment.');
        setWindowPickerPanes([]);
        return;
      }
      const node = result.nodes.find((entry) => entry.nodeId === worker.nodeId);
      const panes = node?.ok
        ? node.workers.filter((pane) => pane.ref.session === worker.session)
        : [];
      setWindowPickerPanes(panes);
      if (!node?.ok) {
        setWindowPickerError(node?.error ?? 'Node returned no tmux data.');
      } else if (panes.length === 0) {
        setWindowPickerError('No windows found for this session.');
      }
    } catch (err) {
      setWindowPickerError(err instanceof Error ? err.message : String(err));
      setWindowPickerPanes([]);
    } finally {
      setWindowPickerLoading(false);
    }
  }, [client, worker, requireWorkerInventory]);

  useEffect(() => {
    if (!windowPickerOpen || !worker) return;
    if (!workerReady || !inventory.data) {
      setWindowPickerPanes([]);
      setWindowPickerError(
        paneGone
          ? paneGoneMessage
          : !connectionReady
            ? 'Offline'
            : (inventoryError?.message ??
              'The window list is still loading. Try again in a moment.'),
      );
      return;
    }
    const panes =
      inventory.data.nodes
        .find((node) => node.nodeId === worker.nodeId)
        ?.workers.filter((pane) => pane.ref.session === worker.session) ?? [];
    setWindowPickerPanes(panes);
    setWindowPickerError(panes.length ? null : 'No windows found for this session.');
  }, [
    windowPickerOpen,
    worker,
    workerReady,
    inventory,
    inventoryError,
    paneGone,
    paneGoneMessage,
    connectionReady,
  ]);

  const selectWindow = useCallback(
    (windowIndex: string) => {
      // tmux `prefix + <0-9>` selects window N. Multi-digit indexes fall back
      // to `prefix + '` which prompts tmux for a window number, terminated by
      // Enter — keeps the picker working on sessions with >9 windows.
      const trimmed = windowIndex.trim();
      const data =
        trimmed.length === 1 && /^[0-9]$/u.test(trimmed)
          ? `${tmuxPrefix}${trimmed}`
          : `${tmuxPrefix}'${trimmed}\r`;
      sendInput(data);
      setWindowPickerOpen(false);
    },
    [sendInput, tmuxPrefix],
  );

  // A retried Send keeps its operator message, so the runner can tell it from a new one.
  const pendingOperatorMessage = useRef<OperatorMessageInput | null>(null);
  const sendReviewedVoiceInstruction = useCallback(async (): Promise<boolean> => {
    const instruction = quickVoiceInstruction(voiceContext, voiceEditableInstruction);
    const data = workerVoiceInstructionInput(instruction);
    if (!data || !client || !worker || isSending) return false;
    setIsSending(true);
    try {
      requireWorkerInventory();
      if (slotTarget) {
        const text = instruction.trim();
        const message =
          pendingOperatorMessage.current?.text === text
            ? pendingOperatorMessage.current
            : operatorMessageInput(text);
        pendingOperatorMessage.current = message;
        const request = terminalTextRequest(slotTarget, message);
        await client.request(request.method, request.params, undefined, {
          onSent: () => inputLineRef.current?.reset(),
        });
        if (pendingOperatorMessage.current === message) pendingOperatorMessage.current = null;
        proof?.current.sends.push('terminal.send');
      } else {
        const sending = writeWorkerInput(data);
        // The instruction ends the pane's line with Enter, so the input line starts over as
        // soon as it is queued; keys typed while it is on its way belong to the next line.
        inputLineRef.current?.reset();
        await sending;
        proof?.current.sends.push('terminal.worker.input');
      }
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setVoiceStatus('idle');
      setVoiceMessage('Instruction sent. Tap mic for the next worker nudge.');
      setVoiceContext('');
      setVoiceTranscript('');
      setVoiceDraft('');
      setVoiceWarning(null);
      setVoiceComposerOpen(false);
      return true;
    } catch (err) {
      if (!(err instanceof TerminalInputCancelledError))
        setVoiceWarning(`Send failed: ${getErrorMessage(err)}`);
      return false;
    } finally {
      setIsSending(false);
    }
  }, [
    client,
    isSending,
    proof,
    slotTarget,
    voiceContext,
    voiceEditableInstruction,
    worker,
    requireWorkerInventory,
    writeWorkerInput,
  ]);

  const pendingSize = useRef<TerminalSize | null>(null);
  const resize = useCallback(
    (size: TerminalSize) => {
      if (!client || !worker) return;
      try {
        requireWorkerInventory();
      } catch {
        // Nobody pressed anything: send it again once the pane is usable, without an error.
        pendingSize.current = size;
        return;
      }
      pendingSize.current = null;
      client
        .request(
          Methods.TERMINAL_WORKER_RESIZE,
          { worker, cols: size.cols, rows: size.rows },
          10_000,
        )
        .catch(requestFailed);
    },
    [client, worker, requireWorkerInventory, requestFailed],
  );

  useEffect(() => {
    if (workerReady && pendingSize.current) resize(pendingSize.current);
  }, [workerReady, resize]);

  const remoteScrollQueueRef = useRef<TerminalRemoteScrollQueue | null>(null);
  useEffect(() => {
    if (!client || status !== 'connected' || (!worker && !slotTarget)) {
      remoteScrollQueueRef.current?.dispose();
      remoteScrollQueueRef.current = null;
      return;
    }
    const queue = createTerminalRemoteScrollQueue(
      async (event) => {
        if (worker) {
          try {
            requireWorkerInventory();
          } catch {
            return;
          }
        }
        await sendTerminalScrollRequest(client, { worker, slotTarget }, event);
      },
      { onError: requestFailed },
    );
    remoteScrollQueueRef.current = queue;
    return () => {
      queue.dispose();
      if (remoteScrollQueueRef.current === queue) remoteScrollQueueRef.current = null;
    };
  }, [client, requestFailed, requireWorkerInventory, slotTarget, status, worker]);

  const handleRemoteScroll = useCallback((event: TerminalRemoteScrollEvent) => {
    remoteScrollQueueRef.current?.enqueue(event);
  }, []);

  const promptOpenMicrophoneSettings = useCallback((message: string) => {
    showConfirm('Microphone required', message, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Open Settings',
        onPress: () => {
          void Linking.openSettings();
        },
      },
    ]);
  }, []);

  const openVoiceSettings = useCallback(() => router.push('/settings'), [router]);

  const startVoiceRecording = useCallback(async () => {
    if (isPreparingVoiceRecorder) return;
    setVoiceComposerOpen(true);
    if (voiceRuntimeReady !== true || voiceModelNeedsSetup) {
      setVoiceStatus('idle');
      showModelWarning(
        voiceRuntimePending
          ? 'Waiting for voice runtime check. You can type the nudge now.'
          : voiceModelNeedsSetup
            ? 'Download a transcription model in Settings, or type the nudge now.'
            : 'Voice runtime is unavailable. Rebuild the development app or type the nudge now.',
      );
      return;
    }
    setIsPreparingVoiceRecorder(true);
    setVoiceWarning(null);
    try {
      setVoiceMessage('Preparing microphone access…');
      const permissionGate = await ensureMicrophonePermission();
      if (!permissionGate.granted) {
        setVoiceStatus('error');
        setVoiceMessage(permissionGate.message);
        setVoiceWarning(permissionGate.message);
        if (permissionGate.blocked) promptOpenMicrophoneSettings(permissionGate.message);
        return;
      }
      // What is in the field already stays: the new words join it.
      await openRecording(async (filename) => {
        const config = { ...VOICE_RECORDING_CONFIG, filename };
        await voiceRecorder.prepareRecording(config);
        setVoiceMessage('Recording worker nudge. Tap stop when finished.');
        return voiceRecorder.startRecording(config);
      });
      setVoiceStatus('recording');
    } catch (err) {
      setVoiceStatus('error');
      setVoiceMessage(`Recording failed: ${getErrorMessage(err)}`);
      setVoiceWarning(`Check microphone permission. ${getErrorMessage(err)}`);
    } finally {
      setIsPreparingVoiceRecorder(false);
    }
  }, [
    isPreparingVoiceRecorder,
    promptOpenMicrophoneSettings,
    openRecording,
    showModelWarning,
    voiceModelNeedsSetup,
    voiceRecorder,
    voiceRuntimePending,
    voiceRuntimeReady,
  ]);

  const stopVoiceRecording = useCallback(async () => {
    setVoiceStatus('transcribing');
    setVoiceWarning(null);
    try {
      await finishRecording();
      setVoiceStatus('idle');
    } catch (err) {
      setVoiceStatus('error');
      setVoiceWarning(`Recording failed: ${getErrorMessage(err)}`);
    }
  }, [finishRecording]);

  const formatVoiceDraft = useCallback(async () => {
    const transcript = voiceEditableInstruction.trim();
    if (!transcript || !client || !worker || status !== 'connected' || isFormattingVoice) return;
    setIsFormattingVoice(true);
    setVoiceWarning(null);
    setVoiceMessage('Formatting through gateway intelligence. Review before sending.');
    try {
      const result = await client.request<CopilotFormatInstructionResult>(
        Methods.COPILOT_FORMAT_INSTRUCTION,
        buildWorkerVoiceFormatRequest({
          transcript,
          worker,
          terminalTail: terminalTailLinesFromText(terminalTailTextRef.current, 20),
        }),
        30_000,
      );
      const draft = result.draftText?.trim();
      if (!draft) {
        setVoiceWarning('copilot.formatInstruction returned no draft text.');
        return;
      }
      setVoiceDraft(draft);
      setVoiceStatus('transcript_ready');
      setVoiceMessage('Draft formatted. Review, edit, then tap Send.');
      setVoiceWarning(result.warnings?.filter(Boolean).join(' ') || null);
    } catch (err) {
      setVoiceWarning(`Format failed via copilot.formatInstruction: ${getErrorMessage(err)}`);
    } finally {
      setIsFormattingVoice(false);
    }
  }, [client, isFormattingVoice, status, voiceEditableInstruction, worker]);

  const handleVoicePress = useCallback(() => {
    if (voiceStatus === 'recording') {
      void stopVoiceRecording();
      return;
    }
    if (voiceBusy) return;
    void startVoiceRecording();
  }, [startVoiceRecording, stopVoiceRecording, voiceBusy, voiceStatus]);

  const quickVoiceKey = worker ? quickVoiceWorkerKey(worker) : '';
  useSharedViewSelection(
    useMemo(
      () =>
        suppressSharedViewSelection
          ? null
          : {
              pathname: '/terminal/worker',
              params: {},
              workerSelection: worker ?? undefined,
            },
      [suppressSharedViewSelection, worker],
    ),
  );
  useEffect(() => {
    setVoiceContext('');
  }, [quickVoiceKey]);
  const invokeQuickVoice = useCallback(
    (context?: string) => {
      if (context !== undefined) setVoiceContext(context);
      handleVoicePress();
    },
    [handleVoicePress],
  );
  useQuickActionVoiceTarget(
    quickVoiceKey,
    invokeQuickVoice,
    workerReady && !voiceRuntimePending && !voiceBusy,
    Boolean(worker),
  );

  // A draft handed over by a link (Copilot voice) fills the composer, also on a pane already open.
  useEffect(() => {
    if (!draftParam) return;
    setVoiceTranscript(draftParam);
    setVoiceDraft('');
    setVoiceComposerOpen(true);
  }, [draftParam]);

  // An unsent draft stays with its pane across restarts, whichever link opened the pane.
  useEffect(() => {
    if (!draftPane) return;
    let disposed = false;
    AsyncStorage.getItem(voiceDraftStorageKey(draftPane))
      .then((raw) => {
        if (disposed) return;
        const persisted = draftParam ? null : parsePersistedVoiceDraft(raw, draftPane);
        if (persisted) {
          setVoiceTranscript((current) => (current.trim() ? current : persisted.transcript));
          setVoiceDraft((current) => (current.trim() ? current : persisted.draft));
          setVoiceComposerOpen(true);
        }
        setDraftHydratedPane(draftPane);
      })
      .catch((err: Error) => {
        // Writes stay off for this pane: an empty composer must not erase the saved draft.
        if (!disposed) setVoiceWarning(`Draft not restored: ${err.message}`);
      });
    return () => {
      disposed = true;
    };
  }, [draftPane, draftParam]);
  useEffect(() => {
    if (!draftPane || draftHydratedPane !== draftPane) return;
    if (voiceStatus === 'recording' || voiceStatus === 'transcribing') return;
    const key = voiceDraftStorageKey(draftPane);
    const persisted = buildPersistedVoiceDraft({
      pane: draftPane,
      transcript: voiceTranscript,
      draft: voiceDraft,
    });
    (persisted
      ? AsyncStorage.setItem(key, JSON.stringify(persisted))
      : AsyncStorage.removeItem(key)
    ).catch((err: Error) => setVoiceWarning(`Draft not saved: ${err.message}`));
  }, [draftPane, draftHydratedPane, voiceDraft, voiceStatus, voiceTranscript]);

  const discardVoiceDraft = useCallback(() => {
    setVoiceStatus('idle');
    setVoiceMessage('Draft discarded. Tap mic to dictate again.');
    setVoiceContext('');
    setVoiceTranscript('');
    setVoiceDraft('');
    setVoiceWarning(null);
    setVoiceComposerOpen(false);
  }, []);

  const readOnlyReason = !worker
    ? (unavailableReason ?? 'Missing worker target')
    : !heldConnected
      ? 'Offline'
      : null;
  useEffect(() => {
    if (!proof) return;
    proof.current.error = visibleError;
    proof.current.readOnlyReason = readOnlyReason;
    proof.current.readText = () => terminalTailTextRef.current;
    proof.current.draft = voiceEditableInstruction;
  }, [proof, readOnlyReason, visibleError, voiceEditableInstruction]);

  return (
    <KeyboardAvoidingView
      testID="companion-screen-worker-terminal"
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={0}
      style={styles.container}
    >
      <StatusBar hidden={terminalFullscreen} style="light" />
      <View
        style={[
          styles.content,
          { paddingTop: embedded ? 0 : insets.top, paddingBottom: insets.bottom },
        ]}
      >
        {terminalFullscreen ? (
          <View style={[styles.fullscreenOverlay, { top: insets.top + spacing.xs }]}>
            {embedded ? null : (
              <Pressable style={styles.fullscreenBackButton} onPress={() => router.back()}>
                <Text style={styles.fullscreenBackText}>‹</Text>
              </Pressable>
            )}
            <View style={styles.titleBlock}>
              <Text style={styles.title} numberOfLines={1}>
                {title}
              </Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {workerSubtitle}
              </Text>
            </View>
            <Pressable
              style={[styles.fullscreenPill, showTmuxShortcuts && styles.tmuxToggleActive]}
              onPress={() => setShowTmuxShortcuts((current) => !current)}
            >
              <Text
                style={[
                  styles.fullscreenPillText,
                  showTmuxShortcuts && styles.tmuxToggleTextActive,
                ]}
              >
                Keys
              </Text>
            </Pressable>
            <TerminalModeToggle mode={terminalViewMode} onChange={setTerminalViewMode} />
            <TerminalOrientationButton controls={orientationControls} />
            <Pressable style={styles.fullscreenPill} onPress={() => setTerminalFullscreen(false)}>
              <Text style={styles.fullscreenPillText}>Exit</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.header}>
            {embedded ? null : (
              <Pressable style={styles.headerButton} onPress={() => router.back()}>
                <Ionicons name="chevron-back" size={18} color={colors.accent} />
                <Text style={styles.headerButtonText}>Back</Text>
              </Pressable>
            )}
            <View style={styles.titleBlock}>
              <Text style={styles.title} numberOfLines={1}>
                {title}
              </Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {workerSubtitle}
              </Text>
            </View>
            <Pressable
              style={[styles.headerPill, showTmuxShortcuts && styles.tmuxToggleActive]}
              onPress={() => setShowTmuxShortcuts((current) => !current)}
            >
              <Text
                style={[styles.headerPillText, showTmuxShortcuts && styles.tmuxToggleTextActive]}
              >
                Keys
              </Text>
            </Pressable>
            <TerminalModeToggle mode={terminalViewMode} onChange={setTerminalViewMode} />
            <Pressable style={styles.headerButton} onPress={() => void loadSnapshot()}>
              <Ionicons name="refresh" size={18} color={colors.accent} />
            </Pressable>
            <Pressable style={styles.headerButton} onPress={() => setTerminalFullscreen(true)}>
              <Ionicons name="expand-outline" size={18} color={colors.accent} />
            </Pressable>
          </View>
        )}
        {/* Offline, the terminal's own status says so; a failed read would only repeat it. */}
        {paneGone || (heldConnected && (inventoryError || inventory.status === 'unsupported')) ? (
          <View>
            <Text style={styles.error}>
              {paneGone
                ? paneGoneMessage
                : (inventoryError?.message ?? 'Worker observations are unsupported.')}
            </Text>
            <Pressable
              disabled={!connectionReady}
              onPress={() => {
                if (workerQuery) void getResourceCache()?.retry(workerQuery);
              }}
            >
              <Text style={styles.headerButtonText}>Retry</Text>
            </Pressable>
          </View>
        ) : null}
        {visibleError ? (
          <Text style={isKeysRetryingNotice(visibleError) ? styles.notice : styles.error}>
            {visibleError}
          </Text>
        ) : null}
        <View style={styles.terminalArea}>
          <TerminalViewSurface
            ref={terminalRef}
            directInput={terminalDirectInput}
            initialText={lines.join('\r\n')}
            mode={terminalViewMode}
            onEngineChange={restartStream}
            onInput={sendInput}
            onRemoteScroll={handleRemoteScroll}
            onResize={resize}
            rawHistoryText={terminalTailTextRef.current}
            readOnlyReason={readOnlyReason}
          />
        </View>
        {showVoiceComposer ? (
          <View
            style={styles.voicePanel}
            onLayout={(event) => {
              setVoicePanelWidth(event.nativeEvent.layout.width);
              onVoiceComposerLayout(event);
            }}
          >
            <VoiceClipList {...voiceClipCells} />
            {voiceContext ? (
              <Text
                testID="worker-voice-context"
                style={{ color: colors.textSecondary, fontSize: 12 }}
              >
                {voiceContext}
              </Text>
            ) : null}
            {voiceStatus === 'recording' ? (
              <ChatRecordWidget
                state="recording"
                dataPoints={voiceWaveform}
                width={voiceWidgetWidth}
                waveformHeight={42}
                elapsedMs={voiceRecorder.durationMs}
                formatElapsed={formatVoiceElapsed}
                onStopPress={() => void stopVoiceRecording()}
                placeholderText="Listening…"
                amplitudeRange={SPEECH_AMPLITUDE_RANGE}
                barColor={colors.accent}
                silentBarColor={colors.bgCardHover}
                backgroundColor={colors.bgInput}
                accentColor={colors.statusFail}
                disabledColor={colors.bgCardHover}
                iconColor="#fff"
                textColor={colors.textPrimary}
                secondaryTextColor={colors.textMuted}
                caption="Tap stop when finished."
                captionColor={colors.textMuted}
                testID="worker-voice-record-widget"
              />
            ) : (
              <View style={styles.voiceComposerRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Dictate worker nudge"
                  accessibilityHint={voiceMessage || undefined}
                  style={[styles.voiceMicButton, voiceBusy && styles.disabledButton]}
                  onPress={handleVoicePress}
                  disabled={voiceBusy}
                >
                  <Ionicons
                    name={voiceBusy ? 'ellipsis-horizontal' : 'mic-outline'}
                    size={20}
                    color="#fff"
                  />
                </Pressable>
                <View style={styles.voiceInputSurface}>
                  <TextInput
                    testID="worker-voice-instruction"
                    style={[styles.voiceTextInput, voiceInputLocked && styles.voiceTextInputLocked]}
                    value={voiceEditableInstruction}
                    onChangeText={(text) => {
                      if (hasVoiceDraft) {
                        setVoiceDraft(text);
                      } else {
                        setVoiceTranscript(text);
                      }
                      setVoiceWarning(null);
                    }}
                    placeholder={
                      voiceRuntimePending
                        ? 'Checking voice… type nudge…'
                        : voiceModelNeedsSetup
                          ? 'Download ASR, or type nudge…'
                          : 'Say or type worker nudge…'
                    }
                    placeholderTextColor={colors.textMuted}
                    multiline
                    autoCapitalize="sentences"
                    editable={!voiceInputLocked}
                  />
                </View>
                <View style={styles.voiceActionStack}>
                  {hasVoiceEditableInstruction ? (
                    <>
                      <Pressable
                        style={[
                          styles.voiceSmallButton,
                          (!workerReady || isFormattingVoice) && styles.disabledButton,
                        ]}
                        onPress={() => void formatVoiceDraft()}
                        disabled={!workerReady || isFormattingVoice}
                      >
                        <Text style={styles.voiceSmallButtonText}>
                          {isFormattingVoice ? '…' : 'Format'}
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="worker-voice-send"
                        style={[
                          styles.voiceSendButton,
                          (!connectionReady || isSending || voiceInputLocked) &&
                            styles.disabledButton,
                        ]}
                        onPress={() => void sendReviewedVoiceInstruction()}
                        disabled={!workerReady || isSending || voiceInputLocked}
                      >
                        <Text style={styles.voiceSendText}>{isSending ? '…' : 'Send'}</Text>
                      </Pressable>
                      <Pressable
                        testID="worker-voice-discard"
                        style={styles.voiceCancelButton}
                        onPress={discardVoiceDraft}
                      >
                        <Text style={styles.voiceCancelText}>Cancel</Text>
                      </Pressable>
                    </>
                  ) : voiceModelNeedsSetup ? (
                    <Pressable style={styles.voiceSmallButton} onPress={openVoiceSettings}>
                      <Text style={styles.voiceSmallButtonText}>Settings</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            )}
            {voiceBusy && voiceMessage ? (
              <Text testID="worker-voice-progress" style={styles.voiceProgressText}>
                {voiceMessage}
              </Text>
            ) : null}
            {voiceWarning ? <Text style={styles.voiceWarningText}>{voiceWarning}</Text> : null}
          </View>
        ) : null}
        {showTmuxShortcuts ? (
          <WorkerTmuxShortcutPanel
            disabled={!workerReady}
            onSend={sendKey}
            tmuxPrefix={tmuxPrefix}
            onOpenWindowPicker={() => void openWindowPicker()}
          />
        ) : null}
        <LazyWindowPickerModal
          visible={windowPickerOpen}
          loading={windowPickerLoading}
          error={windowPickerError}
          panes={windowPickerPanes}
          currentWindow={worker?.window}
          onClose={handleCloseWindowPicker}
          onSelect={selectWindow}
        />
        <View style={styles.keyBar}>
          {terminalFullscreen || showVoiceComposer ? null : (
            <TerminalQuickAsksBar
              disabled={!workerReady}
              onSend={sendQuickAsk}
              onConfigure={openQuickAsksSettings}
            />
          )}
          {terminalDirectInput ? null : (
            <TerminalInputLine ref={inputLineRef} disabled={!workerReady} onSend={sendInput} />
          )}
          <TerminalControlKeyBar
            label={null}
            runnerPane={worker}
            directInput={terminalDirectInput}
            onPress={handleControlKeyPress}
            onToggleDirectInput={handleToggleDirectInput}
          />
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}
