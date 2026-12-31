import { html, nothing } from 'lit';

import {
  formatUnansweredChoiceHint,
  type InteractiveChoiceCard,
  type InteractiveChoiceQuestion,
  type InteractiveNavigateCard,
} from '@farmslot/protocol';

import '../../shared/voice-field.js';

import { resolveChoiceAnswers } from './native-interactive-card-choice-model.js';
import { submitOnEnter } from './native-interactive-card-keyboard.js';
import { renderCardLinks } from './native-interactive-card-shared-renderers.js';
import type { NativeInteractiveCardHost } from './native-interactive-card-types.js';

export function renderNavigateCard(host: NativeInteractiveCardHost, card: InteractiveNavigateCard) {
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
    ${renderCardLinks(host, card, card.links)}
    <div class="footer">
      <div class="actions">
        <button
          type="button"
          class="btn btn--ghost"
          data-testid="interactive-card-dismiss"
          @click=${() => host.dismiss(card)}
        >
          Dismiss
        </button>
      </div>
    </div>
  </section>`;
}

function renderChoiceQuestion(
  host: NativeInteractiveCardHost,
  card: InteractiveChoiceCard,
  question: InteractiveChoiceQuestion,
) {
  const picked = host.selectedOptions.get(question.id) ?? [];
  const customValue = host.customInputs.get(question.id) ?? '';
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
          ?disabled=${host.locked}
          @click=${() => host.toggleOption(question, option.label)}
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
              ${option.recommended ? html`<span class="pill pill--ok">Recommended</span>` : nothing}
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
      ? html`<voice-field
          .subject=${`${host.cardKey}:${card.id}:${question.id}`}
          ?disabled=${host.locked}
          ><input
            type="text"
            class="custom-input"
            data-testid="interactive-choice-custom"
            aria-label=${`Custom answer: ${question.prompt}`}
            placeholder="Or type a custom answer…"
            .value=${customValue}
            ?disabled=${host.locked}
            @input=${(event: Event) =>
              host.updateCustomInput(question, (event.target as HTMLInputElement).value)}
            @keydown=${submitOnEnter(
              host,
              () => host.submitChoice(card),
              () => host.canSubmitChoice(card),
            )}
        /></voice-field>`
      : nothing}
  </div>`;
}

export function renderChoiceCard(host: NativeInteractiveCardHost, card: InteractiveChoiceCard) {
  const canSubmit = host.canSubmitChoice(card);
  const unansweredHint = host.locked
    ? ''
    : formatUnansweredChoiceHint(
        card,
        resolveChoiceAnswers(card, host.selectedOptions, host.customInputs),
      );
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
    ${card.questions.map((question) => renderChoiceQuestion(host, card, question))}
    ${renderCardLinks(host, card, card.links)}
    ${host.error ? html`<div class="error" role="alert">${host.error}</div>` : nothing}
    <div class="footer">
      <div class="actions">
        <button
          type="button"
          class="btn btn--primary"
          data-testid="interactive-card-submit"
          ?disabled=${!canSubmit}
          @click=${() => void host.submitChoice(card)}
        >
          ${host.submitting ? 'Sending…' : (card.submitLabel ?? 'Send selection')}
        </button>
        <button
          type="button"
          class="btn btn--ghost"
          data-testid="interactive-card-dismiss"
          ?disabled=${host.submitting || host.dispatching}
          @click=${() => host.dismiss(card)}
        >
          Dismiss
        </button>
      </div>
      ${host.disabled && host.disabledReason
        ? html`<span class="muted">${host.disabledReason}</span>`
        : html`<span class="muted unanswered-hint" data-testid="interactive-choice-unanswered"
            >${unansweredHint}</span
          >`}
    </div>
  </section>`;
}
