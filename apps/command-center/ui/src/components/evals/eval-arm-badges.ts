// How every Evals view names an arm and its state: runner and model, harness, slot, task profile,
// recipes, trial counts and review verdicts.
import { css, html, nothing, unsafeCSS } from 'lit';

import {
  EVAL_ARM_MODE_LABELS,
  type EvalArmMode,
  evalLiveReviewView,
  type EvalLiveRollup,
  evalRunModel,
  type RunListRow,
  runWorkerEffort,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import {
  type FlowBadgePresentation,
  flowBadgeStyles,
  renderFlowBadge,
} from '../shared/flow-badge.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

/** Review and proof cases run in another flow, whose color they keep under their own name. */
const PROFILE_FLOWS: Record<string, { flow: string; label: string }> = {
  review: { flow: 'review-pr', label: 'REVIEW' },
  proof: { flow: 'qa', label: 'PROOF' },
};

export function evalProfileBadge(profile: string): {
  flow: string;
  overrides: Partial<FlowBadgePresentation>;
} {
  const known = PROFILE_FLOWS[profile];
  return {
    flow: known?.flow ?? profile,
    overrides: { title: `Task profile: ${profile}`, ...(known ? { label: known.label } : {}) },
  };
}

export function renderEvalProfileBadge(profile: string) {
  const { flow, overrides } = evalProfileBadge(profile);
  return renderFlowBadge(flow, overrides);
}

/** Only a harness that says more than the runner already does. */
export const evalHarnessChip = (harness: string, runner: string): string =>
  harness && harness !== runner ? harness : '';

export function renderEvalHarnessChip(harness: string, runner: string) {
  const text = evalHarnessChip(harness, runner);
  return text
    ? html`<span class="arm-chip" data-testid="eval-harness-chip" title="Harness profile"
        >${text}</span
      >`
    : nothing;
}

/** The runner, model and effort of one live trial, and the slot it holds. */
export function renderEvalRunEngine(run: RunListRow) {
  const { runner } = run.metrics;
  const model = evalRunModel(run);
  return html`<div class="arm-badges" data-testid="eval-run-engine">
    ${renderRunnerModelBadge(
      {
        runner,
        model,
        effort: runWorkerEffort(run),
        hideDefaultEffort: true,
      },
      'Runner not recorded',
    )}
    ${run.slotId
      ? html`<span class="arm-chip" data-testid="eval-slot-chip" title="Slot">${run.slotId}</span>`
      : nothing}
  </div>`;
}

export function renderEvalRecipeArm(mode: EvalArmMode | null, libraries: readonly string[]) {
  return html`<span
      class="arm-chip recipes ${mode ?? 'unknown'}"
      data-testid="eval-recipe-arm"
      title="Recipe arm"
      >${mode ? EVAL_ARM_MODE_LABELS[mode] : 'Recipes not recorded'}</span
    >${libraries.map(
      (library) => html`<span class="arm-chip" title="Recipe library">${library}</span>`,
    )}`;
}

const COUNTS = ['done', 'active', 'failed'] as const;

/** How many trials an arm has, with a pill for each state that holds one. */
export function renderEvalTrialCounts(row: EvalLiveRollup) {
  return html`<div class="arm-badges" data-testid="eval-trial-counts">
    <strong>${row.trials} trial${row.trials === 1 ? '' : 's'}</strong>
    ${COUNTS.filter((state) => row[state]).map(
      (state) => html`<span class="count-pill ${state}">${row[state]} ${state}</span>`,
    )}
  </div>`;
}

export function renderEvalReviewVerdict(row: EvalLiveRollup) {
  const { verdict, unreviewed } = evalLiveReviewView(row);
  return html`<div data-testid="eval-review-verdict">
    ${verdict}${unreviewed
      ? html` <span class="arm-chip" data-testid="eval-unreviewed">${unreviewed}</span>`
      : nothing}
  </div>`;
}

export const evalArmBadgeStyles = [
  flowBadgeStyles,
  css`
    .arm-badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 6px;
      min-width: 0;
      max-width: 100%;
    }
    .arm-badges > * {
      min-width: 0;
      max-width: 100%;
    }
    .arm-chip,
    .count-pill {
      display: inline-block;
      box-sizing: border-box;
      max-width: 100%;
      padding: 1px 7px;
      border: 1px solid ${unsafeCSS(colors.textMuted)}88;
      border-radius: 4px;
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 10px;
      line-height: 16px;
      overflow-wrap: anywhere;
    }
    .arm-chip.recipes {
      font-weight: 700;
    }
    .arm-chip.recipes.with {
      border-color: ${unsafeCSS(colors.accentHover)};
      color: ${unsafeCSS(colors.textAccent)};
    }
    .arm-chip.recipes.unknown {
      border-style: dashed;
    }
    .count-pill {
      border-radius: 999px;
      white-space: nowrap;
    }
    .count-pill.done {
      border-color: ${unsafeCSS(colors.statusOk)}88;
      color: ${unsafeCSS(colors.statusOk)};
    }
    .count-pill.active {
      border-color: ${unsafeCSS(colors.accentHover)};
      color: ${unsafeCSS(colors.textAccent)};
    }
    .count-pill.failed {
      border-color: ${unsafeCSS(colors.statusFail)};
      color: color-mix(in srgb, ${unsafeCSS(colors.statusFail)} 72%, white);
    }
    /* The views have a badge and a pill of their own, which would repaint these. */
    .badge.flow-badge {
      border-radius: 4px;
      color: #000;
    }
    .status-pill.done {
      border-color: ${unsafeCSS(colors.statusOk)}66;
      color: ${unsafeCSS(colors.statusOk)};
    }
  `,
];
