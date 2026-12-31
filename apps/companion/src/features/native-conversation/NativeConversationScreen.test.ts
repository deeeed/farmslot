import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ComponentProps, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  DEFAULT_OPERATOR_UI_PREFERENCES,
  deriveInteractiveCardPhase,
  formatChoiceCardReply,
  formatConfirmCardReply,
  type InteractiveCardReceipt,
  NATIVE_ATTACHMENT_MAX_COUNT,
  type NativeProfileInfo,
  type NativeSessionInfo,
  type ViewStateField,
} from '@farmslot/protocol';
import { interactiveCardKeys, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import { VoiceClipPlayback } from '../voice-clips/voice-clip-playback';
import { createTestVoiceClips } from '../voice-clips/voice-clips.fixtures';

import type { NativeConversationScreen } from './NativeConversationScreen';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

const pressHandlers = new Map<string, () => void>();
let changeDraft: ((value: string) => void) | undefined;

function primitive(tag: string) {
  return ({ children, testID, disabled, onPress }: PrimitiveProps) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID, disabled }, children);
  };
}

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name?: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

// Skia draws the recording wave; NativeVoiceDictationBar.test.ts covers its shape.
mock.module('@siteed/audio-ui', {
  namedExports: { SPEECH_AMPLITUDE_RANGE: { min: 0, max: 0.2 }, WaveformPreview: () => null },
});

mock.module('expo-file-system/legacy', {
  namedExports: {
    cacheDirectory: '/tmp/',
    EncodingType: { Base64: 'base64' },
    makeDirectoryAsync: async () => undefined,
    downloadAsync: async (_uri: string, dest: string) => ({ status: 200, uri: dest }),
    readAsStringAsync: async () => 'aGVsbG8=',
    deleteAsync: async () => undefined,
  },
});

mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: {
      addEventListener: () => ({ remove: () => {} }),
      isReduceMotionEnabled: async () => false,
    },
    Animated: { Value: class {}, View: primitive('div'), loop: () => ({ start() {}, stop() {} }) },
    Easing: { inOut: (fn: (t: number) => number) => fn, ease: (t: number) => t },
    ActivityIndicator: () => React.createElement('span', { 'data-testid': 'activity-indicator' }),
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    KeyboardAvoidingView: primitive('main'),
    Linking: { openSettings: async () => undefined },
    Modal: ({ visible, children }: PrimitiveProps & { visible?: boolean }) =>
      visible ? React.createElement('div', { 'data-testid': 'mock-modal' }, children) : null,
    Platform: { OS: 'ios' },
    Image: primitive('img'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    useWindowDimensions: () => ({ height: 800, width: 400 }),
    StyleSheet: {
      absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
      create: (styles: unknown) => styles,
      hairlineWidth: 0.5,
    },
    Text: primitive('span'),
    TextInput: (props: PrimitiveProps & { onChangeText?: (value: string) => void }) => {
      if (props.testID === 'companion-native-draft') changeDraft = props.onChangeText;
      return primitive('textarea')(props);
    },
    View: primitive('div'),
  },
});
const mockGesture = new Proxy({}, { get: () => () => mockGesture });
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => mockGesture, Native: () => mockGesture },
    GestureDetector: ({ children }: { children?: ReactNode }) => children ?? null,
    GestureHandlerRootView: primitive('div'),
  },
});
mock.module('react-native-reanimated', {
  defaultExport: {
    View: primitive('div'),
    createAnimatedComponent: (Component: React.ComponentType<PrimitiveProps>) => Component,
  },
  namedExports: {
    Easing: { inOut: (fn: unknown) => fn, ease: (v: number) => v },
    cancelAnimation: () => undefined,
    interpolate: (_value: number, _input: number[], output: number[]) => output[0] ?? 0,
    runOnJS: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: <T>(initial: T) => ({ value: initial }),
    withRepeat: <T>(value: T) => value,
    withSpring: <T>(value: T) => value,
    withTiming: <T>(value: T) => value,
  },
});
mock.module('./components/native-provider-icon-sources', {
  namedExports: {
    PROVIDER_ICON_SOURCES: { claude: 1, cursor: 2, deepseek: 3, gemini: 4, openai: 5, pi: 6 },
  },
});
mock.module('expo-clipboard', {
  namedExports: { setStringAsync: async () => true },
});
mock.module('../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ bottom: 0 }) },
});
const capturedTimelineCards: Array<{
  entry: { key: number; kind: string };
  cardSessionScope?: string;
  cardReceipts?: Record<string, InteractiveCardReceipt>;
  supersededCards?: ReadonlySet<number>;
  onReply?: (author: 'user' | 'assistant', label: string, text: string) => void;
}> = [];

mock.module('@shopify/flash-list', {
  namedExports: {
    FlashList: ({
      testID,
      ListHeaderComponent,
      data,
      renderItem,
    }: PrimitiveProps & {
      ListHeaderComponent?: ReactNode;
      data?: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number; target: 'Cell' }) => ReactNode;
    }) =>
      React.createElement(
        'section',
        { 'data-testid': testID },
        ListHeaderComponent,
        renderItem && Array.isArray(data)
          ? data.map((item, index) =>
              React.createElement(
                React.Fragment,
                { key: index },
                renderItem({ item, index, target: 'Cell' }),
              ),
            )
          : null,
      ),
  },
});
mock.module('./components/NativeQuotaBanner', { namedExports: { NativeQuotaBanner: () => null } });
mock.module('../../components/ResourceReadStatus', {
  namedExports: { ResourceReadStatus: () => null },
});
mock.module('../../components/view-state', {
  namedExports: {
    useViewChoice: (field: ViewStateField<unknown>) => [
      field.read(new URLSearchParams()),
      () => {},
    ],
  },
});
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: (select: (state: { client: null; status: string }) => unknown) =>
      select({ client: null, status: 'disconnected' }),
  },
});
mock.module('./components/NativeContinuationTarget', {
  namedExports: {
    ContinuationTarget: () => null,
    useContinuationTarget: () => ({ offered: false, ready: true }),
  },
});
mock.module('./components/NativeSessionModelSheet', {
  namedExports: { NativeSessionModelButton: () => null },
});
mock.module('../../lib/operator-prefs', {
  namedExports: {
    operatorPrefs: { save: async () => undefined },
    useOperatorPrefs: () => DEFAULT_OPERATOR_UI_PREFERENCES,
  },
});
// Its workspace lookup loads native Expo modules; no test here opens the outline's model choice.
mock.module('../review-dispatch/ReviewDispatchPicker', {
  namedExports: { ReviewDispatchPicker: () => null },
});
// The link provider reads the session list and file index through Expo-backed modules.
mock.module('../native-files/workspace-file-links', {
  namedExports: { ChatMessageLinkProvider: ({ children }: { children: unknown }) => children },
});
mock.module('./components/NativeSessionSetup', {
  namedExports: { NativeSessionSetup: () => null },
});
mock.module('./components/NativeTimelineCard', {
  namedExports: {
    NativePendingMessageCard: () => null,
    NativeTimelineCard: (props: {
      entry: { key: number; kind: string };
      cardSessionScope?: string;
      cardReceipts?: Record<string, InteractiveCardReceipt>;
      supersededCards?: ReadonlySet<number>;
    }) => {
      capturedTimelineCards.push(props);
      return null;
    },
  },
});
const capturedAnnotatorState: {
  attachmentStripProps: {
    attachments?: readonly import('../../lib/native-attachments').CompanionDraftAttachment[];
    onAnnotate?: (
      attachment: import('../../lib/native-attachments').CompanionDraftAttachment,
    ) => void;
  } | null;
  imageAnnotatorProps: {
    visible?: boolean;
    target?: import('../../lib/universal-visual-feedback').UniversalImageTarget | null;
    primaryActionLabel?: string;
    primaryActionDisabledReason?: string | null;
    secondaryActionLabel?: string;
    showCopyAction?: boolean;
    onSubmit?: (
      result: import('../visual-review/components/ImageAnnotatorModal').ImageAnnotatorModalResult,
    ) => Promise<void> | void;
    onSecondaryAction?: (
      result: import('../visual-review/components/ImageAnnotatorModal').ImageAnnotatorModalResult,
    ) => Promise<void> | void;
    onClose?: () => void;
  } | null;
} = {
  attachmentStripProps: null,
  imageAnnotatorProps: null,
};

