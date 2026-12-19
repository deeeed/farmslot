import { html, nothing, type PropertyValues } from 'lit';
import { customElement } from 'lit/decorators.js';

import type {
  InteractiveCardLink,
  InteractiveChoiceCard,
  InteractiveChoiceQuestion,
  InteractiveConfirmCard,
  InteractiveDispatchCard,
  InteractiveMediaItem,
  InteractiveReviewGateAction,
  InteractiveReviewGateCard,
  NativeInteractiveCard,
} from '@farmslot/protocol';

import '../shared/review-dispatch-picker.js';
import '../shared/sleek-select.js';
import './client-setting-card.js';
import './visual-card-viewer.js';

import type { MediaPinScope } from '../../artifact-url.js';

import { nativeInteractiveCardBaseStyles } from './native-interactive-card/native-interactive-card-base-styles.js';
import {
  canSubmitChoiceAnswers,
  computeToggledChoiceOption,
  computeUpdatedChoiceCustomInput,
} from './native-interactive-card/native-interactive-card-choice-model.js';
import {
  renderChoiceCard,
  renderNavigateCard,
} from './native-interactive-card/native-interactive-card-choice-navigate-renderers.js';
import { renderDiffCard } from './native-interactive-card/native-interactive-card-diff-renderer.js';
import { nativeInteractiveCardDiffStyles } from './native-interactive-card/native-interactive-card-diff-styles.js';
import { renderDispatchCard } from './native-interactive-card/native-interactive-card-dispatch-renderer.js';
import { nativeInteractiveCardFormStyles } from './native-interactive-card/native-interactive-card-form-styles.js';
import {
  dismissInteractiveCard,
  handleCardNavigateLink,
  resolveCardArtifactUrl,
  syncCardWillUpdate,
} from './native-interactive-card/native-interactive-card-lifecycle.js';
import {
  clearCardMediaFailed,
  closeCardLightbox,
  handleCardLightboxKeydown,
  markCardMediaFailed,
  openCardLightbox,
} from './native-interactive-card/native-interactive-card-lightbox.js';
import { renderMediaCard } from './native-interactive-card/native-interactive-card-media-renderer.js';
import { nativeInteractiveCardMediaStyles } from './native-interactive-card/native-interactive-card-media-styles.js';
import {
  renderConfirmCard,
  renderReviewGateCard,
} from './native-interactive-card/native-interactive-card-review-confirm-renderers.js';
import {
  renderReceiptPhaseCard,
  renderVisualCard,
} from './native-interactive-card/native-interactive-card-shared-renderers.js';
import { NativeInteractiveCardState } from './native-interactive-card/native-interactive-card-state.js';
import {
  confirmDispatchInChat,
  emitCardSubmit,
  notifyChatOfDispatchedRun,
  submitChoiceCard,
  submitConfirmCard,
  submitReviewGateAction,
  triggerDirectDispatch,
} from './native-interactive-card/native-interactive-card-submit-actions.js';
import type {
  FocusableHandle,
  NativeInteractiveCardHost,
  NativeInteractiveCardSubmitDetail,
} from './native-interactive-card/native-interactive-card-types.js';

