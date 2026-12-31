import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type { FlowType } from '@farmslot/protocol';

import '../shared/voice-field.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import {
  parseQuickDropInput,
  QUICK_DROP_FLOW_OPTIONS,
  quickDropKindLabel,
  type QuickDropParsedItem,
} from './quick-drop-parser.js';

export interface QuickDropDrawerOptions {
  open: boolean;
  rawInput: string;
  targetGraphTitle?: string;
  project: string;
  projects: readonly string[];
  flowType: FlowType;
  pinnedSlotId: string;
  eligibleSlots: readonly string[];
  existingRefs?: ReadonlySet<string>;
  busy: boolean;
  error: string;
  notice: string;
  disabled: boolean;
  onInputChange: (value: string) => void;
  onProjectChange: (project: string) => void;
  onFlowChange: (flowType: FlowType) => void;
  onSlotChange: (slotId: string) => void;
  onClear: () => void;
  onClose: () => void;
  onSubmit: (items: QuickDropParsedItem[]) => void;
}

export const workGraphQuickDropStyles = css`
  .quick-drop-drawer {
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    background: linear-gradient(180deg, #0d1628 0%, #09101d 100%);
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.xl)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .quick-drop-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .quick-drop-title {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 800;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .quick-drop-sub {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .quick-drop-controls {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
  }

  .quick-drop-field {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .quick-drop-field select {
    min-width: 120px;
    padding: 5px 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }

  .quick-drop-body {
    display: grid;
    grid-template-columns: minmax(280px, 1.15fr) minmax(240px, 0.85fr);
    gap: ${unsafeCSS(spacing.md)};
    align-items: start;
  }

  @media (max-width: 960px) {
    .quick-drop-body {
      grid-template-columns: 1fr;
    }
  }

  .quick-drop-textarea {
    box-sizing: border-box;
    width: 100%;
    min-height: 92px;
    resize: vertical;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: 8px 10px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.45;
  }

  .quick-drop-textarea:focus-visible {
    outline: none;
    border-color: ${unsafeCSS(colors.accent)};
  }

  .quick-drop-preview {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    background: #070c16;
    padding: 8px 10px;
    min-height: 92px;
    max-height: 168px;
    overflow: auto;
    display: grid;
    align-content: start;
    gap: 6px;
  }

  .quick-drop-preview-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: ${unsafeCSS(colors.textMuted)};
  }

  .quick-drop-preview-item {
    display: flex;
    align-items: baseline;
    gap: 6px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
    padding: 4px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
  }

  .quick-drop-kind {
    flex: 0 0 auto;
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}14;
  }

  .quick-drop-ref {
    flex: 0 0 auto;
    color: ${unsafeCSS(colors.statusWarn)};
    font-weight: 700;
  }

  .quick-drop-item-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .quick-drop-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .quick-drop-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .quick-drop-btn {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
    padding: 5px 10px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
  }

  .quick-drop-btn.primary {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.bgBase)};
  }

  .quick-drop-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
`;

function renderQuickDropControls(
  options: QuickDropDrawerOptions,
  projectList: readonly string[],
): TemplateResult {
  return html`
    <div class="quick-drop-controls">
      <label class="quick-drop-field">
        <span>Project</span>
        <select
          data-testid="quick-drop-project"
          .value=${options.project}
          ?disabled=${options.busy}
          @change=${(event: Event) =>
            options.onProjectChange((event.target as HTMLSelectElement).value)}
        >
          ${projectList.map(
            (proj) =>
              html`<option value=${proj} ?selected=${proj === options.project}>${proj}</option>`,
          )}
        </select>
      </label>
      <label class="quick-drop-field">
        <span>Flow</span>
        <select
          data-testid="quick-drop-flow"
          .value=${options.flowType}
          ?disabled=${options.busy}
          @change=${(event: Event) =>
            options.onFlowChange((event.target as HTMLSelectElement).value as FlowType)}
        >
          ${QUICK_DROP_FLOW_OPTIONS.map(
            (opt) =>
              html`<option value=${opt.value} ?selected=${opt.value === options.flowType}>
                ${opt.label}
              </option>`,
          )}
        </select>
      </label>
      <label class="quick-drop-field">
        <span>Lane</span>
        <select
          data-testid="quick-drop-slot"
          .value=${options.pinnedSlotId}
          ?disabled=${options.busy}
          @change=${(event: Event) =>
            options.onSlotChange((event.target as HTMLSelectElement).value)}
        >
          <option value="">Auto / Any Eligible Slot</option>
          ${options.eligibleSlots.map(
            (slotId) =>
              html`<option value=${slotId} ?selected=${slotId === options.pinnedSlotId}>
                ${slotId}
              </option>`,
          )}
        </select>
      </label>
      <button
        type="button"
        class="quick-drop-btn"
        data-testid="quick-drop-close"
        @click=${options.onClose}
      >
        Hide
      </button>
    </div>
  `;
}