function resetCapturedAnnotatorState(): void {
  capturedAnnotatorState.attachmentStripProps = null;
  capturedAnnotatorState.imageAnnotatorProps = null;
}

mock.module('./components/NativeAttachmentBar', {
  namedExports: {
    NativeAttachmentPickerModal: () => null,
    NativeAttachmentPreviewStrip: (
      props: NonNullable<typeof capturedAnnotatorState.attachmentStripProps>,
    ) => {
      capturedAnnotatorState.attachmentStripProps = props;
      return React.createElement('div', { 'data-testid': 'mock-attachment-strip' });
    },
  },
});
mock.module('../visual-review/components/ImageAnnotatorModal', {
  namedExports: {
    ImageAnnotatorModal: (
      props: NonNullable<typeof capturedAnnotatorState.imageAnnotatorProps>,
    ) => {
      capturedAnnotatorState.imageAnnotatorProps = props;
      return props.visible
        ? React.createElement('div', { 'data-testid': 'mock-image-annotator-modal' })
        : null;
    },
  },
});

let voiceDictationOverride: Partial<
  import('./use-local-voice-dictation').LocalVoiceDictationController
> = {};
let lastVoiceDictationOptions:
  | import('./use-local-voice-dictation').UseLocalVoiceDictationOptions
  | undefined;

mock.module('./use-local-voice-dictation', {
  namedExports: {
    useLocalVoiceDictation: (
      options: import('./use-local-voice-dictation').UseLocalVoiceDictationOptions,
    ) => {
      lastVoiceDictationOptions = options;
      return {
        phase: 'idle',
        statusMessage: null,
        permissionBlocked: false,
        downloadProgress: null,
        canDownloadInline: true,
        elapsedMs: 0,
        waveformBars: [],
        modelName: 'Whisper Tiny English',
        active: false,
        showBar: false,
        canStopAndSend: false,
        micButton: {
          disabled: false,
          active: false,
          busy: false,
          needsSetup: false,
          accessibilityLabel: 'Dictate message locally',
        },
        toggleDictation: noAction,
        stopToDraft: noAction,
        stopAndSend: noAction,
        cancelDictation: noAction,
        downloadVoiceModel: noAction,
        dismissStatus: noAction,
        ...voiceDictationOverride,
      };
    },
  },
});

const voiceClipStore = createTestVoiceClips();
mock.module('../voice-clips/voice-clips', { namedExports: { voiceClips: voiceClipStore.store } });
mock.module('../voice-clips/voice-clip-player', {
  namedExports: {
    voiceClipPlayer: new VoiceClipPlayback(() => {
      throw new Error('No test here plays a recording.');
    }),
  },
});

let capturedModalsProps:
  | import('./components/NativeConversationModals').NativeConversationModalsProps
  | null = null;
let realNativeConversationModals:
  | typeof import('./components/NativeConversationModals').NativeConversationModals
  | null = null;
let modalsMockInstalled = false;

async function ensureModalsSpy(): Promise<void> {
  if (modalsMockInstalled) return;
  modalsMockInstalled = true;
  const mod = await import('./components/NativeConversationModals');
  realNativeConversationModals = mod.NativeConversationModals;
  mock.module('./components/NativeConversationModals', {
    namedExports: {
      NativeConversationModals: (
        props: import('./components/NativeConversationModals').NativeConversationModalsProps,
      ) => {
        capturedModalsProps = props;
        return React.createElement(mod.NativeConversationModals, props);
      },
    },
  });
}

type ScreenProps = ComponentProps<typeof NativeConversationScreen>;

const noAction = () => undefined;
const noAsyncAction = async () => undefined;
const profile: NativeProfileInfo = {
  id: 'personal',
  runner: 'codex',
  directory: '/config/personal',
  accountContextId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  state: 'active',
};
const profileSelection: ScreenProps['viewModel']['resume']['profiles'] = {
  visible: false,
  loading: false,
  readIssue: undefined,
  error: '',
  reason: undefined,
  status: undefined,
  ready: false,
  selected: undefined,
  profiles: [],
};
const profileActions: ScreenProps['actions']['resume']['profiles'] = {
  choose: noAction,
  refresh: noAction,
  validate: noAsyncAction,
};

