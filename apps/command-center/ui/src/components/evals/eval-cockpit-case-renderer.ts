import { html, nothing } from 'lit';

import { EVAL_TASK_PROFILES } from '@farmslot/protocol';

import {
  type EvalCaseCatalogItem,
  type EvalCaseFilterKind,
  type EvalCaseFilterTaskProfile,
  type EvalCaseSortDirection,
  type EvalCaseSortKey,
  formatCaseDate,
} from './eval-suite-helpers.js';

export interface EvalCockpitCaseBrowserRenderOptions {
  items: readonly EvalCaseCatalogItem[];
  preview: EvalCaseCatalogItem | null;
  projects: readonly string[];
  statuses: readonly string[];
  referencePickerOpen: boolean;
  caseQuery: string;
  caseProjectFilter: string;
  caseTaskProfileFilter: EvalCaseFilterTaskProfile;
  caseStatusFilter: string;
  caseKindFilter: EvalCaseFilterKind;
  caseSortKey: EvalCaseSortKey;
  caseSortDirection: EvalCaseSortDirection;
  previewCaseId: string;
  manualEntryOpen: boolean;
  closeReferencePicker: () => void;
  renderPreviewLinks: (preview: EvalCaseCatalogItem) => unknown;
  renderPreviewStats: (preview: EvalCaseCatalogItem) => unknown;
  setCaseQuery: (value: string) => void;
  setCaseProjectFilter: (value: string) => void;
  setCaseTaskProfileFilter: (value: EvalCaseFilterTaskProfile) => void;
  setCaseStatusFilter: (value: string) => void;
  setCaseKindFilter: (value: EvalCaseFilterKind) => void;
  setCaseSort: (sortKey: EvalCaseSortKey) => void;
  setPreviewCaseId: (id: string) => void;
  addCaseToBasket: (item: EvalCaseCatalogItem) => void;
  setManualEntryOpen: (open: boolean) => void;
  renderManualEntry: () => unknown;
}

function renderManualToggle(options: EvalCockpitCaseBrowserRenderOptions) {
  return html`<div class="manual-toggle-row">
      <button
        class="link-button"
        data-testid="eval-manual-toggle"
        @click=${() => {
          options.setManualEntryOpen(!options.manualEntryOpen);
        }}
      >
        ${options.manualEntryOpen ? 'Hide exact entry' : 'Case not listed'}
      </button>
      <span
        >Manual entry is for exact PR/package/git refs when no matching Farmslot run/package is
        listed.</span
      >
    </div>
    ${options.manualEntryOpen ? options.renderManualEntry() : nothing}`;
}

