import { css, html } from 'lit';

import { EVAL_NO_RECIPES_HELP } from '@farmslot/protocol';

import type { CandidateRow } from './eval-cockpit-url-state.js';

export interface ArmResourceOptions {
  /** Why the picked cases rule out a no-recipe baseline; null when they do not. */
  noRecipesProblem: string | null;
  updateRow: (id: string, patch: Partial<CandidateRow>) => void;
}

export const armResourceStyles = css`
  .choice-chip:disabled,
  .field-label input:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
  .no-recipes-field {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
`;

/** The no-recipe baseline. One that is on can always be turned off, whatever the cases are. */
function renderNoRecipes(row: CandidateRow, { noRecipesProblem, updateRow }: ArmResourceOptions) {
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
export function renderArmResources(row: CandidateRow, options: ArmResourceOptions) {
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

export function renderHarnessRef(row: CandidateRow, { updateRow }: ArmResourceOptions) {
  return html`<label class="field-label"
    >Harness ref
    <input
      placeholder="current"
      ?disabled=${row.noRecipes}
      .value=${row.harnessRef}
      @input=${(e: InputEvent) =>
        updateRow(row.id, { harnessRef: (e.target as HTMLInputElement).value })}
    />
  </label>`;
}