async function renderConversation(
  state: 'closed' | 'idle' | 'running' | 'waiting',
  overrides?: Partial<ScreenProps['viewModel']>,
  extra?: {
    selected?: boolean;
    copilotNativeSession?: ScreenProps['copilotNativeSession'];
    copilotIdentityPending?: boolean;
    onOpenCopilot?: ScreenProps['onOpenCopilot'];
    onSelect?: ScreenProps['onSelect'];
    onOpenVoiceSettings?: () => void;
    liveSlotCapture?: ScreenProps['liveSlotCapture'];
    onOpenSlotEvidence?: ScreenProps['onOpenSlotEvidence'];
    watched?: ScreenProps['watched'];
    onToggleWatch?: ScreenProps['onToggleWatch'];
    actions?: Partial<ScreenProps['actions']>;
    embedded?: boolean;
  },
) {
  pressHandlers.clear();
  capturedTimelineCards.length = 0;
  capturedModalsProps = null;
  await ensureModalsSpy();
  const { NativeConversationScreen } = await import('./NativeConversationScreen');
  const closed = state === 'closed';
  const session: NativeSessionInfo = {
    id: 'conversation',
    generation: 'generation',
    hostPid: 1,
    processStopped: closed,
    runner: profile.runner,
    nativeSessionId: 'native-conversation',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: profile.accountContextId,
    profileId: profile.id,
    cwd: '/workspace',
    executable: '/runner/codex',
    version: 'current',
    mode: 'default',
    accountMode: 'native',
    state,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  const viewModel: ScreenProps['viewModel'] = {
    sessions: [],
    unavailable: [],
    creation: {
      catalog: undefined,
      choices: [],
      contextKey: '',
      customCwd: '',
      custom: false,
      executionPicker: undefined,
      contextIndex: -1,
      contextUnavailable: false,
      runner: undefined,
      model: '',
      mode: 'default',
      loading: false,
      profiles: profileSelection,
      creating: false,
      controlsDisabled: true,
      catalogError: undefined,
      error: undefined,
      canCreate: false,
    },
    session,
    work: undefined,
    workspace: undefined,
    turnDiffs: undefined,
    connected: true,
    ready: true,
    writable: !closed,
    entries: [],
    rows: [],
    events: [],
    commands: [],
    localCommands: [],
    queuedFollowUps: [],
    outbox: [],
    queuedAttachments: {},
    requests: [],
    responses: [],
    cardReceipts: {},
    draft: '',
    pastes: [],
    reply: undefined,
    attachments: [],
    multimodal: { supported: true, kinds: ['image', 'document'] },
    sentAttachmentPreviews: {},
    pending: undefined,
    pendingText: undefined,
    pendingAttachments: undefined,
    receipt: undefined,
    error: '',
    busy: false,
    focused: true,
    canSendInput: false,
    canSend: false,
    canSteer: false,
    implementKey: undefined,
    implementing: false,
    steerable: false,
    sendLabel: 'Send',
    canStop: false,
    workerLabel: undefined,
    historyObservation: { status: 'ready' },
    historyWindow: undefined,
    historyNotice: '',
    inventoryObservation: { status: 'ready' },
    runObservation: undefined,
    runProgress: null,
    runProgressError: undefined,
    runProgressStale: false,
    resume: {
      available: closed,
      busy: false,
      ready: closed,
      implementable: false,
      implementReady: false,
      error: '',
      profiles: {
        ...profileSelection,
        visible: closed,
        ready: closed,
        selected: {
          executionNodeId: 'local',
          runner: profile.runner,
          profileId: profile.id,
          accountContextId: profile.accountContextId,
        },
        profiles: [profile],
      },
    },
    ...overrides,
  };
  const actions: ScreenProps['actions'] = {
    creation: {
      profiles: profileActions,
      selectChoice: noAction,
      selectCustomCwd: noAction,
      selectEffort: noAction,
      selectContext: noAction,
      selectRunner: noAction,
      selectModel: noAction,
      selectMode: noAction,
      refresh: noAction,
      create: noAsyncAction,
    },
    resume: {
      profiles: profileActions,
      resume: noAsyncAction,
      implement: noAsyncAction,
    },
    loadEarlier: noAsyncAction,
    loadStartWindow: noAsyncAction,
    loadFromStart: noAsyncAction,
    cancelEarlierLoad: noAsyncAction,
    loadOmitted: noAsyncAction,
    refresh: noAsyncAction,
    retryRun: noAsyncAction,
    send: async () => true,
    sendVoice: async () => ({ status: 'sent' as const }),
    holdForVoice: () => ({ draft: '', pastes: [], files: [] }),
    restoreFromVoice: noAction,
    addVoiceText: noAction,
    saveVoiceText: noAsyncAction,
    dropVoiceCommand: noAsyncAction,
    voiceOutboxKey: () => 'outbox',
    clearHeldDraft: noAsyncAction,
    sendText: async () => ({ status: 'submitted' as const }),
    submitCard: async () => ({ status: 'submitted' as const }),
    dismissCard: noAction,
    addAttachment: noAction,
    removeAttachment: noAction,
    retryAttachment: noAction,
    collapsePaste: noAction,
    removePaste: noAction,
    inlinePaste: noAction,
    setReply: noAction,
    retry: noAsyncAction,
    dismiss: noAsyncAction,
    cancelQueued: noAsyncAction,
    editQueued: async () => ({ ok: true as const }),
    steerAllQueued: noAsyncAction,
    respond: noAsyncAction,
    reportFollow: noAction,
    setDraft: noAction,
    saveDraft: noAsyncAction,
    stop: noAsyncAction,
    ...extra?.actions,
  };
  return renderToStaticMarkup(
    React.createElement(NativeConversationScreen, {
      viewModel,
      actions,
      sessionWatches: {
        watches: [],
        error: '',
        cancellingId: null,
        cancel: noAction,
        resumeAtReset: noAction,
      },
      selected: extra?.selected ?? true,
      copilotNativeSession: extra?.copilotNativeSession,
      copilotIdentityPending: extra?.copilotIdentityPending,
      onOpenCopilot: extra?.onOpenCopilot,
      onSelect: extra?.onSelect ?? (() => {}),
      onOpenVoiceSettings: extra?.onOpenVoiceSettings,
      liveSlotCapture: extra?.liveSlotCapture,
      onOpenSlotEvidence: extra?.onOpenSlotEvidence,
      watched: extra?.watched,
      onToggleWatch: extra?.onToggleWatch,
      embedded: extra?.embedded,
    }),
  );
}

test('a closed resumable conversation renders Resume and its locked profile below the transcript', async () => {
  const markup = await renderConversation('closed');
  const [transcript, afterTranscript] = markup.split('</section>');
  assert.match(transcript, /companion-native-transcript/);
  assert.match(transcript, /companion-native-session-profile[^>]*>Configuration: personal/);
  assert.doesNotMatch(transcript, /companion-native-resume/);
  assert.ok(afterTranscript);
  const footer = afterTranscript.split('data-testid="companion-native-resume-footer"')[1];
  assert.ok(footer);
  assert.match(footer, /companion-native-read-only/);
  assert.match(footer, /data-testid="companion-native-resume"><span>Resume conversation/);
  assert.match(footer, /Saved configuration: personal/);
  assert.doesNotMatch(afterTranscript, /companion-native-profile-default|companion-native-draft/);
});

test('an active conversation keeps the composer and has no Resume footer', async () => {
  const markup = await renderConversation('idle');
  assert.match(markup, /companion-native-transcript/);
  assert.match(markup, /companion-native-draft/);
  assert.doesNotMatch(
    markup,
    /companion-native-resume|companion-native-read-only|companion-native-run-progress-strip/,
  );
});

test('a farm run worker conversation renders NativeRunProgressStrip above the transcript', async () => {
  const markup = await renderConversation('idle', {
    runProgress: {
      runId: 'run-99',
      title: 'PR #777',
      status: 'monitoring',
      statusLabel: 'Monitoring',
      activeStepLabel: 'Step 4/9: monitor',
      stepProgressLabel: '3/9 steps',
      checklistLabel: '6/8 checks · 75%',
      checklistPercent: 75,
      checklistCurrentItem: 'Verify tests',
      steps: [
        { name: 'prepare', status: 'done', index: 1, active: false },
        { name: 'monitor', status: 'running', index: 2, active: true },
      ],
      items: [
        {
          key: 'Build:1:Verify tests',
          phase: 'Build',
          index: 1,
          name: 'Verify tests',
          status: 'running',
          active: true,
        },
      ],
    },
  });
  const [beforeTranscript] = markup.split('data-testid="companion-native-transcript"');
  assert.ok(beforeTranscript);
  assert.match(beforeTranscript, /companion-native-run-progress-strip/);
  assert.match(beforeTranscript, /PR #777/);
  assert.match(beforeTranscript, /Monitoring/);
  assert.match(beforeTranscript, /Step 4\/9: monitor/);
  assert.match(beforeTranscript, /6\/8 checks · 75%/);
});

test('a failed task.progress read surfaces checklist error and Retry inside NativeRunProgressStrip', async () => {
  const markup = await renderConversation('idle', {
    runProgress: {
      runId: 'run-99',
      title: 'PR #777',
      status: 'monitoring',
      statusLabel: 'Monitoring',
      activeStepLabel: 'Step 4/9: monitor',
      stepProgressLabel: '3/9 steps',
      checklistLabel: null,
      checklistPercent: null,
      checklistCurrentItem: null,
      steps: [{ name: 'monitor', status: 'running', index: 1, active: true }],
      items: [],
    },
    runProgressError: 'Gateway timed out reading TASK.md',
    runProgressStale: false,
  });
  const [beforeTranscript] = markup.split('data-testid="companion-native-transcript"');
  assert.ok(beforeTranscript);
  assert.match(beforeTranscript, /companion-native-run-progress-error/);
  assert.match(beforeTranscript, /Checklist unavailable: Gateway timed out reading TASK\.md/);
  assert.match(beforeTranscript, /companion-native-run-progress-retry/);
  assert.match(beforeTranscript, />Retry</);
});

test('compact native header omits empty history notice and renders contextual composer buttons by turn state', async () => {
  const idleMarkup = await renderConversation('idle', {
    steerable: true,
    canSend: false,
    canStop: false,
  });
  assert.doesNotMatch(idleMarkup, /companion-native-load-omitted/);
  assert.match(idleMarkup, /companion-native-header/);
  // One scrollable pill row; title and identity live in the nav bar when not embedded.
  assert.match(idleMarkup, /companion-native-header-strip/);
  assert.doesNotMatch(idleMarkup, /companion-native-identity|companion-native-title/);
  assert.match(idleMarkup, /companion-native-send/);
  assert.doesNotMatch(idleMarkup, /companion-native-steer|companion-native-stop/);

  const runningEmptyMarkup = await renderConversation('running', {
    draft: '',
    steerable: true,
    canSend: false,
    canSteer: false,
    canStop: true,
  });
  assert.match(runningEmptyMarkup, /companion-native-stop/);
  assert.match(runningEmptyMarkup, />Stop</);
  assert.doesNotMatch(runningEmptyMarkup, /companion-native-send|companion-native-steer/);

  const runningDraftMarkup = await renderConversation('running', {
    draft: 'Also check edge cases',
    steerable: true,
    canSend: true,
    canSteer: true,
    canStop: true,
  });
  assert.match(runningDraftMarkup, /companion-native-steer/);
  // This session steers only by interrupting the turn, so the action says so.
  assert.match(runningDraftMarkup, />Interrupt &amp; send</);
  assert.doesNotMatch(runningDraftMarkup, />Steer</);
  // Queue stays reachable alongside it (ADR-057).
  assert.match(runningDraftMarkup, /companion-native-send/);
  assert.match(runningDraftMarkup, />Queue</);
  assert.match(runningDraftMarkup, /companion-native-stop/);
  assert.doesNotMatch(runningDraftMarkup, />Stop</);

  const withHistoryNotice = await renderConversation(
    'idle',
    { historyNotice: 'A long message is cut short here.' },
    { embedded: true },
  );
  // Embedded hosts have no nav bar: title, provider identity and icon actions render inline.
  assert.match(withHistoryNotice, /companion-native-title/);
  assert.match(withHistoryNotice, /companion-native-identity/);
  assert.match(withHistoryNotice, /companion-native-load-omitted/);
  assert.match(withHistoryNotice, /companion-native-outline-open/);
  assert.match(withHistoryNotice, /companion-native-info-open/);
  assert.match(withHistoryNotice, /A long message is cut short here/);
  assert.match(withHistoryNotice, /companion-native-attach-button/);
  assert.doesNotMatch(withHistoryNotice, /companion-native-attach-unsupported/);

  const unsupportedMultimodal = await renderConversation('idle', {
    multimodal: {
      supported: false,
      kinds: [],
      reason: 'Model "deepseek-v4" is text-only and does not support multimodal attachments.',
    },
  });
  assert.match(unsupportedMultimodal, /companion-native-attach-button/);
  assert.match(unsupportedMultimodal, /companion-native-attach-unsupported/);
  assert.match(unsupportedMultimodal, /text-only/);
  assert.match(unsupportedMultimodal, /companion-native-voice-dictate/);
});

test('inline local voice dictation bar renders recording controls, inline download for native-only profiles, and lifecycle wiring', async () => {
  try {
    // Closed resumable conversation hides the composer -> composerVisible must be false.
    await renderConversation('closed');
    assert.equal(lastVoiceDictationOptions?.composerVisible, false);

    // Active conversation wires composerVisible=true, and what Stop & Send takes along.
    const holdForVoice = () => ({ draft: 'typed', pastes: [], files: [] });
    voiceDictationOverride = {
      phase: 'recording',
      active: true,
      showBar: true,
      elapsedMs: 12_000,
      waveformBars: [{ amplitude: 0.02 }, { amplitude: 0.07 }],
      canStopAndSend: true,
      micButton: {
        disabled: false,
        active: true,
        busy: false,
        needsSetup: false,
        accessibilityLabel: 'Stop voice dictation',
      },
    };
    const recordingMarkup = await renderConversation(
      'idle',
      { canSendInput: true, focused: true },
      {
        actions: { holdForVoice },
      },
    );
    assert.equal(lastVoiceDictationOptions?.composerVisible, true);
    assert.equal(lastVoiceDictationOptions?.focused, true);
    assert.equal(lastVoiceDictationOptions?.onHoldComposer, holdForVoice);

    assert.match(recordingMarkup, /companion-native-voice-bar/);
    assert.match(recordingMarkup, /companion-native-voice-timer[^>]*>0:12/);
    assert.match(recordingMarkup, /companion-native-voice-waveform/);
    assert.match(recordingMarkup, /companion-native-voice-cancel/);
    assert.match(recordingMarkup, /companion-native-voice-stop"/);
    assert.match(recordingMarkup, /companion-native-voice-stop-send/);
    assert.match(recordingMarkup, /data-testid="companion-native-attach-button"[^>]*disabled/);

    // Native-only profile (no onOpenVoiceSettings): inline download CTA shown, Settings hidden.
    voiceDictationOverride = {
      phase: 'model_unavailable',
      statusMessage: 'Whisper Tiny English is not downloaded yet.',
      canDownloadInline: true,
      active: false,
      showBar: true,
      canStopAndSend: false,
      micButton: {
        disabled: false,
        active: false,
        busy: false,
        needsSetup: true,
        accessibilityLabel: 'Dictate message (voice model setup required)',
      },
    };
    const nativeOnlySetupMarkup = await renderConversation('idle');
    assert.match(nativeOnlySetupMarkup, /companion-native-voice-bar/);
    assert.match(nativeOnlySetupMarkup, /companion-native-voice-download/);
    assert.match(nativeOnlySetupMarkup, /Download voice model/);
    assert.doesNotMatch(nativeOnlySetupMarkup, /companion-native-voice-setup/);

    // Farm profile (onOpenVoiceSettings provided): both inline download and Settings shortcut shown.
    const farmSetupMarkup = await renderConversation('idle', undefined, {
      onOpenVoiceSettings: noAction,
    });
    assert.match(farmSetupMarkup, /companion-native-voice-download/);
    assert.match(farmSetupMarkup, /companion-native-voice-setup/);
    assert.match(farmSetupMarkup, />Settings</);

    // Inline download progress UI.
    voiceDictationOverride = {
      phase: 'downloading',
      statusMessage: 'Downloading Whisper Tiny English: 45%',
      downloadProgress: 0.45,
      active: false,
      showBar: true,
      canStopAndSend: false,
    };
    const downloadingMarkup = await renderConversation('idle');
    assert.match(downloadingMarkup, /companion-native-voice-download-progress/);
    assert.match(downloadingMarkup, /45%/);

    // Saving disables Send and Steer, so tapping Send cannot race what Stop & Send takes along.
    voiceDictationOverride = {
      phase: 'saving',
      statusMessage: 'Saving recording…',
      active: true,
      showBar: true,
      canStopAndSend: false,
    };
    const savingIdleMarkup = await renderConversation('idle', {
      draft: 'Existing prompt',
      canSend: true,
    });
    assert.match(savingIdleMarkup, /data-testid="companion-native-send"[^>]*disabled/);

    const savingSteerMarkup = await renderConversation('running', {
      draft: 'Existing prompt',
      steerable: true,
      canSend: true,
      canSteer: true,
      canStop: true,
    });
    assert.match(savingSteerMarkup, /data-testid="companion-native-steer"[^>]*disabled/);
    assert.match(savingSteerMarkup, /data-testid="companion-native-send"[^>]*disabled/);
  } finally {
    voiceDictationOverride = {};
    lastVoiceDictationOptions = undefined;
  }
});

test('header renders display mode pill, Cards badge when cards exist, and composer slash menu on `/`', async () => {
  const cardText = [
    'Review this diff:',
    '```farmslot-card',
    JSON.stringify({
      kind: 'diff',
      title: 'Auth refactor',
      summary: { filesChanged: 1, additions: 4, deletions: 1 },
      files: [{ path: 'auth.ts', additions: 4, deletions: 1 }],
    }),
    '```',
  ].join('\n');

  const withoutCards = await renderConversation('idle');
  assert.match(withoutCards, /companion-native-display-mode-toggle/);
  assert.match(withoutCards, /Standard/);
  assert.doesNotMatch(withoutCards, /companion-native-artifacts-toggle/);
  assert.doesNotMatch(withoutCards, /companion-native-slash-menu/);

  const withCardsAndSlash = await renderConversation('idle', {
    draft: '/',
    entries: [
      {
        key: 2,
        kind: 'assistant',
        text: cardText,
        event: {
          sessionId: 'session-1',
          generation: '1',
          sequence: 2,
          at: '2026-01-01T00:00:02.000Z',
          type: 'text.delta',
          text: cardText,
        },
      },
    ],
  });
  assert.match(withCardsAndSlash, /companion-native-artifacts-toggle/);
  assert.match(withCardsAndSlash, /Cards \(1\)/);
  assert.match(withCardsAndSlash, /companion-native-slash-menu/);
  assert.match(withCardsAndSlash, /companion-native-slash-item-quiet/);
  assert.match(withCardsAndSlash, /companion-native-slash-item-visual/);
  assert.match(withCardsAndSlash, /companion-native-slash-item-compact/);
});

test('header leads with open decisions and the cards sheet splits Open and Past with inline Dismiss', async () => {
  const fence = (card: Record<string, unknown>) =>
    ['```farmslot-card', JSON.stringify(card), '```'].join('\n');
  const text = [
    fence({
      kind: 'choice',
      title: 'Pick a target',
      questions: [{ id: 'q', prompt: 'Target', options: [{ label: 'A' }, { label: 'B' }] }],
    }),
    fence({ kind: 'confirm', title: 'Ship it?' }),
    fence({
      kind: 'navigate',
      title: 'Run links',
      links: [{ label: 'Open run', target: { view: 'run', runId: 'r1' } }],
    }),
  ].join('\n\n');
  const event = {
    sessionId: 'conversation',
    generation: 'generation',
    sequence: 2,
    at: '2026-01-01T00:00:02.000Z',
    type: 'text.delta' as const,
    text,
  };
  const entries = [{ key: 2, kind: 'assistant' as const, text, event }];
  const header = await renderConversation('idle', {
    entries,
    cardReceipts: { 'local:conversation:2:1': { phase: 'submitted', summary: 'Ship' } },
  });
  assert.match(header, /Cards: 1 open/);

  const { NativeArtifactsSheet } = await import('./components/NativeArtifactsSheet');
  const { extractConversationArtifacts } = await import('../../lib/native-artifacts');
  const items = extractConversationArtifacts(entries, {
    sessionScope: 'local:conversation',
    cardReceipts: { 'local:conversation:2:1': { phase: 'submitted', summary: 'Ship' } },
  });
  const dismissed: string[] = [];
  const selected: string[] = [];
  pressHandlers.clear();
  const modal = NativeArtifactsSheet.type({
    visible: true,
    items,
    onClose: () => {},
    onSelect: (item) => selected.push(item.cardKey),
    onDismiss: (item) => dismissed.push(item.cardKey),
  });
  const sheet = renderToStaticMarkup(
    React.createElement(React.Fragment, null, modal.props.children),
  );
  assert.match(sheet, /Open \(1\)/);
  assert.match(sheet, /Past \(2\)/);
  assert.match(sheet, /Ship/);
  pressHandlers.get('companion-native-artifact-item-2-0-dismiss')?.();
  pressHandlers.get('companion-native-artifact-item-2-0-handle')?.();
  assert.deepEqual(dismissed, [items[0]!.cardKey]);
  assert.deepEqual(selected, [items[0]!.cardKey]);
});

test('queued host card replies mark reissued and remote-replied cards pending in header, transcript, and sheet', async () => {
  const fence = (card: Record<string, unknown>) =>
    ['```farmslot-card', JSON.stringify(card), '```'].join('\n');
  const reissuedCard = {
    version: 1 as const,
    id: 'deploy-env',
    kind: 'choice' as const,
    title: 'Deploy target',
    questions: [{ id: 'q', prompt: 'Target', options: [{ label: 'Canary' }, { label: 'Prod' }] }],
  };
  const remoteCard = {
    version: 1 as const,
    kind: 'confirm' as const,
    title: 'Run migration?',
  };
  const entries = [
    {
      key: 2,
      kind: 'assistant' as const,
      text: fence(reissuedCard),
      event: {
        sessionId: 'conversation',
        generation: 'generation',
        sequence: 2,
        at: '2026-01-01T00:00:02.000Z',
        type: 'text.delta' as const,
        text: fence(reissuedCard),
      },
    },
    {
      key: 3,
      kind: 'assistant' as const,
      text: [fence(reissuedCard), fence(remoteCard)].join('\n\n'),
      event: {
        sessionId: 'conversation',
        generation: 'generation',
        sequence: 3,
        at: '2026-01-01T00:00:03.000Z',
        type: 'text.delta' as const,
        text: [fence(reissuedCard), fence(remoteCard)].join('\n\n'),
      },
    },
  ];
  const commands = [
    {
      commandId: 'other-client-msg',
      generation: 'generation',
      accepted: true,
      state: 'accepted' as const,
      queued: true,
      submitted: false,
      text: 'Hold on a second',
    },
    {
      commandId: 'card-reply-1',
      generation: 'generation',
      accepted: true,
      state: 'accepted' as const,
      queued: true,
      submitted: false,
      text: formatChoiceCardReply(reissuedCard, { q: ['Canary'] }),
    },
    {
      commandId: 'card-reply-2',
      generation: 'generation',
      accepted: true,
      state: 'accepted' as const,
      queued: true,
      submitted: false,
      text: formatConfirmCardReply(remoteCard, { decision: 'confirm' }),
    },
  ];
  const key = (entry: number, card: number) =>
    `local:conversation:${interactiveCardKeys(entries[entry]!)[card]}`;
  const localCardReceipts = {
    [key(0, 0)]: {
      phase: 'queued' as const,
      commandId: 'card-reply-1',
      summary: 'Canary',
    },
  };

  // Render the full screen with real timeline rows so header, transcript cells, and modals all run.
  const rows = nativeTimelineRows(entries);
  const header = await renderConversation('running', {
    entries,
    rows,
    commands,
    cardReceipts: localCardReceipts,
  });
  assert.match(header, /Cards \(3\)/);
  assert.doesNotMatch(header, /Cards: \d+ open/);

  // Real transcript cell wiring (`useEffectiveCardReceipts` -> `FlashList` -> `NativeTimelineCard`).
  const entry3Cell = capturedTimelineCards.find((cell) => cell.entry.key === 3);
  assert.ok(entry3Cell, 'Expected entry 3 timeline cell to render via FlashList');
  assert.equal(entry3Cell.cardSessionScope, 'local:conversation');
  assert.deepEqual(entry3Cell.cardReceipts?.[key(1, 0)], {
    phase: 'queued',
    commandId: 'card-reply-1',
    summary: 'Canary',
  });
  assert.deepEqual(entry3Cell.cardReceipts?.[key(1, 1)], {
    phase: 'queued',
    commandId: 'card-reply-2',
    summary: 'Confirmed (Confirm)',
  });
  assert.equal(
    deriveInteractiveCardPhase({ receipt: entry3Cell.cardReceipts?.[key(1, 0)] }),
    'queued',
  );
  assert.equal(
    deriveInteractiveCardPhase({ receipt: entry3Cell.cardReceipts?.[key(1, 1)] }),
    'queued',
  );

  // Real Cards sheet wiring using the exact `artifacts` array passed from `useConversationScreenMeta`.
  assert.ok(capturedModalsProps, 'Expected NativeConversationModals to receive screen props');
  assert.ok(realNativeConversationModals, 'Expected real NativeConversationModals to load');
  assert.equal(capturedModalsProps.artifacts.length, 3);
  const sheet = renderToStaticMarkup(
    React.createElement(realNativeConversationModals, {
      ...capturedModalsProps,
      artifactsOpen: true,
    }),
  );
  assert.match(sheet, /Open \(0\)/);
  assert.match(sheet, /Past \(3\)/);
  assert.match(sheet, /Queued/);
  assert.doesNotMatch(sheet, /-dismiss"/);
});

test('header renders live context fill pill only when real usage exists on session events', async () => {
  const withoutUsage = await renderConversation('idle');
  assert.doesNotMatch(withoutUsage, /companion-native-context-meter-toggle/);

  const withUsage = await renderConversation('idle', {
    events: [
      {
        sessionId: 'conversation',
        generation: 'generation',
        sequence: 3,
        at: '2026-12-03T00:00:03.000Z',
        type: 'turn.usage',
        usage: {
          context: { used: 84_000, size: 200_000 },
          inputTokens: 80_000,
          outputTokens: 4_000,
        },
      },
    ],
  });
  assert.match(withUsage, /companion-native-context-meter-toggle/);
  assert.match(withUsage, /42%/);
});

test('native session picker badges Co-Pilot session and routes its tap to Co-Pilot instead of raw native view', async () => {
  const copilotSession: NativeSessionInfo = {
    id: 'copilot-sess-1',
    generation: 'g1',
    hostPid: 100,
    processStopped: false,
    runner: 'pi',
    model: 'localsparks/deepseek',
    nativeSessionId: 'native-cp-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: profile.accountContextId,
    cwd: '/Users/dev/farmslot',
    executable: '/runner/pi',
    version: '1.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  const standaloneSession: NativeSessionInfo = {
    ...copilotSession,
    id: 'standalone-sess-2',
    runner: 'claude',
    model: 'opus',
    executionNodeId: 'mini',
  };

  let copilotOpens = 0;
  const selectedIds: string[] = [];
  const markup = await renderConversation(
    'idle',
    {
      session: undefined,
      sessions: [copilotSession, standaloneSession],
    },
    {
      selected: false,
      copilotNativeSession: { sessionId: 'copilot-sess-1', executionNodeId: 'local' },
      onOpenCopilot: () => {
        copilotOpens += 1;
      },
      onSelect: (session) => {
        selectedIds.push(session.id);
      },
    },
  );

  assert.match(markup, /companion-native-session-copilot-badge-copilot-sess-1[^>]*><span>Co-Pilot/);
  assert.match(
    markup,
    /companion-native-session-copilot-hint-copilot-sess-1[^>]*>Managed by Co-Pilot tab · Tap to open in Co-Pilot/,
  );
  assert.doesNotMatch(markup, /companion-native-session-copilot-badge-standalone-sess-2/);
  assert.doesNotMatch(markup, /companion-native-session-copilot-hint-standalone-sess-2/);

  pressHandlers.get('companion-native-session-copilot-sess-1')?.();
  assert.equal(copilotOpens, 1);
  assert.deepEqual(selectedIds, []);

  pressHandlers.get('companion-native-session-standalone-sess-2')?.();
  assert.equal(copilotOpens, 1);
  assert.deepEqual(selectedIds, ['standalone-sess-2']);

  // While Co-Pilot status is still loading on cold start, picker rows stay disabled
  // so a fast tap cannot open Co-Pilot as a raw standalone native session.
  let pendingCopilotOpens = 0;
  const pendingSelectedIds: string[] = [];
  const pendingMarkup = await renderConversation(
    'idle',
    {
      session: undefined,
      sessions: [copilotSession, standaloneSession],
    },
    {
      selected: false,
      copilotNativeSession: undefined,
      copilotIdentityPending: true,
      onOpenCopilot: () => {
        pendingCopilotOpens += 1;
      },
      onSelect: (session) => {
        pendingSelectedIds.push(session.id);
      },
    },
  );
  assert.match(pendingMarkup, /companion-native-copilot-checking[^>]*>Checking Co-Pilot session…/);
  assert.match(pendingMarkup, /data-testid="companion-native-session-copilot-sess-1"[^>]*disabled/);
  pressHandlers.get('companion-native-session-copilot-sess-1')?.();
  assert.equal(pendingCopilotOpens, 0);
  assert.deepEqual(pendingSelectedIds, []);
});

test('composer wires attachment onAnnotate and ImageAnnotatorModal appends formatted feedback to draft', async () => {
  resetCapturedAnnotatorState();
  const drafts: string[] = [];
  const imageAttachment: import('../../lib/native-attachments').CompanionDraftAttachment = {
    attachmentId: 'att-img-1',
    filename: 'checkout.png',
    mimeType: 'image/png',
    kind: 'image',
    byteLength: 1024,
    base64: 'iVBORw0KGgo=',
    previewUri: 'file:///tmp/checkout.png',
    status: 'uploaded',
    progress: 1,
  };

  await renderConversation(
    'idle',
    {
      draft: 'Check layout on iPhone SE.',
      attachments: [imageAttachment],
    },
    {
      actions: {
        setDraft: (value: string) => drafts.push(value),
      },
    },
  );

  assert.ok(capturedAnnotatorState.attachmentStripProps?.onAnnotate);
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.visible, false);
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.primaryActionLabel, 'Add to draft');

  // Submitting formatted visual feedback appends cleanly to the existing composer draft
  capturedAnnotatorState.imageAnnotatorProps?.onSubmit?.({
    markdown:
      '### Visual feedback: `checkout.png`\n\n**Annotations:**\n1. **Point** `(x=0.50, y=0.20)` — Move CTA up',
    workerMessage: 'Operator visual feedback',
    annotations: [],
    overallNote: '',
  });
  assert.deepEqual(drafts, [
    'Check layout on iPhone SE.\n\n### Visual feedback: `checkout.png`\n\n**Annotations:**\n1. **Point** `(x=0.50, y=0.20)` — Move CTA up',
  ]);
});

test('composer renders 1-tap live slot capture button, sends annotated screenshot directly, and surfaces unavailable reason', async () => {
  resetCapturedAnnotatorState();
  pressHandlers.clear();

  let captureCalls = 0;
  let consumedCalls = 0;
  let dismissedCalls = 0;
  let openedEvidence = 0;
  const attachedPayloads: Array<{ payload: unknown; options?: unknown }> = [];
  const sentMessages: Array<{ delivery?: string; text?: string }> = [];

  const liveCapture: import('../slot-workspace/use-slot-live-screenshot').SlotLiveScreenshotBridge =
    {
      capturing: false,
      capture: {
        slotId: 'worker-a-ios-1',
        runId: 'run-77',
        uri: 'file:///tmp/cache/slot-capture-mm-1.png',
        cacheFileUri: 'file:///tmp/cache/slot-capture-mm-1.png',
        filename: 'slot-capture-mm-1.png',
        mimeType: 'image/png',
        base64: 'iVBORw0KGgo=',
        width: 1179,
        height: 2556,
        targetLabel: 'iOS · mm-1',
        source: 'ios',
        capturedAt: '2026-12-03T10:15:30.000Z',
      },
      unavailableReason: null,
      captureNow: async () => {
        captureCalls += 1;
      },
      dismissError: () => {
        dismissedCalls += 1;
      },
      consumeCapture: () => {
        consumedCalls += 1;
      },
      cancelCapture: () => undefined,
    };

  const markup = await renderConversation(
    'idle',
    { draft: 'Fix header spacing.', canSendInput: true },
    {
      liveSlotCapture: liveCapture,
      onOpenSlotEvidence: () => {
        openedEvidence += 1;
      },
      actions: {
        addAttachment: (payload: unknown, options?: unknown) => {
          attachedPayloads.push({ payload, options });
        },
        send: async (delivery?: 'steer', overrideText?: string) => {
          sentMessages.push({ delivery, text: overrideText });
          return true;
        },
      },
    },
  );

  assert.match(markup, /data-testid="companion-native-capture-screen-button"/);
  assert.match(markup, /data-testid="mock-image-annotator-modal"/);
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.visible, true);
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.primaryActionLabel, 'Send');
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.primaryActionDisabledReason, null);
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.secondaryActionLabel, 'Add to draft');
  assert.deepEqual(capturedAnnotatorState.imageAnnotatorProps?.target, {
    uri: 'file:///tmp/cache/slot-capture-mm-1.png',
    label: 'iOS · mm-1',
    width: 1179,
    height: 2556,
    runId: 'run-77',
  });

  pressHandlers.get('companion-native-capture-screen-button')?.();
  assert.equal(captureCalls, 1);

  await capturedAnnotatorState.imageAnnotatorProps?.onSubmit?.({
    markdown: '### Visual feedback: `iOS · mm-1`\n\n**Overall note:** Tighten header gap',
    workerMessage: 'Operator visual feedback',
    annotations: [],
    overallNote: 'Tighten header gap',
  });

  assert.equal(consumedCalls, 1);
  assert.equal(attachedPayloads.length, 1);
  assert.deepEqual(attachedPayloads[0], {
    payload: {
      filename: 'slot-capture-mm-1.png',
      mimeType: 'image/png',
      base64: 'iVBORw0KGgo=',
      previewUri: 'file:///tmp/cache/slot-capture-mm-1.png',
    },
    options: { deferUpload: true },
  });
  assert.deepEqual(sentMessages, [
    {
      delivery: undefined,
      text: 'Fix header spacing.\n\n### Visual feedback: `iOS · mm-1`\n\n**Overall note:** Tighten header gap',
    },
  ]);

  // Unavailable target renders inline error banner with Pick photo + Evidence + dismiss actions.
  pressHandlers.clear();
  const errorMarkup = await renderConversation(
    'idle',
    {},
    {
      liveSlotCapture: {
        ...liveCapture,
        capture: null,
        unavailableReason: 'iOS · mm-1 is not booted.',
      },
      onOpenSlotEvidence: () => {
        openedEvidence += 1;
      },
    },
  );
  assert.match(errorMarkup, /data-testid="companion-native-capture-error"/);
  assert.match(errorMarkup, /iOS · mm-1 is not booted/);
  assert.match(errorMarkup, /data-testid="companion-native-capture-error-pick-photo"/);
  assert.match(errorMarkup, /data-testid="companion-native-capture-error-evidence"/);
  pressHandlers.get('companion-native-capture-error-evidence')?.();
  assert.equal(dismissedCalls, 1);
  assert.equal(openedEvidence, 1);

  // Attachment limit reached disables Send and omits silent downgrade to text-only draft.
  resetCapturedAnnotatorState();
  const fullAttachments = Array.from({ length: NATIVE_ATTACHMENT_MAX_COUNT }, (_, idx) => ({
    attachmentId: `att-${idx}`,
    filename: `img-${idx}.png`,
    mimeType: 'image/png' as const,
    kind: 'image' as const,
    byteLength: 128,
    base64: 'iVBORw0KGgo=',
    status: 'uploaded' as const,
    progress: 1,
  }));
  await renderConversation(
    'idle',
    { canSendInput: true, attachments: fullAttachments },
    { liveSlotCapture: liveCapture },
  );
  assert.match(
    capturedAnnotatorState.imageAnnotatorProps?.primaryActionDisabledReason ?? '',
    /Attachment limit/,
  );
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.secondaryActionLabel, undefined);

  // Text-only model explicitly labels actions as notes-only rather than silently dropping the image.
  resetCapturedAnnotatorState();
  await renderConversation(
    'idle',
    {
      canSendInput: true,
      multimodal: { supported: false, kinds: [], reason: 'Text-only model' },
    },
    { liveSlotCapture: liveCapture },
  );
  assert.equal(capturedAnnotatorState.imageAnnotatorProps?.primaryActionLabel, 'Send notes only');
  assert.equal(
    capturedAnnotatorState.imageAnnotatorProps?.secondaryActionLabel,
    'Add notes to draft',
  );

  // Read-only conversation disables the live capture trigger button.
  const readOnlyMarkup = await renderConversation(
    'idle',
    { writable: false },
    { liveSlotCapture: { ...liveCapture, capture: null } },
  );
  assert.match(readOnlyMarkup, /data-testid="companion-native-capture-screen-button"[^>]*disabled/);
});

