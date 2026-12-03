import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  deriveInteractiveCardPhase,
  type FlowType,
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  formatReviewGateCardReply,
  type InteractiveCardLink,
  type InteractiveCardPhase,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveChoiceCard,
  type InteractiveChoiceQuestion,
  type InteractiveConfirmCard,
  type InteractiveDiffCard,
  type InteractiveDiffFile,
  type InteractiveDispatchCard,
  type InteractiveDispatchSelection,
  type InteractiveMediaCard,
  type InteractiveMediaItem,
  type InteractiveNavigateCard,
  type InteractiveReviewClaimVerdict,
  type InteractiveReviewGateAction,
  type InteractiveReviewGateCard,
  type InteractiveVisualCard,
  type NativeInteractiveCard,
  resolveCommandCenterCardTarget,
  resolveConfirmCardLabels,
  type RunCreateParams,
} from '@farmslot/protocol';
import {
  defaultModelForRunner,
  type ReviewDispatchCatalog,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/sleek-select.js';
import './visual-card-viewer.js';

import { buildCommandCenterMediaArtifactUrl, type MediaPinScope } from '../../artifact-url.js';
import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import { gatewayMediaSrc, gatewayVideoSrc } from '../shared/gateway-media-src.js';
import type { SleekPickerOption } from '../shared/sleek-picker-model.js';
import type { SleekSelectChangeDetail } from '../shared/sleek-select.js';

export { buildCommandCenterMediaArtifactUrl, type MediaPinScope } from '../../artifact-url.js';

export interface FocusableHandle {
  focus(): void;
}

const KNOWN_FLOW_TYPES: readonly FlowType[] = [
  'fix-bug',
  'review-pr',
  'dev',
  'qa',
  'pr-complete',
  'update-branch',
];

const FLOW_LABELS: Record<FlowType, string> = {
  'fix-bug': 'Fix bug',
  'review-pr': 'Review PR',
  dev: 'Dev',
  qa: 'QA',
  'pr-complete': 'PR complete',
  'update-branch': 'Update branch',
};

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

export function isKnownFlowType(value: string | undefined): value is FlowType {
  return Boolean(value && (KNOWN_FLOW_TYPES as readonly string[]).includes(value));
}

/**
 * Evaluate whether a dispatch card's current settings can be executed directly via `run.create`
 * without silently dropping any operator-specified placement or flow field.
 */
export function evaluateDispatchCardRunCreate(
  selection: InteractiveDispatchSelection,
): DispatchCardEvaluation {
  const project = selection.project?.trim();
  const task = selection.task?.trim();
  if (!project || !task) {
    return { ok: false, reason: 'Project and Task are required to dispatch directly.' };
  }

  const rawFlow = selection.flow?.trim();
  if (!rawFlow || !isKnownFlowType(rawFlow)) {
    return {
      ok: false,
      reason: 'Select a supported flow to dispatch directly, or use Confirm in chat.',
    };
  }
  const flowType: FlowType = rawFlow;
  const runner = selection.runner?.trim() || undefined;
  const model = selection.model?.trim() || undefined;
  const effort = selection.effort?.trim() || undefined;
  const slot = selection.slot?.trim() || undefined;
  const machine = selection.machine?.trim() || undefined;

  if (flowType === 'review-pr') {
    if (slot) {
      return {
        ok: false,
        reason:
          'Review PR direct dispatch targets a machine, not a slot — clear Slot or use Confirm in chat.',
      };
    }
    if (!machine) {
      return {
        ok: false,
        reason: 'Specify a Machine for Review PR direct dispatch, or use Confirm in chat.',
      };
    }
    if (!runner || !model) {
      return {
        ok: false,
        reason: 'Select an explicit Runner and Model for Review PR direct dispatch.',
      };
    }
    return {
      ok: true,
      params: {
        flowType,
        project,
        ticketOrPr: task,
        runner,
        model,
        ...(effort ? { effort } : {}),
        reviewWorkspaceTarget: { machine },
      },
    };
  }

  if (machine) {
    return {
      ok: false,
      reason:
        'Machine-only targeting is not supported for this flow on direct dispatch — clear Machine (use Slot) or use Confirm in chat.',
    };
  }

  return {
    ok: true,
    params: {
      flowType,
      project,
      ticketOrPr: task,
      ...(runner ? { runner } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(slot ? { slotId: slot } : {}),
    },
  };
}

export function buildDispatchCardRunCreateParams(
  selection: InteractiveDispatchSelection,
): RunCreateParams | null {
  const evaluated = evaluateDispatchCardRunCreate(selection);
  return evaluated.ok ? evaluated.params : null;
}

function summarizeChoiceAnswers(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): string {
  const parts: string[] = [];
  for (const question of card.questions) {
    const picked = (answers.get(question.id) ?? []).map((item) => item.trim()).filter(Boolean);
    if (picked.length > 0) parts.push(picked.join(', '));
  }
  return parts.join(' · ') || 'Submitted';
}

function summarizeDispatchSelection(selection: InteractiveDispatchSelection): string {
  const parts = [
    selection.project?.trim(),
    selection.task?.trim(),
    selection.flow?.trim(),
    [selection.runner?.trim(), selection.model?.trim(), selection.effort?.trim()]
      .filter(Boolean)
      .join(' / '),
    selection.slot?.trim() || selection.machine?.trim(),
  ].filter(Boolean);
  return parts.join(' · ') || 'Confirmed defaults';
}

function createSeededDispatchPicker(
  card: InteractiveDispatchCard,
  catalog?: ReviewDispatchCatalog,
): ReviewDispatchViewModel {
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    ...(catalog ? { catalog } : {}),
  });
  const row = picker.rows[0];
  if (!row) return picker;

  const requestedRunner = card.runner?.trim();
  if (requestedRunner && picker.catalog.runners.some((entry) => entry.id === requestedRunner)) {
    try {
      picker.setRunner(row.id, requestedRunner);
    } catch {
      // Fall back to default runner if catalog refuses the hint.
    }
  }

  const requestedModel = card.model?.trim();
  if (requestedModel) {
    try {
      picker.setModel(row.id, requestedModel);
    } catch {
      // Leave runner default if rejected.
    }
  }

  const requestedEffort = card.effort?.trim();
  if (
    requestedEffort &&
    picker.effortChoices(row.id).some((choice) => choice.value === requestedEffort)
  ) {
    try {
      picker.setEffort(row.id, requestedEffort);
    } catch {
      // Leave supported default if rejected.
    }
  }
  return picker;
}

@customElement('native-interactive-card')
export class NativeInteractiveCardElement extends LitElement {
  @property({ attribute: false }) card?: NativeInteractiveCard;
  @property() cardKey = '';
  @property({ type: Boolean }) disabled = false;
  @property({ type: Boolean }) superseded = false;
  @property() disabledReason = '';
  @property({ attribute: false }) receipt?: InteractiveCardReceipt;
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

  @state() private selectedOptions = new Map<string, string[]>();
  @state() private customInputs = new Map<string, string>();
  @state() private expandedDiffPaths = new Set<string>();
  @state() private lightboxItem: InteractiveMediaItem | null = null;
  @state() private lightboxScope?: MediaPinScope;
  @state() private lightboxMediaFailed = false;
  @state() private failedMediaKeys = new Set<string>();
  @state() private gateNote = '';
  @state() private confirmNote = '';
  @state() private localReceipt?: InteractiveCardReceipt;
  @state() private localNotifiedChat = false;
  @state() private submitting = false;
  @state() private dispatching = false;
  @state() private error = '';

  @state() private project = '';
  @state() private task = '';
  @state() private flow = '';
  @state() private machine = '';
  @state() private targetSlot = '';
  private readonly _testFilter = new DiffTestFilterController(this);
  private dispatchPicker?: ReviewDispatchViewModel;
  private seededCardIdentity = '';
  private lightboxTrigger: FocusableHandle | null = null;

