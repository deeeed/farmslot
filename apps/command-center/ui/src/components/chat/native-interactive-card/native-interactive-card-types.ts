import type {
  FleetStatus,
  InteractiveCardLink,
  InteractiveCardPhase,
  InteractiveCardReceipt,
  InteractiveCardTarget,
  InteractiveChoiceCard,
  InteractiveChoiceQuestion,
  InteractiveConfirmCard,
  InteractiveDispatchCard,
  InteractiveMediaItem,
  InteractiveReviewGateAction,
  InteractiveReviewGateCard,
  NativeInteractiveCard,
  RunCreateParams,
  WorkerTransport,
} from '@farmslot/protocol';
import type { ReviewDispatchCatalog, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { MediaPinScope } from '../../../artifact-url.js';
import type { DiffTestFilterController } from '../../shared/diff-test-filter-controller.js';

export type { MediaPinScope } from '../../../artifact-url.js';

export interface FocusableHandle {
  focus(): void;
}

export interface NativeInteractiveCardSubmitDetail {
  card: NativeInteractiveCard;
  replyText: string;
  summary: string;
}

export type NativeInteractiveCardSubmitOutcome =
  | boolean
  | { status: 'submitted' }
  | { status: 'queued'; commandId: string }
  | { status: 'failed' };

export interface NativeInteractiveCardDispatchDetail {
  card: InteractiveDispatchCard;
  runId: string;
  params: RunCreateParams;
  summary: string;
}

export interface NativeInteractiveCardDismissDetail {
  card: NativeInteractiveCard;
}

export interface NativeInteractiveCardNavigateDetail {
  card: NativeInteractiveCard;
  link: InteractiveCardLink;
  hash: string;
}

export type DispatchCardEvaluation =
  | { ok: true; params: RunCreateParams }
  | { ok: false; reason: string };

export interface NativeInteractiveCardHost {
  readonly shadowRoot: ShadowRoot | null;
  readonly updateComplete: Promise<boolean>;
  dispatchEvent(event: Event): boolean;
  requestUpdate(): void;

  card?: NativeInteractiveCard;
  cardKey: string;
  disabled: boolean;
  superseded: boolean;
  disabledReason: string;
  receipt?: InteractiveCardReceipt;
  fleet?: FleetStatus | null;
  projects?: readonly string[];
  modelCatalog?: ReviewDispatchCatalog;
  discoverModels: boolean;
  onSubmitReply?: (
    detail: NativeInteractiveCardSubmitDetail,
  ) => Promise<NativeInteractiveCardSubmitOutcome> | NativeInteractiveCardSubmitOutcome;
  onDispatch?: (
    params: RunCreateParams,
  ) => Promise<{ runId: string } | { status: 'uncertain'; message?: string }>;
  onNavigate?: (target: InteractiveCardTarget, hash: string) => void;
  resolveArtifactUrl?: (item: InteractiveMediaItem) => string;

  selectedOptions: Map<string, string[]>;
  customInputs: Map<string, string>;
  expandedDiffPaths: Set<string>;
  lightboxItem: InteractiveMediaItem | null;
  lightboxScope?: MediaPinScope;
  lightboxMediaFailed: boolean;
  failedMediaKeys: Set<string>;
  gateNote: string;
  confirmNote: string;
  localReceipt?: InteractiveCardReceipt;
  localNotifiedChat: boolean;
  submitting: boolean;
  dispatching: boolean;
  error: string;

  project: string;
  task: string;
  flow: string;
  machine: string;
  targetSlot: string;
  transport: WorkerTransport | '';
  executionTemplateId: string;
  qaProfileId: string;

  readonly _testFilter: DiffTestFilterController;
  dispatchPicker?: ReviewDispatchViewModel;
  seededCardIdentity: string;
  lightboxTrigger: FocusableHandle | null;
  readonly handleLightboxKeydown: (event: KeyboardEvent) => void;

  readonly effectiveReceipt: InteractiveCardReceipt | undefined;
  readonly phase: InteractiveCardPhase;
  readonly locked: boolean;

  toggleOption(question: InteractiveChoiceQuestion, label: string): void;
  updateCustomInput(question: InteractiveChoiceQuestion, value: string): void;
  canSubmitChoice(card: InteractiveChoiceCard): boolean;
  submitChoice(card: InteractiveChoiceCard): Promise<void>;
  confirmDispatchInChat(card: InteractiveDispatchCard): Promise<void>;
  triggerDirectDispatch(card: InteractiveDispatchCard): Promise<void>;
  notifyChatOfDispatchedRun(card: InteractiveDispatchCard, runId: string): Promise<void>;
  dismiss(card: NativeInteractiveCard): void;
  emitSubmit(detail: NativeInteractiveCardSubmitDetail): Promise<boolean>;
  handleNavigateLink(
    event: MouseEvent,
    card: NativeInteractiveCard,
    link: InteractiveCardLink,
  ): void;
  artifactUrlFor(item: InteractiveMediaItem, scope?: MediaPinScope): string;
  toggleDiffPath(filePath: string): void;
  openLightbox(
    item: InteractiveMediaItem,
    scope?: MediaPinScope,
    trigger?: FocusableHandle | null,
  ): void;
  closeLightbox(restoreFocus?: boolean): void;
  markMediaFailed(mediaKey: string): void;
  clearMediaFailed(mediaKey: string): void;
  submitReviewGateAction(
    card: InteractiveReviewGateCard,
    action: InteractiveReviewGateAction,
  ): Promise<void>;
  submitConfirm(card: InteractiveConfirmCard, decision: 'confirm' | 'cancel'): Promise<void>;
}
