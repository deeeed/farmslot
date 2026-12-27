import { html, nothing } from 'lit';

import {
  EVAL_NO_RECIPES_HELP,
  EVAL_REVIEW_RETRY_CHOICES,
  evalReviewRetriesHelp,
  type EvalReviewRetryChoice,
  type EvalTaskProfile,
} from '@farmslot/protocol';
import { defaultModelForRunner, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';

import { EVAL_CANDIDATE_RUNNERS } from '../../utils/runner-options.js';
import { visibleReviewDispatchCatalog } from '../../utils/runner-visible-models.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import type { ReviewDispatchChangeDetail } from '../shared/review-dispatch-picker.js';

import { type CandidateTemplateChoice, EVAL_REVIEW_MODE_LABELS } from './eval-candidate-model.js';
import type { CandidateRow } from './eval-cockpit-url-state.js';

const executionPickers = new WeakMap<CandidateRow, ReviewDispatchViewModel>();

function executionPicker(row: CandidateRow) {
  const catalog = {
    runners: visibleReviewDispatchCatalog()
      .runners.filter((option) => EVAL_CANDIDATE_RUNNERS.some((id) => id === option.id))
      .map((option) => ({
        ...option,
        // Eval candidates persist runner/model only, so effort remains the supported default.
        efforts: [],
        defaultEffort: null,
        models: option.models.map((model) => ({ ...model, efforts: [] })),
      })),
  };
  let picker = executionPickers.get(row);
  if (!picker) {
    picker = new ReviewDispatchViewModel({
      context: { allowedActions: ['configure'] },
      catalog,
      sequence: [{ runner: row.runner, model: row.model || null, effort: null, mode: 'cold' }],
    });
    executionPickers.set(row, picker);
  } else picker.setCatalog(catalog);
  return picker;
}

export interface EvalCockpitCandidateMatrixRenderOptions {
  candidateRows: readonly CandidateRow[];
  reviewMaxRetries: number;
  setReviewMaxRetries: (value: EvalReviewRetryChoice) => void;
  selectedTaskProfile: EvalTaskProfile;
  /** Why the picked cases rule out a no-recipe baseline; null when they do not. */
  noRecipesProblem: string | null;
  advancedStrategyOpen: boolean;
  candidateTemplateOptionsLoading: boolean;
  candidateTemplateOptionsError: string;
  addRow: () => void;
  removeRow: (id: string) => void;
  updateRow: (id: string, patch: Partial<CandidateRow>) => void;
  setCandidateRunner: (id: string, runner: string) => void;
  setCandidateTemplate: (id: string, templatePath: string) => void;
  setAdvancedStrategyOpen: (open: boolean) => void;
  candidateLabel: (row: CandidateRow) => string;
  generatedCandidateLabel: (row: CandidateRow) => string;
  visibleModelsError: string;
  candidateTemplateChoices: (taskProfile: EvalTaskProfile) => CandidateTemplateChoice[];
  candidateTemplateSummary: (row: CandidateRow) => string;
  candidateVariant: (row: CandidateRow) => string;
}

function renderReviewRounds(
  options: Pick<
    EvalCockpitCandidateMatrixRenderOptions,
    'reviewMaxRetries' | 'setReviewMaxRetries' | 'selectedTaskProfile'
  >,
) {
  const { reviewMaxRetries } = options;
  return html`<section class="eval-panel" data-testid="eval-review-rounds">
    <div class="eval-panel-title">Review fix rounds</div>
    ${renderChoiceButtons({
      options: EVAL_REVIEW_RETRY_CHOICES,
      value: EVAL_REVIEW_RETRY_CHOICES.find((choice) => Number(choice) === reviewMaxRetries) ?? '0',
      ariaLabel: 'Review fix rounds',
      testId: 'eval-review-retries',
      onSelect: options.setReviewMaxRetries,
    })}
    <p class="eval-help">
      ${evalReviewRetriesHelp(reviewMaxRetries)} Applies to every arm; proof cases always run
      without fix rounds.
    </p>
  </section>`;
}

function renderPromptFields(
  row: CandidateRow,
  updateRow: EvalCockpitCandidateMatrixRenderOptions['updateRow'],
) {
  return html`<label class="field-label"
      >Prompt name
      <input
        placeholder="each case's own profile"
        .value=${row.promptName}
        @input=${(e: InputEvent) =>
          updateRow(row.id, {
            promptName: (e.target as HTMLInputElement).value,
          })}
      />
    </label>
    <label class="field-label"
      >Prompt hash
      <input
        placeholder="optional hash"
        .value=${row.promptHash}
        @input=${(e: InputEvent) =>
          updateRow(row.id, {
            promptHash: (e.target as HTMLInputElement).value,
          })}
      />
    </label>`;
}

/** The no-recipe baseline. One that is on can always be turned off, whatever the cases are. */
function renderNoRecipes(
  row: CandidateRow,
  {
    noRecipesProblem,
    updateRow,
  }: Pick<EvalCockpitCandidateMatrixRenderOptions, 'noRecipesProblem' | 'updateRow'>,
) {
  return html`<div class="no-recipes-field">
    <button
      type="button"
      class=${`choice-chip ${row.noRecipes ? 'active' : ''}`}
      data-testid="eval-arm-no-recipes"
      aria-pressed=${String(row.noRecipes)}
      ?disabled=${noRecipesProblem !== null && !row.noRecipes}
      @click=${() => updateRow(row.id, { noRecipes: !row.noRecipes })}
    >
      No recipes
    </button>
    <small class="base-choice-note" data-testid="eval-arm-no-recipes-help"
      >${noRecipesProblem ??
      `${EVAL_NO_RECIPES_HELP} Choose a worker template without recipe steps.`}</small
    >
  </div>`;
}

/** What the arm's worker is given besides its template. */
function renderArmResources(
  row: CandidateRow,
  options: Pick<EvalCockpitCandidateMatrixRenderOptions, 'noRecipesProblem' | 'updateRow'>,
) {
  const { updateRow } = options;
  return html`${renderNoRecipes(row, options)}
    <div class="candidate-advanced-grid">
      <label class="field-label"
        >Recipe libraries
        <input
          data-testid="eval-arm-libraries"
          placeholder="Project's own set"
          ?disabled=${row.noRecipes}
          .value=${row.recipeLibraries}
          @input=${(e: InputEvent) =>
            updateRow(row.id, {
              recipeLibraries: (e.target as HTMLInputElement).value,
            })}
        />
        <small class="base-choice-note">Names separated by commas.</small>
      </label>
      <label class="field-label"
        >Skills ref
        <input
          placeholder="Project's current skills"
          .value=${row.skillsRef}
          @input=${(e: InputEvent) =>
            updateRow(row.id, {
              skillsRef: (e.target as HTMLInputElement).value,
            })}
        />
        <small class="base-choice-note">Branch, tag or commit of the skills repo.</small>
      </label>
    </div>`;
}

export function renderEvalCockpitCandidateMatrix(options: EvalCockpitCandidateMatrixRenderOptions) {
  return html`
    ${renderReviewRounds(options)}
    <section class="eval-panel candidate-replay-panel">
      <div class="eval-panel-head">
        <div>
          <div class="eval-panel-title">Candidate arms</div>
          <div class="eval-muted">
            Every enabled arm runs every case, each in its own fresh trial.
          </div>
        </div>
        <button class="eval-button" data-testid="eval-add-arm" @click=${() => options.addRow()}>
          Add arm
        </button>
      </div>
      <div
        class="eval-notice-slot base-choice-note"
        role="status"
        data-testid="eval-template-status"
      >
        <span data-testid="eval-visible-models-error"
          >${options.visibleModelsError
            ? `Saved visible models could not be loaded: ${options.visibleModelsError} `
            : ''}</span
        >
        ${options.candidateTemplateOptionsError ||
        (options.candidateTemplateOptionsLoading ? 'Loading project template versions...' : '')}
      </div>
      <div class="candidate-card-list">
        ${options.candidateRows.map((row, index) => {
          const picker = executionPicker(row);
          return html`
            <article class=${`candidate-card ${row.enabled ? '' : 'disabled'}`}>
              <div class="candidate-card-head">
                <div>
                  <div class="candidate-card-title">${options.candidateLabel(row)}</div>
                  <div class="eval-muted">
                    Arm ${index + 1} · ${row.runner || 'runner'} / ${row.model || 'model'}
                  </div>
                </div>
                <div class="candidate-card-actions">
                  <button
                    class=${`choice-chip ${row.enabled ? 'active' : ''}`}
                    @click=${() => options.updateRow(row.id, { enabled: !row.enabled })}
                  >
                    ${row.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  <button
                    class="link-button"
                    @click=${() => options.removeRow(row.id)}
                    ?disabled=${options.candidateRows.length === 1}
                  >
                    Remove
                  </button>
                </div>
              </div>

              <div class="dispatch-like-block">
                <label class="field-label"
                  >Arm name
                  <input
                    placeholder=${options.generatedCandidateLabel(row)}
                    .value=${row.label}
                    @input=${(e: InputEvent) =>
                      options.updateRow(row.id, { label: (e.target as HTMLInputElement).value })}
                  />
                  <small class="base-choice-note">Leave blank to use the generated name.</small>
                </label>
              </div>

              <div class="dispatch-like-block">
                <review-dispatch-picker
                  .viewModel=${picker}
                  .discover=${false}
                  @review-dispatch-change=${(event: CustomEvent<ReviewDispatchChangeDetail>) => {
                    const selection = event.detail.selection!;
                    if (selection.runner !== row.runner)
                      options.setCandidateRunner(row.id, selection.runner);
                    options.updateRow(row.id, {
                      model:
                        selection.model ??
                        defaultModelForRunner(selection.runner, picker.catalog) ??
                        '',
                    });
                  }}
                ></review-dispatch-picker>
              </div>

              <div class="start-ref-field">
                <div class="field-label">Template</div>
                <div class="template-choice-grid" role="group" aria-label="Candidate template">
                  ${options.candidateTemplateChoices(options.selectedTaskProfile).map(
                    (option) => html`
                      <button
                        class=${`template-choice-button ${row.templatePath === option.path ? 'active' : ''}`}
                        aria-pressed=${row.templatePath === option.path ? 'true' : 'false'}
                        @click=${() => options.setCandidateTemplate(row.id, option.path)}
                      >
                        <span>${option.label}</span>
                        <small>${option.description}</small>
                      </button>
                    `,
                  )}
                </div>
                <div class="base-choice-note">
                  The gateway captures the exact template content hash and project commit at launch.
                </div>
              </div>

              ${renderArmResources(row, options)}

              <details
                class="candidate-template-details"
                ?open=${options.advancedStrategyOpen}
                @toggle=${(e: Event) => {
                  options.setAdvancedStrategyOpen((e.target as HTMLDetailsElement).open);
                }}
              >
                <summary>
                  Advanced axes <span>${options.candidateTemplateSummary(row)}</span>
                </summary>
                <p class="advanced-help">
                  Pin an exact template, prompt or harness when you compare revisions of one.
                </p>
                <div class="candidate-advanced-grid">
                  <div class="field-label">
                    Generated variant
                    <code class="readonly-axis">${options.candidateVariant(row)}</code>
                  </div>
                  <label class="field-label"
                    >Exact template path
                    <input
                      .value=${row.templatePath}
                      @input=${(e: InputEvent) =>
                        options.updateRow(row.id, {
                          templatePath: (e.target as HTMLInputElement).value,
                        })}
                    />
                  </label>
                  <label class="field-label"
                    >Template version/hash
                    <input
                      placeholder="optional version/hash"
                      .value=${row.templateHash}
                      @input=${(e: InputEvent) =>
                        options.updateRow(row.id, {
                          templateHash: (e.target as HTMLInputElement).value,
                        })}
                    />
                  </label>
                  ${renderPromptFields(row, options.updateRow)}
                  <label class="field-label"
                    >Harness ref
                    <input
                      placeholder="current"
                      ?disabled=${row.noRecipes}
                      .value=${row.harnessRef}
                      @input=${(e: InputEvent) =>
                        options.updateRow(row.id, {
                          harnessRef: (e.target as HTMLInputElement).value,
                        })}
                    />
                  </label>
                  <label class="field-label"
                    >Base recipe path
                    <input
                      placeholder="optional base recipe"
                      .value=${row.baseRecipePath}
                      @input=${(e: InputEvent) =>
                        options.updateRow(row.id, {
                          baseRecipePath: (e.target as HTMLInputElement).value,
                        })}
                    />
                  </label>
                  <div class="field-label">
                    Review label
                    ${renderChoiceButtons({
                      options: ['none', 'default', 'custom'] as const,
                      value: row.reviewMode,
                      labels: EVAL_REVIEW_MODE_LABELS,
                      ariaLabel: 'Review label',
                      onSelect: (reviewMode) => options.updateRow(row.id, { reviewMode }),
                    })}
                  </div>
                  ${row.reviewMode === 'custom'
                    ? html`
                        <label class="field-label"
                          >Review axis name
                          <input
                            placeholder="external-review"
                            .value=${row.reviewName}
                            @input=${(e: InputEvent) =>
                              options.updateRow(row.id, {
                                reviewName: (e.target as HTMLInputElement).value,
                              })}
                          />
                        </label>
                        <label class="field-label"
                          >Review axis version
                          <input
                            placeholder="optional version"
                            .value=${row.reviewVersion}
                            @input=${(e: InputEvent) =>
                              options.updateRow(row.id, {
                                reviewVersion: (e.target as HTMLInputElement).value,
                              })}
                          />
                        </label>
                      `
                    : nothing}
                </div>
                <label class="repeat-row"
                  ><input
                    type="checkbox"
                    .checked=${row.repeat}
                    @change=${(e: Event) =>
                      options.updateRow(row.id, {
                        repeat: (e.target as HTMLInputElement).checked,
                      })}
                  />
                  Force a new independent trial even when this exact candidate already exists</label
                >
              </details>
            </article>
          `;
        })}
      </div>
    </section>
  `;
}
