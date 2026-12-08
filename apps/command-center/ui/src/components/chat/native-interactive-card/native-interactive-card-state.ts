import { LitElement } from 'lit';
import { property, state } from 'lit/decorators.js';

import {
  deriveInteractiveCardPhase,
  type FleetStatus,
  type InteractiveCardPhase,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  type NativeInteractiveCard,
  type RunCreateParams,
  type WorkerTransport,
} from '@farmslot/protocol';
import type { ReviewDispatchCatalog, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { MediaPinScope } from '../../../artifact-url.js';
import { DiffTestFilterController } from '../../shared/diff-test-filter-controller.js';

import type {
  FocusableHandle,
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from './native-interactive-card-types.js';

export abstract class NativeInteractiveCardState extends LitElement {
  @property({ attribute: false }) card?: NativeInteractiveCard;
  @property() cardKey = '';
  @property({ type: Boolean }) disabled = false;
  @property({ type: Boolean }) superseded = false;
  @property() disabledReason = '';
  @property({ attribute: false }) receipt?: InteractiveCardReceipt;
  @property({ attribute: false }) fleet?: FleetStatus | null;
  @property({ attribute: false }) projects?: readonly string[];
  @property({ attribute: false }) modelCatalog?: ReviewDispatchCatalog;
  @property({ type: Boolean }) discoverModels = true;
  @property({ attribute: false }) onSubmitReply?: (
    detail: NativeInteractiveCardSubmitDetail,
  ) => Promise<NativeInteractiveCardSubmitOutcome> | NativeInteractiveCardSubmitOutcome;
  @property({ attribute: false }) onDispatch?: (
    params: RunCreateParams,
  ) => Promise<{ runId: string } | { status: 'uncertain'; message?: string }>;
  @property({ attribute: false }) onNavigate?: (
    target: InteractiveCardTarget,
    hash: string,
  ) => void;
  @property({ attribute: false }) resolveArtifactUrl?: (item: InteractiveMediaItem) => string;

  @state() selectedOptions = new Map<string, string[]>();
  @state() customInputs = new Map<string, string>();
  @state() expandedDiffPaths = new Set<string>();
  @state() lightboxItem: InteractiveMediaItem | null = null;
  @state() lightboxScope?: MediaPinScope;
  @state() lightboxMediaFailed = false;
  @state() failedMediaKeys = new Set<string>();
  @state() gateNote = '';
  @state() confirmNote = '';
  @state() localReceipt?: InteractiveCardReceipt;
  @state() localNotifiedChat = false;
  @state() submitting = false;
  @state() dispatching = false;
  @state() error = '';

  @state() project = '';
  @state() task = '';
  @state() flow = '';
  @state() machine = '';
  @state() targetSlot = '';
  @state() transport: WorkerTransport | '' = '';
  @state() executionTemplateId = '';
  @state() qaProfileId = '';

  readonly _testFilter = new DiffTestFilterController(this);
  dispatchPicker?: ReviewDispatchViewModel;
  seededCardIdentity = '';
  lightboxTrigger: FocusableHandle | null = null;

  get effectiveReceipt(): InteractiveCardReceipt | undefined {
    if (this.localReceipt?.phase === 'dismissed') return this.localReceipt;
    return this.receipt ?? this.localReceipt;
  }

  get phase(): InteractiveCardPhase {
    return deriveInteractiveCardPhase({
      receipt: this.effectiveReceipt,
      superseded: this.superseded,
    });
  }

  get locked(): boolean {
    return this.phase !== 'open' || this.disabled || this.submitting || this.dispatching;
  }
}
