import { css, html, nothing, unsafeCSS } from 'lit';

import {
  EVAL_LAUNCH_STEPS,
  EVAL_UNJUDGED_LABEL,
  type EvalLaunchStep,
  evalMatrixSummary,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

const STEP_LABELS: Record<EvalLaunchStep, string> = {
  cases: 'Dataset & cases',
  arms: 'Arms & review loop',
  launch: 'Budget & launch',
};

export function renderEvalLaunchWizard(options: {
  step: EvalLaunchStep;
  caseCount: number;
  armCount: number;
  reviewMaxRetries: number;
  review?: false;
  evalSlotCap: number;
  busy: string;
  error: string;
  setStep: (step: EvalLaunchStep) => void;
  content: unknown;
}) {
  const at = EVAL_LAUNCH_STEPS.indexOf(options.step);
  const { reviewMaxRetries, review } = options;
  const rounds = reviewMaxRetries
    ? `up to ${reviewMaxRetries} fix round${reviewMaxRetries === 1 ? '' : 's'}`
    : 'first pass only';
  const previous = EVAL_LAUNCH_STEPS[at - 1];
  const next = EVAL_LAUNCH_STEPS[at + 1];
  return html`<div class="eval-cockpit launch-wizard">
    <div class="wizard-head">
      <ol class="steps" aria-label="Launch steps">
        ${EVAL_LAUNCH_STEPS.map(
          (step, index) =>
            html`<li>
              <button
                type="button"
                class="step"
                data-testid=${`eval-step-${step}`}
                aria-current=${step === options.step ? 'step' : 'false'}
                @click=${() => options.setStep(step)}
              >
                <span class="step-number">${index + 1}</span> ${STEP_LABELS[step]}
              </button>
            </li>`,
        )}
      </ol>
      <div class="matrix-bar">
        <div class="matrix-summary" data-testid="eval-matrix-summary" role="status">
          <strong>${evalMatrixSummary(options.caseCount, options.armCount)}</strong>
          <span
            >${review === false ? EVAL_UNJUDGED_LABEL : rounds} · ${options.evalSlotCap} parallel
            slot${options.evalSlotCap === 1 ? '' : 's'}</span
          >
        </div>
        <div
          class="eval-notice-slot ${options.error
            ? 'eval-error'
            : options.busy
              ? 'eval-status'
              : ''}"
          role="status"
          data-testid="eval-operation-status"
        >
          ${options.error || (options.busy ? `${options.busy}…` : '')}
        </div>
      </div>
    </div>
    ${options.content}
    <div class="wizard-foot">
      ${previous
        ? html`<button class="eval-button" @click=${() => options.setStep(previous)}>
            Back to ${STEP_LABELS[previous].toLowerCase()}
          </button>`
        : html`<span></span>`}
      ${next
        ? html`<button
            class="eval-button primary"
            data-testid="eval-step-next"
            @click=${() => options.setStep(next)}
          >
            Next: ${STEP_LABELS[next].toLowerCase()}
          </button>`
        : nothing}
    </div>
  </div>`;
}

export const evalWizardStyles = css`
  .launch-wizard {
    grid-template-columns: minmax(0, 1fr);
    padding-top: 0;
  }
  .launch-wizard > * {
    min-width: 0;
  }
  .wizard-head {
    position: sticky;
    top: 0;
    z-index: 2;
    display: grid;
    gap: 8px;
    padding: 12px 0 8px;
    background: ${unsafeCSS(colors.bgBase)};
  }
  .steps {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .step {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    font: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
    color: ${unsafeCSS(colors.textSecondary)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}55;
    border-radius: 6px;
  }
  .step[aria-current='step'] {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
  }
  .step-number {
    flex: none;
    width: 20px;
    line-height: 20px;
    border-radius: 50%;
    text-align: center;
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .step[aria-current='step'] .step-number {
    background: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.bgBase)};
  }
  .matrix-bar {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr));
    align-items: center;
    padding: 2px 12px;
    font-size: 13px;
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgCard)};
  }
  .matrix-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 14px;
    align-items: baseline;
    padding: 6px 0;
  }
  .matrix-bar span,
  .launch-wizard :is(p, .eval-muted, small, .eval-help, label, .field-label) {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
    text-transform: none;
    letter-spacing: 0;
  }
  .wizard-foot {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
  .field {
    display: grid;
    gap: 6px;
  }
  .wide {
    grid-column: 1 / -1;
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    padding: 7px 8px;
    font: inherit;
    font-size: 12px;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgBase)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}55;
    border-radius: 4px;
  }
  .pick-list {
    display: grid;
    gap: 6px;
    margin: 10px 0 0;
    padding: 0;
    list-style: none;
  }
  .pick-list label {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 4px 10px;
    align-items: start;
    padding: 8px 10px;
    cursor: pointer;
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    border-radius: 6px;
  }
  .pick-list label:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .pick-list input {
    width: auto;
    margin: 3px 0 0;
  }
  .pick-list strong {
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }
  .case-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    margin-top: 4px;
  }
  .problem {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    margin: 4px 0 0;
  }
  .plan-scroll {
    overflow: auto;
    max-height: 48vh;
  }
  .plan-table {
    border-collapse: collapse;
    width: 100%;
    font-size: 12px;
  }
  .plan-table :is(th, td) {
    padding: 8px 10px;
    text-align: left;
    vertical-align: top;
    overflow-wrap: anywhere;
    border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}44;
  }
  .plan-table th {
    min-width: 150px;
  }
  .arm-number {
    color: ${unsafeCSS(colors.textSecondary)};
    font-weight: normal;
  }
  .readiness {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
    gap: 12px;
  }
  .problems {
    margin: 8px 0 0;
    padding-left: 18px;
    font-size: 12px;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  @media (max-width: 640px) {
    .launch-wizard {
      padding: 0 8px 40px;
      scrollbar-gutter: auto;
    }
    .step {
      flex-direction: column;
      align-items: flex-start;
      padding: 6px 8px;
      font-size: 11px;
    }
    .modal-backdrop {
      padding: 0;
    }
    .plan-table th {
      min-width: 110px;
    }
  }
`;