export { buildCommandCenterMediaArtifactUrl, type MediaPinScope } from '../../artifact-url.js';
export {
  buildDispatchCardRunCreateParams,
  buildFullDispatchHash,
  buildMachineOptions,
  buildProjectOptions,
  buildSlotOptions,
  evaluateDispatchCardRunCreate,
  isKnownFlowType,
} from './native-interactive-card/native-interactive-card-dispatch-model.js';
export type {
  DispatchCardEvaluation,
  FocusableHandle,
  NativeInteractiveCardDismissDetail,
  NativeInteractiveCardDispatchDetail,
  NativeInteractiveCardNavigateDetail,
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from './native-interactive-card/native-interactive-card-types.js';

@customElement('native-interactive-card')
export class NativeInteractiveCardElement
  extends NativeInteractiveCardState
  implements NativeInteractiveCardHost
{
  static override styles = [
    nativeInteractiveCardBaseStyles,
    nativeInteractiveCardFormStyles,
    nativeInteractiveCardMediaStyles,
    nativeInteractiveCardDiffStyles,
  ];

  readonly handleLightboxKeydown = (event: KeyboardEvent): void => {
    handleCardLightboxKeydown(this, event);
  };

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleLightboxKeydown);
    }
    this.lightboxTrigger = null;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    syncCardWillUpdate(this, changed);
  }

  toggleOption(question: InteractiveChoiceQuestion, label: string): void {
    if (this.locked) return;
    const next = computeToggledChoiceOption(
      this.selectedOptions,
      this.customInputs,
      question,
      label,
    );
    this.selectedOptions = next.selectedOptions;
    this.customInputs = next.customInputs;
    this.error = '';
  }

  updateCustomInput(question: InteractiveChoiceQuestion, value: string): void {
    if (this.locked) return;
    const next = computeUpdatedChoiceCustomInput(
      this.selectedOptions,
      this.customInputs,
      question,
      value,
    );
    this.selectedOptions = next.selectedOptions;
    this.customInputs = next.customInputs;
    this.error = '';
  }

  canSubmitChoice(card: InteractiveChoiceCard): boolean {
    return !this.locked && canSubmitChoiceAnswers(card, this.selectedOptions, this.customInputs);
  }

  dismiss(card: NativeInteractiveCard): void {
    dismissInteractiveCard(this, card);
  }

  emitSubmit(detail: NativeInteractiveCardSubmitDetail): Promise<boolean> {
    return emitCardSubmit(this, detail);
  }

  submitChoice(card: InteractiveChoiceCard): Promise<void> {
    return submitChoiceCard(this, card);
  }

  confirmDispatchInChat(card: InteractiveDispatchCard): Promise<void> {
    return confirmDispatchInChat(this, card);
  }

  triggerDirectDispatch(card: InteractiveDispatchCard): Promise<void> {
    return triggerDirectDispatch(this, card);
  }

  notifyChatOfDispatchedRun(card: InteractiveDispatchCard, runId: string): Promise<void> {
    return notifyChatOfDispatchedRun(this, card, runId);
  }

  handleNavigateLink(
    event: MouseEvent,
    card: NativeInteractiveCard,
    link: InteractiveCardLink,
  ): void {
    handleCardNavigateLink(this, event, card, link);
  }

  artifactUrlFor(item: InteractiveMediaItem, scope?: MediaPinScope): string {
    return resolveCardArtifactUrl(this, item, scope);
  }

  toggleDiffPath(filePath: string): void {
    const next = new Set(this.expandedDiffPaths);
    if (next.has(filePath)) next.delete(filePath);
    else next.add(filePath);
    this.expandedDiffPaths = next;
  }

  openLightbox(
    item: InteractiveMediaItem,
    scope?: MediaPinScope,
    trigger?: FocusableHandle | null,
  ): void {
    openCardLightbox(this, item, scope, trigger);
  }

  closeLightbox(restoreFocus = true): void {
    closeCardLightbox(this, restoreFocus);
  }

  markMediaFailed(mediaKey: string): void {
    markCardMediaFailed(this, mediaKey);
  }

  clearMediaFailed(mediaKey: string): void {
    clearCardMediaFailed(this, mediaKey);
  }

  submitReviewGateAction(
    card: InteractiveReviewGateCard,
    action: InteractiveReviewGateAction,
  ): Promise<void> {
    return submitReviewGateAction(this, card, action);
  }

  submitConfirm(card: InteractiveConfirmCard, decision: 'confirm' | 'cancel'): Promise<void> {
    return submitConfirmCard(this, card, decision);
  }

  override render() {
    const card = this.card;
    if (!card) return nothing;
    if (card.kind === 'visual' && this.phase !== 'dismissed') {
      return renderVisualCard(this, card);
    }
    if (card.kind === 'client-setting' && this.phase !== 'dismissed') {
      // It reads the live preference, so an applied change stays undoable after a newer card.
      return html`<client-setting-card
        .card=${card}
        .cardKey=${this.cardKey}
        ?superseded=${this.superseded}
        .onDismiss=${() => this.dismiss(card)}
        .onOpen=${(event: MouseEvent) =>
          this.handleNavigateLink(event, card, {
            label: 'Show in Settings',
            target: card.openTarget,
          })}
      ></client-setting-card>`;
    }
    const receiptView = renderReceiptPhaseCard(this, card, this.phase, this.effectiveReceipt);
    if (receiptView) return receiptView;

    switch (card.kind) {
      case 'choice':
        return renderChoiceCard(this, card);
      case 'navigate':
        return renderNavigateCard(this, card);
      case 'media':
        return renderMediaCard(this, card);
      case 'diff':
        return renderDiffCard(this, card);
      case 'review-gate':
        return renderReviewGateCard(this, card);
      case 'confirm':
        return renderConfirmCard(this, card);
      case 'visual':
        return renderVisualCard(this, card);
      case 'client-setting':
        return nothing;
      case 'dispatch':
        return renderDispatchCard(this, card);
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-interactive-card': NativeInteractiveCardElement;
  }
}
