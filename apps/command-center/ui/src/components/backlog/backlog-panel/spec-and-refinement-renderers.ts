import { html, nothing } from 'lit';

import type { BacklogItem, BacklogRefinementSessionGetResult } from '@farmslot/protocol';
import {
  DEFAULT_BACKLOG_REFINEMENT_MODEL,
  DEFAULT_BACKLOG_REFINEMENT_RUNNER,
} from '@farmslot/protocol';

import { renderMarkdown } from '../../../utils/markdown.js';
import { gatewayMediaHtml } from '../../shared/gateway-media-src.js';
import { renderPlanningBadge } from '../../shared/planning-badges.js';
import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import {
  existingRefinementSessionCopy,
  renderRefinementTransportField,
} from '../../shared/refinement-session.js';
import {
  backlogRefinementPickerView,
  CUSTOM_REFINEMENT_CHOICE,
  DEFAULT_REFINEMENT_CHOICE,
  refinementChoiceValue,
} from '../backlog-panel-model.js';

import { getSelectedItem } from './query-selectors.js';
import {
  continueExistingRefinementSession,
  refineSelected,
  setRunnerPickerOpen,
} from './refinement-controller.js';
import { setSpecViewerOpen } from './spec-controller.js';
import {
  type BacklogPanelHost,
  type BacklogSpecViewerMode,
  SAFETY_TIERS,
  specMarkdownBody,
} from './types.js';

export function renderSpecAttachment(host: BacklogPanelHost, item: BacklogItem) {
  if (!item.specPath) return nothing;
  const spec = host._specContents[item.id];
  const error = host._specErrors[item.id];
  const loading = host._specLoadingItemId === item.id;
  return html`
    <button class="spec-attachment" type="button" @click=${() => setSpecViewerOpen(host, true)}>
      <div class="spec-attachment-main">
        <div class="field-label">Task spec</div>
        <div class="spec-path">${item.specPath}</div>
        ${error ? html`<div class="error">${error}</div>` : nothing}
      </div>
      <div class="badges">
        ${renderPlanningBadge('View', 'positive')}
        ${renderPlanningBadge(
          spec ? `hash ${spec.hash.slice(0, 8)}` : loading ? 'loading' : 'attached',
        )}
      </div>
    </button>
  `;
}

export function renderSpecViewerModal(host: BacklogPanelHost, item: BacklogItem) {
  if (!host._specViewerOpen || !item.specPath) return nothing;
  const spec = host._specContents[item.id];
  const error = host._specErrors[item.id];
  const loading = host._specLoadingItemId === item.id;
  return html`
    <div
      class="modal-backdrop"
      @click=${(event: MouseEvent) => {
        if (event.target === event.currentTarget) setSpecViewerOpen(host, false);
      }}
    >
      <section
        class="dispatch-config-modal"
        role="dialog"
        aria-modal="true"
        aria-label="View backlog task spec"
      >
        <header>
          <div>
            <h3>Task spec</h3>
            <p class="muted">${item.title}</p>
            <p class="spec-path">${item.specPath}</p>
          </div>
          <button class="secondary" type="button" @click=${() => setSpecViewerOpen(host, false)}>
            Close
          </button>
        </header>
        ${renderChoiceButtons({
          options: ['markdown', 'raw'] satisfies BacklogSpecViewerMode[],
          value: host._specViewerMode,
          onSelect: (mode) => {
            host._specViewerMode = mode;
          },
          labels: { markdown: 'Markdown', raw: 'Raw' },
          testId: 'backlog-spec-view-mode',
        })}
        ${loading ? html`<div class="muted">Loading spec...</div>` : nothing}
        ${error ? html`<div class="error">${error}</div>` : nothing}
        ${spec
          ? host._specViewerMode === 'markdown'
            ? html`<div class="spec-markdown">
                ${gatewayMediaHtml(renderMarkdown(specMarkdownBody(spec.content)))}
              </div>`
            : html`<pre class="spec-raw">${spec.content}</pre>`
          : nothing}
      </section>
    </div>
  `;
}

export function renderRefinementChoice(args: {
  label: string;
  defaultLabel: string;
  testId: string;
  value: string;
  options: string[];
  customMode: boolean;
  onChange: (value: string, customMode: boolean) => void;
}) {
  const choiceValue = refinementChoiceValue(args.value, args.options, args.customMode);
  return html`<div class="field">
    ${args.label}
    ${renderChoiceButtons({
      options: [DEFAULT_REFINEMENT_CHOICE, ...args.options, CUSTOM_REFINEMENT_CHOICE],
      value: choiceValue,
      labels: {
        [DEFAULT_REFINEMENT_CHOICE]: args.defaultLabel,
        [CUSTOM_REFINEMENT_CHOICE]: 'Custom',
      },
      onSelect: (choice) => {
        if (choice === DEFAULT_REFINEMENT_CHOICE) args.onChange('', false);
        else if (choice === CUSTOM_REFINEMENT_CHOICE) args.onChange(args.value, true);
        else args.onChange(choice, false);
      },
      testId: `${args.testId}-choices`,
    })}
    ${choiceValue === CUSTOM_REFINEMENT_CHOICE
      ? html`<input
          data-testid=${args.testId}
          placeholder=${args.label.toLowerCase()}
          .value=${args.value}
          @input=${(event: Event) => args.onChange((event.target as HTMLInputElement).value, true)}
        />`
      : nothing}
  </div>`;
}