function renderQuickDropPreview(
  items: readonly QuickDropParsedItem[],
  duplicateCount: number,
): TemplateResult {
  return html`
    <div class="quick-drop-preview" data-testid="quick-drop-preview">
      <div class="quick-drop-preview-head">
        <span>Parsed items (${items.length})</span>
        ${duplicateCount > 0 ? html`<span>${duplicateCount} duplicate skipped</span>` : nothing}
      </div>
      ${items.length === 0
        ? html`<div class="quick-drop-sub">
            Start typing or paste tickets/URLs to preview items before adding to the plan.
          </div>`
        : items.map(
            (item) => html`
              <div class="quick-drop-preview-item" data-testid="quick-drop-preview-item">
                <span class="quick-drop-kind">${quickDropKindLabel(item.kind)}</span>
                ${item.sourceRef && item.sourceRef !== item.title
                  ? html`<span class="quick-drop-ref">${item.sourceRef}</span>`
                  : nothing}
                <span class="quick-drop-item-title" title=${item.title}>${item.title}</span>
              </div>
            `,
          )}
    </div>
  `;
}

export function renderQuickDropDrawer(
  options: QuickDropDrawerOptions,
): TemplateResult | typeof nothing {
  if (!options.open) return nothing;
  const parsed = parseQuickDropInput(options.rawInput, { existingRefs: options.existingRefs });
  const projectList = options.projects.includes(options.project)
    ? options.projects
    : [options.project, ...options.projects].filter(Boolean);

  return html`
    <section class="quick-drop-drawer" data-testid="work-graph-quick-drop-drawer">
      <div class="quick-drop-head">
        <div>
          <div class="quick-drop-title">Add steps</div>
          <div class="quick-drop-sub">
            Paste ticket keys (PROJ-101, PROJ-102), GitHub PR/issue URLs, or plain task titles.
          </div>
        </div>
        ${renderQuickDropControls(options, projectList)}
      </div>

      <div class="quick-drop-body">
        <voice-field .subject=${'quick-drop'} ?disabled=${options.busy}>
          <textarea
            class="quick-drop-textarea"
            data-testid="quick-drop-input"
            placeholder="PROJ-101, PROJ-102&#10;https://github.com/org/repo/pull/42&#10;Harden retry loop for webhook worker"
            .value=${options.rawInput}
            ?disabled=${options.busy}
            @input=${(event: Event) =>
              options.onInputChange((event.target as HTMLTextAreaElement).value)}
          ></textarea>
        </voice-field>
        ${renderQuickDropPreview(parsed.items, parsed.duplicateCount)}
      </div>

      ${options.error
        ? html`<div class="config-error" data-testid="quick-drop-error">${options.error}</div>`
        : nothing}
      ${options.notice
        ? html`<div class="config-message" data-testid="quick-drop-notice">${options.notice}</div>`
        : nothing}

      <div class="quick-drop-footer">
        <div class="quick-drop-sub" data-testid="quick-drop-target">
          Items are added together as ready steps on
          <strong>${options.targetGraphTitle || options.project}</strong>
          ${options.targetGraphTitle ? html` (${options.project})` : nothing}.
        </div>
        <div class="quick-drop-actions">
          <button
            type="button"
            class="quick-drop-btn"
            ?disabled=${options.busy || !options.rawInput.trim()}
            @click=${options.onClear}
          >
            Clear
          </button>
          <button
            type="button"
            class="quick-drop-btn primary"
            data-testid="quick-drop-submit"
            ?disabled=${options.disabled || options.busy || parsed.items.length === 0}
            @click=${() => options.onSubmit(parsed.items)}
          >
            ${options.busy ? 'Adding…' : `Add to Plan (${parsed.items.length})`}
          </button>
        </div>
      </div>
    </section>
  `;
}