test('composer renders quick-steer chips and live activity pill contextually and hides chips when typing', async () => {
  const sentPrompts: string[] = [];
  const drafts: string[] = [];
  let stopCalls = 0;

  const idleMarkup = await renderConversation(
    'idle',
    { draft: '', canSendInput: true },
    {
      actions: {
        send: async (_delivery, overrideText) => {
          if (overrideText) sentPrompts.push(overrideText);
          return true;
        },
        setDraft: (value) => drafts.push(value),
      },
    },
  );
  assert.match(idleMarkup, /data-testid="companion-native-quick-steer-bar"/);
  assert.match(idleMarkup, /data-testid="companion-native-quick-steer-chip-session-progress"/);
  assert.match(idleMarkup, /data-testid="companion-native-quick-steer-chip-session-verify"/);
  assert.doesNotMatch(idleMarkup, /data-testid="companion-native-live-activity-pill"/);

  pressHandlers.get('companion-native-quick-steer-chip-session-progress')?.();
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0]!, /Summarize what you have completed/);

  // Falls back to prefilling draft when canSendInput is false
  await renderConversation(
    'idle',
    { draft: '', canSendInput: false },
    {
      actions: {
        setDraft: (value) => drafts.push(value),
      },
    },
  );
  pressHandlers.get('companion-native-quick-steer-chip-session-verify')?.();
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!, /typecheck, lint, and tests/);

  const typingMarkup = await renderConversation('idle', { draft: 'Working on a message' });
  assert.doesNotMatch(typingMarkup, /data-testid="companion-native-quick-steer-bar"/);

  const runningMarkup = await renderConversation(
    'running',
    {
      draft: '',
      canStop: true,
      work: { since: Date.now() - 14_000, tool: 'Run yarn test' },
    },
    {
      actions: {
        stop: async () => {
          stopCalls += 1;
        },
      },
    },
  );
  assert.match(runningMarkup, /data-testid="companion-native-live-activity-pill"/);
  assert.match(runningMarkup, /Run yarn test/);
  assert.match(runningMarkup, /data-testid="companion-native-live-activity-elapsed"/);
  assert.match(runningMarkup, /data-testid="companion-native-quick-steer-chip-status"/);
  assert.match(runningMarkup, /data-testid="companion-native-quick-steer-chip-steer"/);
  assert.match(runningMarkup, /data-testid="companion-native-quick-steer-chip-stop"/);

  pressHandlers.get('companion-native-quick-steer-chip-stop')?.();
  assert.equal(stopCalls, 1);
});