  private readonly handleLightboxKeydown = (event: KeyboardEvent): void => {
    if (!this.lightboxItem) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.closeLightbox();
      return;
    }
    if (event.key === 'Tab') {
      const dialog = this.shadowRoot?.querySelector<HTMLElement>(
        '[data-testid="interactive-media-lightbox"]',
      );
      if (!dialog) return;
      const focusables = [
        ...dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], video[controls], [tabindex]:not([tabindex="-1"])',
        ),
      ];
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = this.shadowRoot?.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!active || active === first || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleLightboxKeydown);
    }
    this.lightboxTrigger = null;
  }

  private currentCardIdentity(): string {
    return this.card ? `${this.cardKey}::${JSON.stringify(this.card)}` : '';
  }

  static override styles = css`
    :host {
      display: block;
      margin: ${unsafeCSS(spacing.md)} 0;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    * {
      box-sizing: border-box;
    }
    .card {
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #323254;
      border-radius: ${unsafeCSS(radii.lg)};
      padding: 14px 16px;
      box-shadow: ${unsafeCSS(shadows.card)};
      display: grid;
      gap: 12px;
    }
    .card--compact {
      padding: 10px 14px;
      border-color: rgba(99, 102, 241, 0.42);
      background: rgba(99, 102, 241, 0.08);
      gap: 6px;
    }
    .card--queued {
      border-color: rgba(245, 158, 11, 0.46);
      background: rgba(245, 158, 11, 0.08);
    }
    .card--dispatched {
      border-color: rgba(0, 255, 136, 0.36);
      background: rgba(0, 255, 136, 0.06);
    }
    .card--muted {
      border-color: #2a2a44;
      background: rgba(18, 18, 30, 0.55);
      opacity: 0.84;
    }
    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }
    .header-main {
      min-width: 0;
      display: grid;
      gap: 4px;
    }
    .eyebrow-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      border: 1px solid rgba(99, 102, 241, 0.45);
      background: rgba(99, 102, 241, 0.16);
      color: ${unsafeCSS(colors.accentHover)};
      white-space: nowrap;
    }
    .pill--ok {
      border-color: rgba(0, 255, 136, 0.38);
      background: rgba(0, 255, 136, 0.12);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .pill--warn {
      border-color: rgba(245, 158, 11, 0.48);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .pill--muted {
      border-color: #35355a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .pill--badge {
      border-color: #35355a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      text-transform: none;
      letter-spacing: 0;
      font-weight: 600;
    }
    .title {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeMd)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
      line-height: 1.35;
    }
    .detail {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.45;
      white-space: pre-wrap;
    }
    .question {
      display: grid;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid #24243e;
    }
    .question:first-of-type {
      padding-top: 0;
      border-top: 0;
    }
    .question-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .question-prompt {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .question-hint {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .option-list {
      display: grid;
      gap: 8px;
    }
    .option-card {
      width: 100%;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 10px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2d2d4a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      text-align: left;
      cursor: pointer;
      font: inherit;
      transition:
        border-color 0.14s ease,
        background 0.14s ease,
        box-shadow 0.14s ease;
    }
    .option-card:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .option-card:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .option-card.selected {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.18);
      box-shadow: 0 0 0 1px rgba(129, 140, 248, 0.35);
    }
    .option-card:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .indicator {
      flex: none;
      width: 16px;
      height: 16px;
      margin-top: 2px;
      border: 1.5px solid #55557a;
      border-radius: 999px;
      display: inline-grid;
      place-items: center;
      font-size: 10px;
      font-weight: 700;
      color: ${unsafeCSS(colors.bgBase)};
      background: transparent;
    }
    .indicator--multi {
      border-radius: 4px;
    }
    .option-card.selected .indicator {
      border-color: ${unsafeCSS(colors.accentHover)};
      background: ${unsafeCSS(colors.accent)};
      color: #ffffff;
    }
    .option-body {
      min-width: 0;
      flex: 1;
      display: grid;
      gap: 3px;
    }
    .option-top {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .option-label {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .option-desc {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.4;
    }
    .custom-input,
    .field-input {
      width: 100%;
      padding: 7px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #30304d;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    .custom-input:focus,
    .field-input:focus {
      outline: none;
      border-color: ${unsafeCSS(colors.accent)};
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.24);
    }
    .custom-input:disabled,
    .field-input:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .dispatch-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
    }
    .field {
      display: grid;
      gap: 4px;
      min-width: 0;
    }
    .field--wide {
      grid-column: 1 / -1;
    }
    .field-label {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .picker-wrap {
      padding: 10px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #262642;
      background: rgba(10, 10, 18, 0.55);
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding-top: 4px;
    }
    .actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .btn {
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      padding: 7px 13px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      cursor: pointer;
      transition:
        border-color 0.14s ease,
        background 0.14s ease;
    }
    .btn:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .btn:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .btn--primary {
      background: rgba(99, 102, 241, 0.26);
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .btn--primary:hover:not(:disabled) {
      background: rgba(99, 102, 241, 0.38);
    }
    .btn--dispatch {
      background: rgba(0, 255, 136, 0.14);
      border-color: rgba(0, 255, 136, 0.45);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .btn--dispatch:hover:not(:disabled) {
      background: rgba(0, 255, 136, 0.24);
    }
    .btn--ghost {
      background: transparent;
      border-color: #2b2b46;
      color: ${unsafeCSS(colors.textSecondary)};
      font-weight: 500;
    }
    .btn--ghost:hover:not(:disabled) {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: #46466d;
      background: rgba(255, 255, 255, 0.04);
    }
    .summary-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    .summary-text {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
      overflow-wrap: anywhere;
    }
    .run-link {
      color: ${unsafeCSS(colors.statusOk)};
      text-decoration: underline;
      text-underline-offset: 2px;
      font-weight: 600;
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    .run-link:hover {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .nav-links {
      display: grid;
      gap: 6px;
    }
    .nav-link {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2e2e4f;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      text-decoration: none;
      transition:
        border-color 0.14s ease,
        background 0.14s ease;
    }
    .nav-link:hover {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .nav-link:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .nav-link-body {
      display: grid;
      gap: 2px;
      min-width: 0;
    }
    .nav-link-label {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      color: ${unsafeCSS(colors.accentHover)};
    }
    .nav-link-desc {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.35;
    }
    .nav-link-arrow {
      flex: none;
      font-size: 12px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .muted {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .error {
      font-size: 11px;
      color: ${unsafeCSS(colors.statusFail)};
    }
    .pill--fail {
      border-color: rgba(255, 68, 102, 0.48);
      background: rgba(255, 68, 102, 0.14);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .btn--danger {
      background: rgba(255, 68, 102, 0.16);
      border-color: rgba(255, 68, 102, 0.5);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .btn--danger:hover:not(:disabled) {
      background: rgba(255, 68, 102, 0.28);
    }
    .card--confirm-info {
      border-left: 3px solid ${unsafeCSS(colors.accent)};
    }
    .card--confirm-warning {
      border-left: 3px solid ${unsafeCSS(colors.lifecycleBusy)};
    }
    .card--confirm-destructive {
      border-left: 3px solid ${unsafeCSS(colors.statusFail)};
    }
    .media-strip {
      display: flex;
      gap: 10px;
      overflow-x: auto;
      padding-bottom: 4px;
    }
    .media-tile {
      flex: 0 0 184px;
      display: grid;
      gap: 6px;
      padding: 8px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2e2e4f;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      text-align: left;
      cursor: pointer;
      font: inherit;
      transition:
        border-color 0.14s ease,
        background 0.14s ease;
    }
    .media-tile:hover {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .media-tile:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .media-thumb-wrap {
      position: relative;
      width: 100%;
      height: 112px;
      border-radius: ${unsafeCSS(radii.sm)};
      overflow: hidden;
      background: #0b0b14;
      border: 1px solid #22223a;
      display: grid;
      place-items: center;
    }
    .media-thumb {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .media-video-poster {
      width: 100%;
      height: 100%;
      display: grid;
      place-items: center;
      align-content: center;
      gap: 6px;
      background: radial-gradient(circle at center, rgba(99, 102, 241, 0.22), #0b0b14 75%);
    }
    .media-video-play {
      width: 34px;
      height: 34px;
      border-radius: 999px;
      display: inline-grid;
      place-items: center;
      border: 1px solid rgba(129, 140, 248, 0.55);
      background: rgba(99, 102, 241, 0.24);
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 13px;
    }
    .media-video-meta {
      font-size: 10px;
      font-weight: 600;
      color: ${unsafeCSS(colors.textSecondary)};
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .media-kind-badge {
      position: absolute;
      right: 6px;
      top: 6px;
      padding: 2px 6px;
      border-radius: 999px;
      background: rgba(10, 10, 18, 0.82);
      border: 1px solid rgba(255, 255, 255, 0.16);
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .media-label {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .media-caption {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.35;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .lightbox-backdrop {
      position: fixed;
      inset: 0;
      z-index: 1200;
      background: rgba(6, 6, 12, 0.86);
      display: grid;
      place-items: center;
      padding: 20px;
    }
    .lightbox-dialog {
      width: min(920px, 100%);
      max-height: 90vh;
      overflow: auto;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #3a3a64;
      border-radius: ${unsafeCSS(radii.lg)};
      padding: 16px;
      display: grid;
      gap: 12px;
      box-shadow: ${unsafeCSS(shadows.card)};
    }
    .lightbox-media-frame {
      position: relative;
      display: grid;
      place-items: center;
      min-height: 160px;
      border-radius: ${unsafeCSS(radii.md)};
      background: #090910;
      overflow: hidden;
    }
    .lightbox-media {
      width: 100%;
      max-height: 68vh;
      object-fit: contain;
      border-radius: ${unsafeCSS(radii.md)};
      background: #090910;
    }
    .media-hidden {
      opacity: 0;
      pointer-events: none;
    }
    .media-unavailable {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      align-content: center;
      gap: 4px;
      padding: 8px;
      text-align: center;
      font-size: 11px;
      font-weight: 600;
      color: ${unsafeCSS(colors.lifecycleBusy)};
      background: rgba(16, 16, 28, 0.92);
    }
    .lightbox-error {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 20px 16px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid rgba(245, 158, 11, 0.45);
      background: rgba(16, 16, 28, 0.94);
      color: ${unsafeCSS(colors.lifecycleBusy)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      text-align: center;
    }
    .diff-stat-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      border: 1px solid #303052;
      background: ${unsafeCSS(colors.bgCard)};
    }
    .stat-add {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .stat-del {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .diff-files {
      display: grid;
      gap: 6px;
    }
    .diff-file {
      border: 1px solid #2b2b4a;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
      overflow: hidden;
    }
    .diff-file-row {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      background: transparent;
      border: 0;
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      text-align: left;
    }
    .diff-file-row--toggle {
      cursor: pointer;
    }
    .diff-file-row--toggle:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .diff-file-main {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }
    .diff-status {
      flex: none;
      width: 18px;
      height: 18px;
      border-radius: 4px;
      display: inline-grid;
      place-items: center;
      font-size: 10px;
      font-weight: 700;
      background: rgba(99, 102, 241, 0.16);
      color: ${unsafeCSS(colors.accentHover)};
    }
    .diff-status--added {
      background: rgba(0, 255, 136, 0.14);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .diff-status--deleted {
      background: rgba(255, 68, 102, 0.14);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .diff-path {
      font-size: 12px;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .diff-counts {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 600;
    }
    .diff-snippet {
      margin: 0;
      padding: 8px 10px;
      border-top: 1px solid #24243e;
      background: #0b0b14;
      font-size: 11px;
      line-height: 1.45;
      overflow-x: auto;
      white-space: pre;
    }
    .diff-line--add {
      color: ${unsafeCSS(colors.statusOk)};
      background: rgba(0, 255, 136, 0.08);
      display: block;
    }
    .diff-line--del {
      color: ${unsafeCSS(colors.statusFail)};
      background: rgba(255, 68, 102, 0.08);
      display: block;
    }
    .diff-line--hunk {
      color: ${unsafeCSS(colors.accentHover)};
      display: block;
    }
    .diff-line--ctx {
      color: ${unsafeCSS(colors.textSecondary)};
      display: block;
    }
    .claim-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .claim-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 9px;
      border-radius: 999px;
      font-size: 11px;
      border: 1px solid #303052;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .claim-chip--proven {
      border-color: rgba(0, 255, 136, 0.38);
      background: rgba(0, 255, 136, 0.1);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .claim-chip--awaiting-review {
      border-color: rgba(245, 158, 11, 0.48);
      background: rgba(245, 158, 11, 0.12);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .claim-chip--failed {
      border-color: rgba(255, 68, 102, 0.48);
      background: rgba(255, 68, 102, 0.12);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .confirm-steps {
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      gap: 6px;
    }
    .confirm-step {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 7px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #262642;
      background: ${unsafeCSS(colors.bgCard)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textPrimary)};
      line-height: 1.4;
    }
    .confirm-step-num {
      flex: none;
      width: 18px;
      height: 18px;
      border-radius: 999px;
      background: rgba(99, 102, 241, 0.18);
      color: ${unsafeCSS(colors.accentHover)};
      font-size: 10px;
      font-weight: 700;
      display: inline-grid;
      place-items: center;
      margin-top: 1px;
    }
    .open-target-link {
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
  `;

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('receipt')) {
      const previous = changed.get('receipt') as InteractiveCardReceipt | undefined;
      if (
        (previous?.phase === 'queued' && !this.receipt && this.localReceipt?.phase === 'queued') ||
        (previous?.phase === 'dispatching' &&
          !this.receipt &&
          this.localReceipt?.phase === 'dispatching')
      ) {
        this.localReceipt = undefined;
      }
    }
    if (changed.has('card') || changed.has('cardKey')) {
      const nextIdentity = this.currentCardIdentity();
      if (nextIdentity !== this.seededCardIdentity) {
        this.seededCardIdentity = nextIdentity;
        this.selectedOptions = new Map();
        this.customInputs = new Map();
        this.expandedDiffPaths = new Set();
        this.failedMediaKeys = new Set();
        this.closeLightbox(false);
        this.gateNote = '';
        this.confirmNote = '';
        this.localReceipt = undefined;
        this.localNotifiedChat = false;
        this.error = '';
        if (this.card?.kind === 'dispatch') {
          this.project = this.card.project ?? '';
          this.task = this.card.task ?? '';
          this.flow = this.card.flow ?? '';
          this.machine = this.card.machine ?? '';
          this.targetSlot = this.card.slot ?? '';
          this.dispatchPicker = createSeededDispatchPicker(this.card, this.modelCatalog);
        } else {
          this.dispatchPicker = undefined;
        }
      }
    } else if (changed.has('modelCatalog') && this.modelCatalog && this.dispatchPicker) {
      this.dispatchPicker.setCatalog(this.modelCatalog);
    }
  }

  private get effectiveReceipt(): InteractiveCardReceipt | undefined {
    if (this.localReceipt?.phase === 'dismissed') return this.localReceipt;
    return this.receipt ?? this.localReceipt;
  }

  private get phase(): InteractiveCardPhase {
    return deriveInteractiveCardPhase({
      receipt: this.effectiveReceipt,
      superseded: this.superseded,
    });
  }

  private get locked(): boolean {
    return this.phase !== 'open' || this.disabled || this.submitting || this.dispatching;
  }

  private toggleOption(question: InteractiveChoiceQuestion, label: string): void {
    if (this.locked) return;
    const current = this.selectedOptions.get(question.id) ?? [];
    const nextMap = new Map(this.selectedOptions);
    if (question.multiSelect) {
      const next = current.includes(label)
        ? current.filter((item) => item !== label)
        : [...current, label];
      nextMap.set(question.id, next);
    } else {
      nextMap.set(question.id, [label]);
      if (this.customInputs.get(question.id)) {
        const nextCustom = new Map(this.customInputs);
        nextCustom.delete(question.id);
        this.customInputs = nextCustom;
      }
    }
    this.selectedOptions = nextMap;
    this.error = '';
  }

  private updateCustomInput(question: InteractiveChoiceQuestion, value: string): void {
    if (this.locked) return;
    const nextCustom = new Map(this.customInputs);
    nextCustom.set(question.id, value);
    this.customInputs = nextCustom;
    if (!question.multiSelect && value.trim()) {
      const nextSelected = new Map(this.selectedOptions);
      nextSelected.delete(question.id);
      this.selectedOptions = nextSelected;
    }
    this.error = '';
  }

  private resolvedChoiceAnswers(card: InteractiveChoiceCard): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const question of card.questions) {
      const custom = (this.customInputs.get(question.id) ?? '').trim();
      const picked = this.selectedOptions.get(question.id) ?? [];
      if (question.multiSelect) {
        const combined = [...picked];
        if (custom && !combined.includes(custom)) combined.push(custom);
        out.set(question.id, combined);
      } else {
        out.set(question.id, custom ? [custom] : picked);
      }
    }
    return out;
  }

  private canSubmitChoice(card: InteractiveChoiceCard): boolean {
    if (this.locked) return false;
    const answers = this.resolvedChoiceAnswers(card);
    return card.questions.every((question) => (answers.get(question.id)?.length ?? 0) > 0);
  }

  private currentDispatchSelection(): InteractiveDispatchSelection {
    const picker = this.dispatchPicker;
    const selection = picker?.selection;
    const runner = selection?.runner;
    const model =
      selection?.model ??
      (runner && picker ? defaultModelForRunner(runner, picker.catalog) : undefined) ??
      undefined;
    const effort = selection?.effort ?? undefined;
    return {
      ...(this.project.trim() ? { project: this.project.trim() } : {}),
      ...(this.task.trim() ? { task: this.task.trim() } : {}),
      ...(this.flow.trim() ? { flow: this.flow.trim() } : {}),
      ...(this.machine.trim() ? { machine: this.machine.trim() } : {}),
      ...(this.targetSlot.trim() ? { slot: this.targetSlot.trim() } : {}),
      ...(runner ? { runner } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  private dismiss(card: NativeInteractiveCard): void {
    const canDismiss =
      card.kind === 'visual'
        ? this.phase !== 'dismissed' && this.phase !== 'queued'
        : this.phase === 'open';
    if (!canDismiss || this.submitting || this.dispatching) return;
    this.localReceipt = { phase: 'dismissed' };
    this.error = '';
    this.dispatchEvent(
      new CustomEvent<NativeInteractiveCardDismissDetail>('card-dismiss', {
        detail: { card },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private async emitSubmit(detail: NativeInteractiveCardSubmitDetail): Promise<boolean> {
    const isVisual = detail.card.kind === 'visual';
    const submitLocked = isVisual
      ? this.disabled ||
        this.submitting ||
        this.dispatching ||
        this.phase === 'dismissed' ||
        this.phase === 'queued'
      : this.locked;
    if (submitLocked) return false;
    const originIdentity = this.currentCardIdentity();
    this.submitting = true;
    this.error = '';
    try {
      let nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary: detail.summary };
      if (this.onSubmitReply) {
        const outcome = await this.onSubmitReply(detail);
        if (this.currentCardIdentity() !== originIdentity) return false;
        if (outcome === false || (typeof outcome === 'object' && outcome.status === 'failed')) {
          this.error = 'Could not send selection. Check session status and retry.';
          return false;
        }
        if (typeof outcome === 'object' && outcome.status === 'queued') {
          nextReceipt = {
            phase: 'queued',
            commandId: outcome.commandId,
            summary: detail.summary,
          };
        }
      }
      if (this.currentCardIdentity() !== originIdentity) return false;
      this.localReceipt = nextReceipt;
      this.dispatchEvent(
        new CustomEvent<NativeInteractiveCardSubmitDetail>('card-submit', {
          detail,
          bubbles: true,
          composed: true,
        }),
      );
      return true;
    } catch (cause) {
      if (this.currentCardIdentity() === originIdentity) {
        this.error = cause instanceof Error ? cause.message : String(cause);
      }
      return false;
    } finally {
      if (this.currentCardIdentity() === originIdentity) {
        this.submitting = false;
      }
    }
  }

  private async submitChoice(card: InteractiveChoiceCard): Promise<void> {
    if (!this.canSubmitChoice(card)) return;
    const answers = this.resolvedChoiceAnswers(card);
    const replyText = formatChoiceCardReply(card, answers);
    const summary = summarizeChoiceAnswers(card, answers);
    await this.emitSubmit({ card, replyText, summary });
  }

  private async confirmDispatchInChat(card: InteractiveDispatchCard): Promise<void> {
    if (this.locked) return;
    const selection = this.currentDispatchSelection();
    const replyText = formatDispatchCardReply(card, selection);
    const summary = summarizeDispatchSelection(selection);
    await this.emitSubmit({ card, replyText, summary });
  }

  private async triggerDirectDispatch(card: InteractiveDispatchCard): Promise<void> {
    if (this.locked || !this.onDispatch) return;
    const originIdentity = this.currentCardIdentity();
    const selection = this.currentDispatchSelection();
    const evaluated = evaluateDispatchCardRunCreate(selection);
    if (!evaluated.ok) {
      this.error = evaluated.reason;
      return;
    }
    this.dispatching = true;
    this.error = '';
    try {
      const result = await this.onDispatch(evaluated.params);
      if (this.currentCardIdentity() !== originIdentity) return;
      const summary = summarizeDispatchSelection(selection);
      if ('status' in result) {
        this.localReceipt = {
          phase: 'dispatch-uncertain',
          summary,
          message: result.message ?? 'Dispatch status unknown — check Runs before retrying',
        };
        return;
      }
      const runId = result.runId;
      this.localReceipt = { phase: 'dispatched', runId, summary };
      this.dispatchEvent(
        new CustomEvent<NativeInteractiveCardDispatchDetail>('card-dispatch', {
          detail: { card, runId, params: evaluated.params, summary },
          bubbles: true,
          composed: true,
        }),
      );
    } catch (cause) {
      if (this.currentCardIdentity() === originIdentity) {
        this.error = cause instanceof Error ? cause.message : String(cause);
      }
    } finally {
      if (this.currentCardIdentity() === originIdentity) {
        this.dispatching = false;
      }
    }
  }

  private async notifyChatOfDispatchedRun(
    card: InteractiveDispatchCard,
    runId: string,
  ): Promise<void> {
    if (this.disabled || this.localNotifiedChat || this.submitting) return;
    const originIdentity = this.currentCardIdentity();
    const replyText = `Dispatched run ${runId} for "${card.title}" (${this.project.trim()} / ${this.task.trim()}).`;
    const summary = `Dispatched ${runId}`;
    this.submitting = true;
    try {
      if (this.onSubmitReply) {
        const outcome = await this.onSubmitReply({ card, replyText, summary });
        if (this.currentCardIdentity() !== originIdentity) return;
        if (outcome === false || (typeof outcome === 'object' && outcome.status === 'failed')) {
          this.error = 'Could not notify chat.';
          return;
        }
      }
      if (this.currentCardIdentity() !== originIdentity) return;
      this.localNotifiedChat = true;
      this.dispatchEvent(
        new CustomEvent<NativeInteractiveCardSubmitDetail>('card-submit', {
          detail: { card, replyText, summary },
          bubbles: true,
          composed: true,
        }),
      );
    } catch (cause) {
      if (this.currentCardIdentity() === originIdentity) {
        this.error = cause instanceof Error ? cause.message : String(cause);
      }
    } finally {
      if (this.currentCardIdentity() === originIdentity) {
        this.submitting = false;
      }
    }
  }

  private flowOptions(): SleekPickerOption[] {
    const options: SleekPickerOption[] = [
      { value: '', label: 'Select flow…' },
      ...KNOWN_FLOW_TYPES.map((flow) => ({
        value: flow,
        label: FLOW_LABELS[flow],
        subtitle: flow,
      })),
    ];
    const trimmed = this.flow.trim();
    if (trimmed && !isKnownFlowType(trimmed)) {
      options.push({ value: trimmed, label: trimmed, badge: 'Custom' });
    }
    return options;
  }

  private handleNavigateLink(
    event: MouseEvent,
    card: NativeInteractiveCard,
    link: InteractiveCardLink,
  ): void {
    const hash = resolveCommandCenterCardTarget(link.target);
    this.dispatchEvent(
      new CustomEvent<NativeInteractiveCardNavigateDetail>('card-navigate', {
        detail: { card, link, hash },
        bubbles: true,
        composed: true,
      }),
    );
    if (this.onNavigate) {
      event.preventDefault();
      this.onNavigate(link.target, hash);
      return;
    }
    if (typeof location !== 'undefined') {
      event.preventDefault();
      navigateHash(hash);
    }
  }

  private renderLinks(card: NativeInteractiveCard, links?: readonly InteractiveCardLink[]) {
    if (!links?.length) return nothing;
    return html`<div class="nav-links" data-testid="interactive-card-links">
      ${links.map((link) => {
        const hash = resolveCommandCenterCardTarget(link.target);
        return html`<a
          class="nav-link"
          data-testid="interactive-card-link"
          data-target-view=${link.target.view}
          href=${hash}
          @click=${(event: MouseEvent) => this.handleNavigateLink(event, card, link)}
        >
          <span class="nav-link-body">
            <span class="nav-link-label">${link.label}</span>
            ${link.description
              ? html`<span class="nav-link-desc">${link.description}</span>`
              : nothing}
          </span>
          <span class="nav-link-arrow" aria-hidden="true">→</span>
        </a>`;
      })}
    </div>`;
  }

  private artifactUrlFor(item: InteractiveMediaItem, scope?: MediaPinScope): string {
    if (this.resolveArtifactUrl) {
      const effectiveItem: InteractiveMediaItem = {
        ...item,
        ...(item.bundleDigest || scope?.bundleDigest
          ? { bundleDigest: item.bundleDigest ?? scope?.bundleDigest }
          : {}),
        ...(item.decisionId || scope?.decisionId
          ? { decisionId: item.decisionId ?? scope?.decisionId }
          : {}),
      };
      return this.resolveArtifactUrl(effectiveItem);
    }
    return buildCommandCenterMediaArtifactUrl(item, scope);
  }

  private toggleDiffPath(filePath: string): void {
    const next = new Set(this.expandedDiffPaths);
    if (next.has(filePath)) next.delete(filePath);
    else next.add(filePath);
    this.expandedDiffPaths = next;
  }

  private openLightbox(
    item: InteractiveMediaItem,
    scope?: MediaPinScope,
    trigger?: FocusableHandle | null,
  ): void {
    this.lightboxTrigger =
      trigger ??
      (typeof HTMLElement !== 'undefined' && this.shadowRoot?.activeElement instanceof HTMLElement
        ? this.shadowRoot.activeElement
        : null);
    this.lightboxScope = scope;
    this.lightboxMediaFailed = false;
    this.lightboxItem = item;
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleLightboxKeydown);
    }
    void this.updateComplete.then(() => {
      const closeBtn = this.shadowRoot?.querySelector<HTMLButtonElement>(
        '[data-testid="interactive-media-lightbox-close"]',
      );
      closeBtn?.focus();
    });
  }

  private closeLightbox(restoreFocus = true): void {
    const trigger = this.lightboxTrigger;
    this.lightboxItem = null;
    this.lightboxScope = undefined;
    this.lightboxMediaFailed = false;
    this.lightboxTrigger = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleLightboxKeydown);
    }
    if (restoreFocus && trigger && typeof trigger.focus === 'function') {
      trigger.focus();
    }
  }

  private markMediaFailed(mediaKey: string): void {
    if (this.failedMediaKeys.has(mediaKey)) return;
    const next = new Set(this.failedMediaKeys);
    next.add(mediaKey);
    this.failedMediaKeys = next;
  }

  private clearMediaFailed(mediaKey: string): void {
    if (!this.failedMediaKeys.has(mediaKey)) return;
    const next = new Set(this.failedMediaKeys);
    next.delete(mediaKey);
    this.failedMediaKeys = next;
  }

  private async submitReviewGateAction(
    card: InteractiveReviewGateCard,
    action: InteractiveReviewGateAction,
  ): Promise<void> {
    if (this.locked) return;
    const note = this.gateNote.trim();
    const replyText = formatReviewGateCardReply(card, {
      actionId: action.id,
      actionLabel: action.label,
      ...(note ? { note } : {}),
    });
    const summary = note ? `${action.label} · ${note}` : action.label;
    await this.emitSubmit({ card, replyText, summary });
  }

  private async submitConfirm(
    card: InteractiveConfirmCard,
    decision: 'confirm' | 'cancel',
  ): Promise<void> {
    if (this.locked) return;
    const note = this.confirmNote.trim();
    const replyText = formatConfirmCardReply(card, {
      decision,
      ...(note ? { note } : {}),
    });
    const { confirmText, cancelText } = resolveConfirmCardLabels(card);
    const actionLabel = decision === 'confirm' ? confirmText : cancelText;
    const summary = note ? `${actionLabel} · ${note}` : actionLabel;
    await this.emitSubmit({ card, replyText, summary });
  }

  private renderOpenTargetButton(
    card: NativeInteractiveCard,
    target: InteractiveCardTarget | undefined,
    label: string,
    testId: string,
  ) {
    if (!target) return nothing;
    const hash = resolveCommandCenterCardTarget(target);
    const link: InteractiveCardLink = { label, target };
    return html`<a
      class="btn btn--primary open-target-link"
      data-testid=${testId}
      data-target-view=${target.view}
      href=${hash}
      @click=${(event: MouseEvent) => this.handleNavigateLink(event, card, link)}
    >
      ${label} →
    </a>`;
  }

  private renderMediaStrip(items: readonly InteractiveMediaItem[], scope?: MediaPinScope) {
    if (!items.length) return nothing;
    return html`<div class="media-strip" data-testid="interactive-media-strip">
      ${items.map((item, index) => {
        const isVideo = item.kind === 'video';
        const mediaKey = `${item.runId}:${item.artifactPath}:${index}`;
        const failed = this.failedMediaKeys.has(mediaKey);
        // Defer video playback-grant requests until the operator explicitly clicks the tile.
        const imgUrl = isVideo ? undefined : this.artifactUrlFor(item, scope);
        const imgSrc =
          imgUrl === undefined
            ? ''
            : this.resolveArtifactUrl
              ? imgUrl
              : gatewayMediaSrc(imgUrl, 'url', () => this.markMediaFailed(mediaKey));
        return html`<button
          type="button"
          class="media-tile"
          data-testid="interactive-media-item"
          data-media-index=${index}
          data-media-kind=${item.kind}
          data-artifact-path=${item.artifactPath}
          @click=${(event: Event) =>
            this.openLightbox(
              item,
              scope,
              event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
            )}
        >
          <span class="media-thumb-wrap">
            ${isVideo
              ? html`<span class="media-video-poster" data-testid="interactive-media-video-poster">
                  <span class="media-video-play" aria-hidden="true">▶</span>
                  <span class="media-video-meta">Play video</span>
                </span>`
              : html`<img
                  class="media-thumb ${failed ? 'media-hidden' : ''}"
                  src=${imgSrc}
                  alt=${item.label}
                  loading="lazy"
                  @load=${() => this.clearMediaFailed(mediaKey)}
                  @error=${() => this.markMediaFailed(mediaKey)}
                />`}
            ${failed
              ? html`<span
                  class="media-unavailable"
                  data-testid="interactive-media-unavailable"
                  role="status"
                >
                  <span aria-hidden="true">⚠</span>
                  <span>Media unavailable</span>
                </span>`
              : nothing}
            <span class="media-kind-badge">${isVideo ? 'Video' : 'Image'}</span>
          </span>
          <span class="media-label">${item.label}</span>
          ${item.caption ? html`<span class="media-caption">${item.caption}</span>` : nothing}
        </button>`;
      })}
    </div>`;
  }

  private renderLightbox() {
    const item = this.lightboxItem;
    if (!item) return nothing;
    const url = this.artifactUrlFor(item, this.lightboxScope);
    const onLightboxError = () => {
      this.lightboxMediaFailed = true;
    };
    const imgSrc = this.resolveArtifactUrl ? url : gatewayMediaSrc(url, 'url', onLightboxError);
    const vidSrc = this.resolveArtifactUrl ? url : gatewayVideoSrc(url, onLightboxError);
    return html`<div
      class="lightbox-backdrop"
      data-testid="interactive-media-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label=${item.label}
      @click=${(event: Event) => {
        if (event.target === event.currentTarget) this.closeLightbox();
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          this.closeLightbox();
        }
      }}
    >
      <div class="lightbox-dialog">
        <div class="header">
          <div class="header-main">
            <div class="eyebrow-row">
              <span class="pill">${item.kind === 'video' ? 'Video' : 'Image'}</span>
              <span class="pill pill--muted">${item.runId}</span>
            </div>
            <h4 class="title">${item.label}</h4>
            ${item.caption ? html`<p class="detail">${item.caption}</p>` : nothing}
          </div>
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-media-lightbox-close"
            @click=${() => this.closeLightbox()}
          >
            Close
          </button>
        </div>
        <div class="lightbox-media-frame">
          ${item.kind === 'video'
            ? html`<video
                class="lightbox-media ${this.lightboxMediaFailed ? 'media-hidden' : ''}"
                src=${vidSrc}
                controls
                playsinline
                @loadeddata=${() => {
                  this.lightboxMediaFailed = false;
                }}
                @error=${() => {
                  this.lightboxMediaFailed = true;
                }}
              ></video>`
            : html`<img
                class="lightbox-media ${this.lightboxMediaFailed ? 'media-hidden' : ''}"
                src=${imgSrc}
                alt=${item.label}
                @load=${() => {
                  this.lightboxMediaFailed = false;
                }}
                @error=${() => {
                  this.lightboxMediaFailed = true;
                }}
              />`}
          ${this.lightboxMediaFailed
            ? html`<div
                class="lightbox-error"
                data-testid="interactive-media-lightbox-error"
                role="status"
              >
                Media artifact unavailable — unable to load ${item.artifactPath}.
              </div>`
            : nothing}
        </div>
        <span class="muted">${item.artifactPath}</span>
      </div>
    </div>`;
  }

  private renderMediaCard(card: InteractiveMediaCard) {
    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="media"
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Media</span>
            <span class="pill pill--muted"
              >${card.items.length} ${card.items.length === 1 ? 'item' : 'items'}</span
            >
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>
      ${this.renderMediaStrip(card.items)} ${this.renderLinks(card, card.links)}
      <div class="footer">
        <div class="actions">
          ${this.renderOpenTargetButton(
            card,
            card.openTarget,
            'Open evidence',
            'interactive-media-open',
          )}
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
      </div>
      ${this.renderLightbox()}
    </section>`;
  }

  private renderDiffSnippet(snippet: string) {
    const lines = snippet.split('\n');
    return html`<pre class="diff-snippet" data-testid="interactive-diff-snippet">
${lines.map((line) => {
        const cls = line.startsWith('@@')
          ? 'diff-line--hunk'
          : line.startsWith('+')
            ? 'diff-line--add'
            : line.startsWith('-')
              ? 'diff-line--del'
              : 'diff-line--ctx';
        return html`<span class=${cls}>${line} </span>`;
      })}</pre
    >`;
  }

  private diffStatusCode(status?: InteractiveDiffFile['status']): string {
    switch (status) {
      case 'added':
        return 'A';
      case 'deleted':
        return 'D';
      case 'renamed':
        return 'R';
      case 'modified':
      default:
        return 'M';
    }
  }

  private renderDiffCard(card: InteractiveDiffCard) {
    const split = this._testFilter.split(card.files);
    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="diff"
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Diff</span>
            <span class="diff-stat-pill" data-testid="interactive-diff-summary">
              <span>${card.summary.filesChanged} files</span>
              <span class="stat-add">+${card.summary.additions}</span>
              <span class="stat-del">-${card.summary.deletions}</span>
            </span>
            ${this._testFilter.renderControls(split.summary)}
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>
      <div class="diff-files" data-testid="interactive-diff-files">
        ${split.visible.map((file) => {
          const hasSnippet = Boolean(file.snippet);
          const expanded = hasSnippet && this.expandedDiffPaths.has(file.path);
          const statusCls =
            file.status === 'added'
              ? 'diff-status--added'
              : file.status === 'deleted'
                ? 'diff-status--deleted'
                : '';
          return html`<div class="diff-file" data-testid="interactive-diff-file">
            ${hasSnippet
              ? html`<button
                  type="button"
                  class="diff-file-row diff-file-row--toggle"
                  data-testid="interactive-diff-toggle"
                  data-file-path=${file.path}
                  aria-expanded=${String(expanded)}
                  @click=${() => this.toggleDiffPath(file.path)}
                >
                  <span class="diff-file-main">
                    <span class="diff-status ${statusCls}"
                      >${this.diffStatusCode(file.status)}</span
                    >
                    <span class="diff-path">${file.path}</span>
                  </span>
                  <span class="diff-counts">
                    <span class="stat-add">+${file.additions}</span>
                    <span class="stat-del">-${file.deletions}</span>
                    <span class="muted">${expanded ? '▾' : '▸'}</span>
                  </span>
                </button>`
              : html`<div class="diff-file-row">
                  <span class="diff-file-main">
                    <span class="diff-status ${statusCls}"
                      >${this.diffStatusCode(file.status)}</span
                    >
                    <span class="diff-path">${file.path}</span>
                  </span>
                  <span class="diff-counts">
                    <span class="stat-add">+${file.additions}</span>
                    <span class="stat-del">-${file.deletions}</span>
                  </span>
                </div>`}
            ${expanded && file.snippet ? this.renderDiffSnippet(file.snippet) : nothing}
          </div>`;
        })}
      </div>
      ${this.renderLinks(card, card.links)}
      <div class="footer">
        <div class="actions">
          ${this.renderOpenTargetButton(
            card,
            card.openTarget,
            'Open full diff',
            'interactive-diff-open',
          )}
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
      </div>
    </section>`;
  }

  private verdictBadgeText(verdict: InteractiveReviewClaimVerdict): string {
    switch (verdict) {
      case 'proven':
        return '✓';
      case 'awaiting-review':
        return '◌';
      case 'failed':
        return '✕';
      case 'unverified':
        return '•';
    }
  }

  private renderReviewGateCard(card: InteractiveReviewGateCard) {
    const baseOpenTarget: InteractiveCardTarget = card.openTarget ?? {
      view: 'run',
      runId: card.runId,
      tab: 'evidence',
    };
    const openTarget: InteractiveCardTarget =
      baseOpenTarget.view === 'run' && baseOpenTarget.runId === card.runId
        ? {
            ...baseOpenTarget,
            ...(card.decisionId && !baseOpenTarget.decisionId
              ? { decisionId: card.decisionId }
              : {}),
            ...(card.bundleDigest && !baseOpenTarget.bundleDigest
              ? { bundleDigest: card.bundleDigest }
              : {}),
          }
        : baseOpenTarget;
    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="review-gate"
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Review Gate</span>
            <span class="pill pill--muted">${card.runId}</span>
            ${card.ticket ? html`<span class="pill pill--badge">${card.ticket}</span>` : nothing}
            ${card.costLabel
              ? html`<span class="pill pill--badge" data-testid="interactive-gate-cost"
                  >${card.costLabel}</span
                >`
              : nothing}
            ${card.statusBadge
              ? html`<span class="pill pill--warn" data-testid="interactive-gate-status"
                  >${card.statusBadge}</span
                >`
              : nothing}
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>

      ${card.claims?.length
        ? html`<div class="claim-list" data-testid="interactive-gate-claims">
            ${card.claims.map(
              (claim) =>
                html`<span
                  class="claim-chip claim-chip--${claim.verdict}"
                  data-testid="interactive-gate-claim"
                  data-verdict=${claim.verdict}
                >
                  <span aria-hidden="true">${this.verdictBadgeText(claim.verdict)}</span>
                  <span>${claim.label}</span>
                </span>`,
            )}
          </div>`
        : nothing}
      ${card.media?.length
        ? this.renderMediaStrip(card.media, {
            bundleDigest: card.bundleDigest,
            decisionId: card.decisionId,
          })
        : nothing}

      <input
        type="text"
        class="custom-input"
        data-testid="interactive-gate-note"
        aria-label="Optional review gate note"
        placeholder="Optional note for Co-Pilot…"
        .value=${this.gateNote}
        ?disabled=${this.locked}
        @input=${(event: Event) => {
          this.gateNote = (event.target as HTMLInputElement).value;
          this.error = '';
        }}
      />

      ${this.renderLinks(card, card.links)}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}

      <div class="footer">
        <div class="actions">
          ${card.actions.map((action) => {
            const btnCls =
              action.tone === 'primary'
                ? 'btn btn--dispatch'
                : action.tone === 'danger'
                  ? 'btn btn--danger'
                  : 'btn';
            return html`<button
              type="button"
              class=${btnCls}
              data-testid="interactive-gate-action"
              data-action-id=${action.id}
              title=${action.description ?? ''}
              ?disabled=${this.locked}
              @click=${() => void this.submitReviewGateAction(card, action)}
            >
              ${this.submitting ? 'Sending…' : action.label}
            </button>`;
          })}
          ${this.renderOpenTargetButton(card, openTarget, 'Open evidence', 'interactive-gate-open')}
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            ?disabled=${this.submitting}
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
        ${this.disabled && this.disabledReason
          ? html`<span class="muted">${this.disabledReason}</span>`
          : nothing}
      </div>
      ${this.renderLightbox()}
    </section>`;
  }

  private renderConfirmCard(card: InteractiveConfirmCard) {
    const severity = card.severity ?? 'info';
    const { confirmText, cancelText } = resolveConfirmCardLabels(card);
    const severityPillCls =
      severity === 'destructive'
        ? 'pill pill--fail'
        : severity === 'warning'
          ? 'pill pill--warn'
          : 'pill';
    const confirmBtnCls = severity === 'destructive' ? 'btn btn--danger' : 'btn btn--primary';

    return html`<section
      class="card card--confirm-${severity}"
      data-testid="native-interactive-card"
      data-card-kind="confirm"
      data-card-severity=${severity}
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Confirm</span>
            <span class=${severityPillCls} data-testid="interactive-confirm-severity"
              >${severity}</span
            >
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>

      ${card.steps?.length
        ? html`<ol class="confirm-steps" data-testid="interactive-confirm-steps">
            ${card.steps.map(
              (step, idx) =>
                html`<li class="confirm-step">
                  <span class="confirm-step-num" aria-hidden="true">${idx + 1}</span>
                  <span>${step}</span>
                </li>`,
            )}
          </ol>`
        : nothing}
      ${card.allowEdit
        ? html`<input
            type="text"
            class="custom-input"
            data-testid="interactive-confirm-note"
            aria-label="Optional note or modification"
            placeholder="Optional note or modification…"
            .value=${this.confirmNote}
            ?disabled=${this.locked}
            @input=${(event: Event) => {
              this.confirmNote = (event.target as HTMLInputElement).value;
              this.error = '';
            }}
          />`
        : nothing}
      ${this.renderLinks(card, card.links)}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}

      <div class="footer">
        <div class="actions">
          <button
            type="button"
            class=${confirmBtnCls}
            data-testid="interactive-confirm-accept"
            ?disabled=${this.locked}
            @click=${() => void this.submitConfirm(card, 'confirm')}
          >
            ${this.submitting ? 'Sending…' : confirmText}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="interactive-confirm-cancel"
            ?disabled=${this.locked}
            @click=${() => void this.submitConfirm(card, 'cancel')}
          >
            ${cancelText}
          </button>
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            ?disabled=${this.submitting}
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
        ${this.disabled && this.disabledReason
          ? html`<span class="muted">${this.disabledReason}</span>`
          : nothing}
      </div>
    </section>`;
  }

  private renderNavigateCard(card: InteractiveNavigateCard) {
    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="navigate"
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Navigate</span>
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>
      ${this.renderLinks(card, card.links)}
      <div class="footer">
        <div class="actions">
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
      </div>
    </section>`;
  }

  private renderChoiceCard(card: InteractiveChoiceCard) {
    const canSubmit = this.canSubmitChoice(card);
    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="choice"
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Choice</span>
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>
      ${card.questions.map((question) => {
        const picked = this.selectedOptions.get(question.id) ?? [];
        const customValue = this.customInputs.get(question.id) ?? '';
        return html`<div class="question" role="group" aria-label=${question.prompt}>
          <div class="question-header">
            <span class="question-prompt">${question.prompt}</span>
            <span class="question-hint"
              >${question.multiSelect ? 'Select one or more' : 'Select one'}</span
            >
          </div>
          <div class="option-list">
            ${question.options.map((option) => {
              const isSelected = picked.includes(option.label);
              return html`<button
                type="button"
                class="option-card ${isSelected ? 'selected' : ''}"
                data-testid="interactive-choice-option"
                data-question-id=${question.id}
                data-option-label=${option.label}
                aria-pressed=${String(isSelected)}
                ?disabled=${this.locked}
                @click=${() => this.toggleOption(question, option.label)}
              >
                <span
                  class="indicator ${question.multiSelect ? 'indicator--multi' : ''}"
                  aria-hidden="true"
                >
                  ${isSelected ? '✓' : ''}
                </span>
                <span class="option-body">
                  <span class="option-top">
                    <span class="option-label">${option.label}</span>
                    ${option.recommended
                      ? html`<span class="pill pill--ok">Recommended</span>`
                      : nothing}
                    ${option.badge
                      ? html`<span class="pill pill--badge">${option.badge}</span>`
                      : nothing}
                  </span>
                  ${option.description
                    ? html`<span class="option-desc">${option.description}</span>`
                    : nothing}
                </span>
              </button>`;
            })}
          </div>
          ${question.allowCustom !== false
            ? html`<input
                type="text"
                class="custom-input"
                data-testid="interactive-choice-custom"
                aria-label=${`Custom answer: ${question.prompt}`}
                placeholder="Or type a custom answer…"
                .value=${customValue}
                ?disabled=${this.locked}
                @input=${(event: Event) =>
                  this.updateCustomInput(question, (event.target as HTMLInputElement).value)}
              />`
            : nothing}
        </div>`;
      })}
      ${this.renderLinks(card, card.links)}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
      <div class="footer">
        <div class="actions">
          <button
            type="button"
            class="btn btn--primary"
            data-testid="interactive-card-submit"
            ?disabled=${!canSubmit}
            @click=${() => void this.submitChoice(card)}
          >
            ${this.submitting ? 'Sending…' : (card.submitLabel ?? 'Send selection')}
          </button>
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            ?disabled=${this.submitting || this.dispatching}
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
        ${this.disabled && this.disabledReason
          ? html`<span class="muted">${this.disabledReason}</span>`
          : nothing}
      </div>
    </section>`;
  }

  private renderDispatchCard(card: InteractiveDispatchCard) {
    const picker =
      this.dispatchPicker ??
      (this.dispatchPicker = createSeededDispatchPicker(card, this.modelCatalog));
    const showDirectDispatch = card.allowDirectDispatch !== false && Boolean(this.onDispatch);
    const directEval = showDirectDispatch
      ? evaluateDispatchCardRunCreate(this.currentDispatchSelection())
      : null;

    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="dispatch"
      data-card-phase="open"
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Dispatch</span>
          </div>
          <h4 class="title">${card.title}</h4>
          ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        </div>
      </div>

      <div class="dispatch-grid">
        <label class="field">
          <span class="field-label">Project</span>
          <input
            type="text"
            class="field-input"
            data-testid="dispatch-card-project"
            placeholder="e.g. farmslot-farm"
            .value=${this.project}
            ?disabled=${this.locked}
            @input=${(event: Event) => {
              this.project = (event.target as HTMLInputElement).value;
              this.error = '';
            }}
          />
        </label>
        <label class="field">
          <span class="field-label">Flow</span>
          <sleek-select
            compact
            mode="popover"
            heading="Flow"
            aria-label="Flow"
            data-testid="dispatch-card-flow"
            .options=${this.flowOptions()}
            .value=${this.flow}
            ?disabled=${this.locked}
            @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
              this.flow = event.detail.value;
              this.error = '';
            }}
          ></sleek-select>
        </label>
        <label class="field field--wide">
          <span class="field-label">Task / Ticket / PR</span>
          <input
            type="text"
            class="field-input"
            data-testid="dispatch-card-task"
            placeholder="Ticket ID, PR #123, or task summary"
            .value=${this.task}
            ?disabled=${this.locked}
            @input=${(event: Event) => {
              this.task = (event.target as HTMLInputElement).value;
              this.error = '';
            }}
          />
        </label>
        <label class="field">
          <span class="field-label">Machine (optional)</span>
          <input
            type="text"
            class="field-input"
            data-testid="dispatch-card-machine"
            placeholder="Any machine"
            .value=${this.machine}
            ?disabled=${this.locked}
            @input=${(event: Event) => {
              this.machine = (event.target as HTMLInputElement).value;
              this.error = '';
            }}
          />
        </label>
        <label class="field">
          <span class="field-label">Slot (optional)</span>
          <input
            type="text"
            class="field-input"
            data-testid="dispatch-card-slot"
            placeholder="Auto-select slot"
            .value=${this.targetSlot}
            ?disabled=${this.locked}
            @input=${(event: Event) => {
              this.targetSlot = (event.target as HTMLInputElement).value;
              this.error = '';
            }}
          />
        </label>
      </div>

      <div class="picker-wrap">
        <review-dispatch-picker
          .viewModel=${picker}
          .review=${false}
          .discover=${this.discoverModels}
          ?disabled=${this.locked}
          @review-dispatch-change=${() => this.requestUpdate()}
        ></review-dispatch-picker>
      </div>

      ${this.renderLinks(card, card.links)}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
      ${directEval && !directEval.ok && !this.locked
        ? html`<div class="muted" data-testid="interactive-card-dispatch-hint">
            ${directEval.reason}
          </div>`
        : nothing}

      <div class="footer">
        <div class="actions">
          <button
            type="button"
            class="btn btn--primary"
            data-testid="interactive-card-confirm-chat"
            ?disabled=${this.locked}
            @click=${() => void this.confirmDispatchInChat(card)}
          >
            ${this.submitting ? 'Sending…' : (card.submitLabel ?? 'Confirm in chat')}
          </button>
          ${showDirectDispatch
            ? html`<button
                type="button"
                class="btn btn--dispatch"
                data-testid="interactive-card-dispatch-now"
                ?disabled=${this.locked || !directEval?.ok}
                @click=${() => void this.triggerDirectDispatch(card)}
              >
                ${this.dispatching ? 'Dispatching…' : 'Dispatch now'}
              </button>`
            : nothing}
          <button
            type="button"
            class="btn btn--ghost"
            data-testid="interactive-card-dismiss"
            ?disabled=${this.submitting || this.dispatching}
            @click=${() => this.dismiss(card)}
          >
            Dismiss
          </button>
        </div>
        ${this.disabled && this.disabledReason
          ? html`<span class="muted">${this.disabledReason}</span>`
          : nothing}
      </div>
    </section>`;
  }

  private renderVisualCard(card: InteractiveVisualCard) {
    return html`<visual-card-viewer
      .card=${card}
      .cardKey=${this.cardKey}
      .receipt=${this.effectiveReceipt}
      ?disabled=${this.disabled}
      .disabledReason=${this.disabledReason}
      ?submitting=${this.submitting}
      .error=${this.error}
      .onSendAnnotations=${(replyText: string, summary: string) =>
        this.emitSubmit({ card, replyText, summary })}
      .onDismiss=${() => this.dismiss(card)}
      .onNavigateLink=${(event: MouseEvent, link: InteractiveCardLink) =>
        this.handleNavigateLink(event, card, link)}
    ></visual-card-viewer>`;
  }

  override render() {
    const card = this.card;
    if (!card) return nothing;

    const receipt = this.effectiveReceipt;
    const phase = this.phase;

    if (card.kind === 'visual' && phase !== 'dismissed') {
      return this.renderVisualCard(card);
    }

    if (phase === 'dispatching' && receipt?.phase === 'dispatching') {
      return html`<section
        class="card card--compact card--queued"
        data-testid="native-interactive-card-dispatching"
        data-card-phase="dispatching"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--warn">Dispatching…</span>
            <strong class="title">${card.title}</strong>
          </div>
          <span class="summary-text">${receipt.summary}</span>
        </div>
        <span class="muted">Creating run — waiting for gateway confirmation…</span>
      </section>`;
    }

    if (phase === 'dispatch-uncertain' && receipt?.phase === 'dispatch-uncertain') {
      return html`<section
        class="card card--compact card--queued"
        data-testid="native-interactive-card-dispatch-uncertain"
        data-card-phase="dispatch-uncertain"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--warn">Status unknown</span>
            <strong class="title">${card.title}</strong>
          </div>
          <a class="run-link" data-testid="interactive-card-runs-link" href="#runs"> Check Runs </a>
        </div>
        <div class="summary-row">
          <span class="summary-text">${receipt.summary}</span>
        </div>
        <span class="muted"
          >${receipt.message ?? 'Dispatch status unknown — check Runs before retrying'}</span
        >
      </section>`;
    }

    if (phase === 'dispatched' && receipt?.phase === 'dispatched' && card.kind === 'dispatch') {
      return html`<section
        class="card card--compact card--dispatched"
        data-testid="native-interactive-card-dispatched"
        data-card-phase="dispatched"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--ok">Dispatched</span>
            <strong class="title">${card.title}</strong>
          </div>
          <a
            class="run-link"
            data-testid="interactive-card-run-link"
            href=${`#runs?run=${encodeURIComponent(receipt.runId)}`}
          >
            Run ${receipt.runId}
          </a>
        </div>
        <div class="summary-row">
          <span class="summary-text">${receipt.summary}</span>
          ${!this.disabled && !this.localNotifiedChat
            ? html`<button
                type="button"
                class="btn"
                data-testid="interactive-card-notify-chat"
                ?disabled=${this.submitting}
                @click=${() => void this.notifyChatOfDispatchedRun(card, receipt.runId)}
              >
                Post run ID to chat
              </button>`
            : this.localNotifiedChat
              ? html`<span class="muted">Posted to chat</span>`
              : nothing}
        </div>
      </section>`;
    }

    if (phase === 'queued' && receipt?.phase === 'queued') {
      return html`<section
        class="card card--compact card--queued"
        data-testid="native-interactive-card-queued"
        data-card-phase="queued"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--warn">Queued</span>
            <strong class="title">${card.title}</strong>
          </div>
          <span class="summary-text">${receipt.summary}</span>
        </div>
        <span class="muted">Queued for next turn boundary — unlocks if cancelled or dropped.</span>
      </section>`;
    }

    if (phase === 'submitted' && receipt?.phase === 'submitted') {
      return html`<section
        class="card card--compact"
        data-testid="native-interactive-card-submitted"
        data-card-phase="submitted"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--ok">Sent</span>
            <strong class="title">${card.title}</strong>
          </div>
          <span class="summary-text">${receipt.summary}</span>
        </div>
      </section>`;
    }

    if (phase === 'dismissed') {
      return html`<section
        class="card card--compact card--muted"
        data-testid="native-interactive-card-dismissed"
        data-card-phase="dismissed"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--muted">Dismissed</span>
            <strong class="title">${card.title}</strong>
          </div>
          <span class="muted">No action taken</span>
        </div>
      </section>`;
    }

    if (phase === 'replaced') {
      return html`<section
        class="card card--compact card--muted"
        data-testid="native-interactive-card-replaced"
        data-card-phase="replaced"
      >
        <div class="summary-row">
          <div class="eyebrow-row">
            <span class="pill pill--muted">Replaced</span>
            <strong class="title">${card.title}</strong>
          </div>
          <span class="muted">Superseded by a newer turn</span>
        </div>
      </section>`;
    }

    if (card.kind === 'choice') return this.renderChoiceCard(card);
    if (card.kind === 'navigate') return this.renderNavigateCard(card);
    if (card.kind === 'media') return this.renderMediaCard(card);
    if (card.kind === 'diff') return this.renderDiffCard(card);
    if (card.kind === 'review-gate') return this.renderReviewGateCard(card);
    if (card.kind === 'confirm') return this.renderConfirmCard(card);
    if (card.kind === 'visual') return this.renderVisualCard(card);
    return this.renderDispatchCard(card);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-interactive-card': NativeInteractiveCardElement;
  }
}