function renderExistingRefinementSessionCard(
  host: BacklogPanelHost,
  existingSession: BacklogRefinementSessionGetResult,
) {
  const copy = existingRefinementSessionCopy(existingSession, 'backlog item');
  return html`<section class="session-card" data-testid="backlog-existing-refinement-session">
    <header>
      <div>
        <h3>Existing refinement session</h3>
        <p class="muted">${copy.detail}</p>
      </div>
      <button
        data-testid="backlog-refine-continue-existing"
        type="button"
        ?disabled=${!host._backlogQuery.ready || host._busy === 'refine-launch'}
        @click=${() => void continueExistingRefinementSession(host)}
      >
        Continue existing
      </button>
    </header>
    <code>${copy.code}</code>
  </section>`;
}

export function renderRunnerPicker(host: BacklogPanelHost) {
  const selected = getSelectedItem(host);
  if (!host._runnerPickerOpen || !selected) return nothing;
  const picker = backlogRefinementPickerView({
    pickerOpen: host._runnerPickerOpen,
    selectedItemId: selected.id,
    sessionLoadingItemId: host._refinementSessionLoading,
    existingSession: host._existingRefinementSession,
  });
  const existingSession = picker.showContinueExisting ? host._existingRefinementSession : null;
  const refineDisabled =
    !host._backlogQuery.ready || host._busy === 'refine' || host._busy === 'refine-launch';
  return html`<div class="modal-backdrop" @click=${() => setRunnerPickerOpen(host, false)}>
    <section
      class="runner-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Refine with runner"
      data-testid="backlog-refine-picker"
      @click=${(event: Event) => event.stopPropagation()}
    >
      <header>
        <div>
          <h2>Refine with runner</h2>
          <p class="muted">
            Launch a refinement session for ${selected.title}. Completing refinement does not mark
            ready, enqueue, or dispatch.
          </p>
          <p class="muted">
            Default: ${DEFAULT_BACKLOG_REFINEMENT_RUNNER} / ${DEFAULT_BACKLOG_REFINEMENT_MODEL}
          </p>
        </div>
        <button class="secondary" type="button" @click=${() => setRunnerPickerOpen(host, false)}>
          Close
        </button>
      </header>
      ${existingSession
        ? renderExistingRefinementSessionCard(host, existingSession)
        : picker.showLoadingSession
          ? html`<p class="muted">Checking for an existing refinement session...</p>`
          : nothing}
      <div class="grid">
        ${existingSession
          ? nothing
          : renderRefinementTransportField(host, 'backlog-refine-transport')}
        <div class="full">
          <review-dispatch-picker
            .viewModel=${host._refinementPicker}
            @review-dispatch-change=${() => host.requestUpdate()}
          ></review-dispatch-picker>
        </div>
        <div class="full">
          ${renderRefinementChoice({
            label: 'Safety',
            defaultLabel: 'Default (sandboxed)',
            testId: 'backlog-refine-safety',
            value: host._refineSafetyTier,
            options: SAFETY_TIERS,
            customMode: host._refineSafetyCustom,
            onChange: (tier, customMode) => {
              host._refineSafetyCustom = customMode;
              host._refineSafetyTier = tier;
            },
          })}
        </div>
        <label class="full"
          >Runner command override
          <input
            data-testid="backlog-refine-command"
            placeholder="optional {{runner}} {{model}} {{prompt_path}} template"
            .value=${host._refineCommand}
            @input=${(event: Event) => {
              host._refineCommand = (event.target as HTMLInputElement).value;
            }}
          />
        </label>
      </div>
      <footer>
        <button
          class="secondary"
          type="button"
          data-testid="backlog-prepare-prompt"
          ?disabled=${refineDisabled}
          @click=${() => void refineSelected(host, false)}
        >
          Prepare prompt
        </button>
        <button
          type="button"
          data-testid="backlog-refine-launch"
          ?disabled=${refineDisabled}
          @click=${() =>
            void (existingSession
              ? continueExistingRefinementSession(host)
              : refineSelected(host, true))}
        >
          ${picker.primaryLaunchLabel}
        </button>
      </footer>
    </section>
  </div>`;
}