test('inline header renders compact watch pin button when onToggleWatch is provided and omits it when absent', async () => {
  let toggles = 0;

  const withoutWatch = await renderConversation('idle', {}, { embedded: true });
  assert.doesNotMatch(withoutWatch, /data-testid="companion-native-watch-toggle"/);

  const unwatched = await renderConversation(
    'idle',
    {},
    {
      embedded: true,
      watched: false,
      onToggleWatch: () => {
        toggles += 1;
      },
    },
  );
  assert.match(unwatched, /data-testid="companion-native-watch-toggle"/);
  assert.match(unwatched, /data-icon="star-outline"/);
  pressHandlers.get('companion-native-watch-toggle')?.();
  assert.equal(toggles, 1);

  const watchedMarkup = await renderConversation(
    'idle',
    {},
    {
      embedded: true,
      watched: true,
      onToggleWatch: () => undefined,
    },
  );
  assert.match(watchedMarkup, /data-icon="star"/);
});

test('header renders session liveness pill across live, tool, stale, and idle states', async (t) => {
  const baseMs = Date.parse('2026-12-06T20:00:00.000Z');
  let fakeNow = baseMs + 15_000;
  t.mock.method(Date, 'now', () => fakeNow);

  const withoutEvents = await renderConversation('running', { events: [] });
  assert.doesNotMatch(withoutEvents, /data-testid="native-conversation-liveness"/);

  const liveMarkup = await renderConversation('running', {
    events: [
      {
        sessionId: 'session-1',
        sequence: 1,
        generation: 'gen-1',
        at: new Date(baseMs).toISOString(),
        type: 'text.delta',
        text: 'Working',
      },
    ],
  });
  assert.match(liveMarkup, /data-testid="native-conversation-liveness"/);
  assert.match(liveMarkup, /Live · 15s ago/);

  fakeNow = baseMs + 4 * 60_000;
  const toolMarkup = await renderConversation('running', {
    events: [
      {
        sessionId: 'session-1',
        sequence: 1,
        generation: 'gen-1',
        at: new Date(baseMs).toISOString(),
        type: 'tool.started',
        nativeId: 'call-1',
        tool: { name: 'bash' },
      },
    ],
  });
  assert.match(toolMarkup, /data-testid="native-conversation-liveness"/);
  assert.match(toolMarkup, /Running bash · 4m ago/);

  fakeNow = baseMs + 12 * 60_000;
  const staleMarkup = await renderConversation('running', {
    events: [
      {
        sessionId: 'session-1',
        sequence: 1,
        generation: 'gen-1',
        at: new Date(baseMs).toISOString(),
        type: 'text.delta',
        text: 'Silent',
      },
    ],
  });
  assert.match(staleMarkup, /Stale\? · 12m ago/);

  // Disconnected hides the liveness pill so offline connections never masquerade as stalled sessions.
  const offlineMarkup = await renderConversation('running', {
    connected: false,
    events: [
      {
        sessionId: 'session-1',
        sequence: 1,
        generation: 'gen-1',
        at: new Date(baseMs).toISOString(),
        type: 'text.delta',
        text: 'Silent',
      },
    ],
  });
  assert.doesNotMatch(offlineMarkup, /data-testid="native-conversation-liveness"/);

  fakeNow = baseMs + 5 * 60_000;
  const idleMarkup = await renderConversation('idle', {
    events: [
      {
        sessionId: 'session-1',
        sequence: 1,
        generation: 'gen-1',
        at: new Date(baseMs).toISOString(),
        type: 'turn.completed',
      },
    ],
  });
  assert.match(idleMarkup, /Last · 5m ago/);
});