export function renderEvalCockpitCaseBrowser(options: EvalCockpitCaseBrowserRenderOptions) {
  const preview = options.preview;
  return html`
    ${options.referencePickerOpen
      ? html`
          <div
            class="modal-backdrop"
            @click=${() => {
              options.closeReferencePicker();
            }}
          >
            <section
              class="reference-modal"
              role="dialog"
              aria-modal="true"
              aria-label="Choose eval cases"
              @click=${(e: Event) => e.stopPropagation()}
            >
              <div class="modal-head">
                <div>
                  <div class="eval-panel-title">Choose cases</div>
                  <div class="eval-muted">
                    Search merged PRs and finished runs. Sort by date to find recent ones; review
                    and PR-complete follow-ups are hidden.
                  </div>
                </div>
                <button
                  class="eval-button"
                  data-layer-close
                  @click=${() => options.closeReferencePicker()}
                >
                  Close
                </button>
              </div>
              <div class="filter-grid">
                <label class="wide"
                  >Search
                  <input
                    placeholder="PR, title, run, package, git ref…"
                    .value=${options.caseQuery}
                    @input=${(e: InputEvent) => {
                      options.setCaseQuery((e.target as HTMLInputElement).value);
                    }}
                /></label>
                <label
                  >Project
                  <select
                    .value=${options.caseProjectFilter}
                    @change=${(e: Event) => {
                      options.setCaseProjectFilter((e.target as HTMLSelectElement).value);
                    }}
                  >
                    <option value="all">all projects</option>
                    ${options.projects.map(
                      (project) => html`<option value=${project}>${project}</option>`,
                    )}
                  </select>
                </label>
                <label
                  >Task profile
                  <select
                    .value=${options.caseTaskProfileFilter}
                    @change=${(e: Event) => {
                      options.setCaseTaskProfileFilter(
                        (e.target as HTMLSelectElement).value as EvalCaseFilterTaskProfile,
                      );
                    }}
                  >
                    <option value="all">all profiles</option>
                    ${EVAL_TASK_PROFILES.map(
                      (profile) => html`<option value=${profile}>${profile}</option>`,
                    )}
                  </select>
                </label>
                <label
                  >Status
                  <select
                    .value=${options.caseStatusFilter}
                    @change=${(e: Event) => {
                      options.setCaseStatusFilter((e.target as HTMLSelectElement).value);
                    }}
                  >
                    <option value="all">all statuses</option>
                    ${options.statuses.map(
                      (status) => html`<option value=${status}>${status}</option>`,
                    )}
                  </select>
                </label>
              </div>
              <div class="chip-row" aria-label="Case source filters">
                ${(
                  ['all', 'merged-pr', 'prior-run', 'package', 'git-ref'] as EvalCaseFilterKind[]
                ).map(
                  (kind) => html`
                    <button
                      class=${`chip ${options.caseKindFilter === kind ? 'active' : ''}`}
                      @click=${() => {
                        options.setCaseKindFilter(kind);
                      }}
                    >
                      ${kind === 'all' ? 'all sources' : kind}
                    </button>
                  `,
                )}
              </div>
              <div class="reference-picker-layout">
                <div class="reference-table-wrap">
                  <div class="reference-table reference-head">
                    ${[
                      ['title', 'Title'],
                      ['kind', 'Kind'],
                      ['profile', 'Profile'],
                      ['project', 'Project'],
                      ['status', 'Status'],
                      ['date', 'Date'],
                    ].map(
                      ([key, label]) => html`
                        <button
                          class="sort-head"
                          @click=${() => options.setCaseSort(key as EvalCaseSortKey)}
                        >
                          ${label}${options.caseSortKey === key
                            ? ` ${options.caseSortDirection === 'asc' ? '↑' : '↓'}`
                            : ''}
                        </button>
                      `,
                    )}
                    <span>Action</span>
                  </div>
                  <div class="reference-table-body">
                    ${options.items.length
                      ? options.items.map(
                          (item) => html`
                            <div
                              class=${`reference-table case-row ${options.previewCaseId === item.id ? 'previewing' : ''}`}
                              @click=${() => {
                                options.setPreviewCaseId(item.id);
                              }}
                            >
                              <div>
                                <div><strong>${item.primary}</strong></div>
                                <small>${item.secondary}</small>
                              </div>
                              <span class="badge muted-badge"
                                >${item.kind === 'merged-pr' ? 'merged PR' : item.kind}</span
                              >
                              <span class=${`run-type-chip ${item.carrierType ?? item.taskProfile}`}
                                >${item.carrierLabel ??
                                (item.taskProfile === 'fix-bug' ? 'BUG' : 'DEV')}</span
                              >
                              <span><small>${item.project}</small></span>
                              <span class="status-stack">
                                <small>${item.sourceStatusLabel}</small>
                                ${item.runStatusLabel
                                  ? html`<small>${item.runStatusLabel}</small>`
                                  : nothing}
                              </span>
                              <span><small>${formatCaseDate(item)}</small></span>
                              <button
                                class="eval-button primary add-reference"
                                ?disabled=${!item.selectable}
                                @click=${(e: Event) => {
                                  e.stopPropagation();
                                  options.addCaseToBasket(item);
                                }}
                              >
                                Add case
                              </button>
                            </div>
                          `,
                        )
                      : html`<div class="empty-state">No cases match the current filters.</div>`}
                  </div>
                </div>
                <div class="case-preview">
                  ${preview
                    ? html`
                        <div class="eval-panel-title">Preview</div>
                        <div class="preview-title">${preview.primary}</div>
                        <div class="eval-muted">${preview.secondary}</div>
                        ${options.renderPreviewLinks(preview)}
                        ${options.renderPreviewStats(preview)}
                        <dl>
                          <dt>Source</dt>
                          <dd>${preview.kind}</dd>
                          <dt>Project</dt>
                          <dd>${preview.project}</dd>
                          <dt>Run type</dt>
                          <dd>${preview.carrierLabel ?? preview.taskProfile}</dd>
                          <dt>Source status</dt>
                          <dd>${preview.sourceStatusLabel}</dd>
                          ${preview.runStatusLabel
                            ? html`<dt>Run status</dt>
                                <dd>${preview.runStatusLabel}</dd>`
                            : nothing}
                          <dt>Selectable</dt>
                          <dd>${preview.suitabilityLabel}</dd>
                          <dt>Date</dt>
                          <dd>${formatCaseDate(preview)}</dd>
                          <dt>Task profile</dt>
                          <dd>${preview.taskProfile}</dd>
                          ${preview.runId
                            ? html`<dt>Run</dt>
                                <dd>${preview.runId}</dd>`
                            : nothing}
                          ${preview.familyId
                            ? html`<dt>Family</dt>
                                <dd>${preview.familyId}</dd>`
                            : nothing}
                          <dt>Source key</dt>
                          <dd>${preview.sourceKey}</dd>
                        </dl>
                        ${preview.warnings.length
                          ? html`<div class="eval-error slim">${preview.warnings.join(' ')}</div>`
                          : nothing}
                        <button
                          class="eval-button primary"
                          ?disabled=${!preview.selectable}
                          @click=${() => options.addCaseToBasket(preview)}
                        >
                          Add case
                        </button>
                      `
                    : html`<div class="empty-state">
                        Select a case to preview source metadata.
                      </div>`}
                </div>
              </div>
              ${renderManualToggle(options)}
            </section>
          </div>
        `
      : nothing}
  `;
}