test('renders pinned opening prompt banner only when evicted and optional session instructions when present', async () => {
  const openingPrompt = {
    commandId: 'cmd-start',
    sequence: 2,
    text: 'Audit all native session timelines for prompt retention',
    at: '2026-12-07T00:00:00Z',
  };

  // Short conversation: opening prompt is already in active events, so banner stays hidden.
  const shortMarkup = await renderConversation('idle', {
    events: [
      {
        sessionId: 'conversation',
        sequence: 2,
        generation: 'generation',
        at: '2026-12-07T00:00:00Z',
        type: 'command.submitted',
        commandId: 'cmd-start',
        text: openingPrompt.text,
      },
    ],
    historyObservation: {
      status: 'ready',
      data: {
        session: {
          id: 'conversation',
          generation: 'generation',
          hostPid: 1,
          runner: 'codex',
          nativeSessionId: 'native-conversation',
          ownerPrincipalId: 'owner',
          executionNodeId: 'local',
          accountContextId: profile.accountContextId,
          cwd: '/workspace',
          executable: '/runner/codex',
          version: 'current',
          mode: 'default',
          accountMode: 'native',
          state: 'idle',
          capabilities: {
            modes: ['default'],
            streaming: true,
            tools: true,
            approvals: true,
            questions: true,
            interrupt: true,
            resume: true,
          },
        },
        events: [],
        commands: [],
        pendingRequests: [],
        cursor: 2,
        hasMore: false,
        historyBefore: 0,
        truncated: false,
        openingPrompt,
        historyRead: { pageReadCount: 0, pageAfters: [] },
        retainedBytes: 0,
      },
    },
  });
  assert.doesNotMatch(shortMarkup, /data-testid="native-opening-prompt"/);
  assert.doesNotMatch(shortMarkup, /data-testid="native-session-instructions"/);

  // Evicted conversation + workspace instruction sources: both cards render cleanly.
  const evictedMarkup = await renderConversation('running', {
    session: {
      id: 'conversation',
      generation: 'generation',
      hostPid: 1,
      runner: 'codex',
      nativeSessionId: 'native-conversation',
      ownerPrincipalId: 'owner',
      executionNodeId: 'local',
      accountContextId: profile.accountContextId,
      profileId: profile.id,
      cwd: '/workspace',
      executable: '/runner/codex',
      version: 'current',
      mode: 'default',
      accountMode: 'native',
      state: 'running',
      instructions: {
        sources: ['AGENTS.md', 'CLAUDE.md'],
        systemPrompt: 'Follow repository architecture conventions.',
      },
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events: [
      {
        sessionId: 'conversation',
        sequence: 420,
        generation: 'generation',
        at: '2026-12-07T00:05:00Z',
        type: 'text.delta',
        commandId: 'cmd-start',
        text: 'Completed audit.',
      },
    ],
    historyObservation: {
      status: 'ready',
      data: {
        session: {
          id: 'conversation',
          generation: 'generation',
          hostPid: 1,
          runner: 'codex',
          nativeSessionId: 'native-conversation',
          ownerPrincipalId: 'owner',
          executionNodeId: 'local',
          accountContextId: profile.accountContextId,
          cwd: '/workspace',
          executable: '/runner/codex',
          version: 'current',
          mode: 'default',
          accountMode: 'native',
          state: 'running',
          capabilities: {
            modes: ['default'],
            streaming: true,
            tools: true,
            approvals: true,
            questions: true,
            interrupt: true,
            resume: true,
          },
        },
        events: [],
        commands: [],
        pendingRequests: [],
        cursor: 420,
        hasMore: false,
        historyBefore: 20,
        truncated: true,
        openingPrompt,
        historyRead: { pageReadCount: 0, pageAfters: [] },
        retainedBytes: 0,
      },
    },
  });
  assert.match(evictedMarkup, /data-testid="native-opening-prompt"/);
  assert.match(evictedMarkup, /Started with/);
  assert.match(evictedMarkup, /Audit all native session timelines for prompt retention/);
  assert.match(evictedMarkup, /data-testid="native-session-instructions"/);
  assert.match(evictedMarkup, /Instructions \(2\)/);
});

test('a large paste into the composer leaves the field for a chip; typing and short pastes stay', async () => {
  const collapsed: string[][] = [];
  const typed: string[] = [];
  const actions = {
    collapsePaste: (text: string, rest: string) => void collapsed.push([text, rest]),
    setDraft: (value: string) => void typed.push(value),
  };
  await renderConversation('idle', { draft: 'see ' }, { actions });
  assert(changeDraft);
  const wall = 'a\nb\nc\nd\ne\nf';
  changeDraft('see t');
  changeDraft('see two\nlines');
  assert.deepEqual(collapsed, []);
  changeDraft(`see ${wall}`);
  assert.deepEqual(collapsed, [[wall, 'see ']]);
  assert.deepEqual(typed, ['see t', 'see two\nlines']);
});

test('the composer shows the reply target and pasted texts, and drops each on request', async () => {
  const dropped: unknown[] = [];
  const markup = await renderConversation(
    'idle',
    {
      canSendInput: true,
      canSend: true,
      pastes: [{ id: 'p1', text: 'a\nb\nc\nd\ne\nf' }],
      reply: { author: 'assistant', label: 'Codex', preview: 'Which log?', quote: 'Which log?' },
    },
    {
      actions: {
        setReply: (reply) => void dropped.push(reply),
        removePaste: (id) => void dropped.push(id),
      },
    },
  );
  const [, composer = ''] = markup.split('data-testid="companion-native-reply-banner"');
  assert.match(composer, /Replying to Codex[\s\S]*Which log\?/);
  assert.match(composer, /companion-native-paste-open-p1[\s\S]*Pasted text · 6 lines/);
  assert.match(composer, /companion-native-draft/, 'both sit above the text field');
  pressHandlers.get('companion-native-reply-cancel')?.();
  pressHandlers.get('companion-native-paste-remove-p1')?.();
  assert.deepEqual(dropped, [undefined, 'p1']);
});

test('messages offer Reply only where a message can be sent', async () => {
  const entry = {
    key: 1,
    kind: 'assistant' as const,
    text: 'Done.',
    event: {
      sequence: 1,
      sessionId: 'conversation',
      generation: 'generation',
      type: 'text.delta' as const,
      at: '2026-12-23T00:00:00Z',
      text: 'Done.',
    },
  };
  const replies: unknown[] = [];
  const setReply = (reply: unknown) => void replies.push(reply);
  await renderConversation(
    'idle',
    { entries: [entry], rows: nativeTimelineRows([entry]) },
    { actions: { setReply } },
  );
  capturedTimelineCards[0]?.onReply?.('assistant', 'Codex', 'Done.');
  assert.deepEqual(replies, [
    { author: 'assistant', label: 'Codex', preview: 'Done.', quote: 'Done.' },
  ]);
  await renderConversation('closed', { entries: [entry], rows: nativeTimelineRows([entry]) });
  assert.equal(capturedTimelineCards.length, 1);
  assert.equal(capturedTimelineCards[0]?.onReply, undefined);
});
