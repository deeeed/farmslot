import { html, nothing } from 'lit';

import {
  EVAL_UNJUDGED_LABEL,
  evalCaseReviewRetries,
  evalMatrixSummary,
  type SlotStatus,
} from '@farmslot/protocol';

import { renderProfileBadge } from './eval-case-fields.js';
import {
  type EvalCoverageController,
  renderCoverageBadge,
  renderCoverageCheck,
} from './eval-coverage.js';
import { evalSlotReadiness } from './eval-launch-readiness.js';
import type { EvalSelectedCase } from './eval-suite-helpers.js';

export interface EvalLaunchPlanOptions {
  cases: readonly EvalSelectedCase[];
  arms: readonly { id: string; label: string }[];
  problems: readonly string[];
  reviewMaxRetries: number;
  review?: false;
  slots: readonly SlotStatus[];
  coverage: EvalCoverageController;
  busy: string;
  evalSlotCap: number;
  setEvalSlotCap: (value: number) => void;
  launch: () => void;
}

function renderMatrix(options: EvalLaunchPlanOptions) {
  const { cases, arms, coverage, reviewMaxRetries, review } = options;
  const trialText = ({ taskProfile }: EvalSelectedCase) => {
    if (review === false) return `1 trial · ${EVAL_UNJUDGED_LABEL}`;
    return evalCaseReviewRetries(taskProfile, reviewMaxRetries)
      ? `1 trial, up to ${reviewMaxRetries} fix round${reviewMaxRetries === 1 ? '' : 's'}`
      : '1 trial, first pass';
  };
  return html`<div class="plan-scroll" tabindex="0" role="region" aria-label="Planned trials">
    <table class="plan-table" data-testid="eval-plan-matrix">
      <thead>
        <tr>
          <th>Case</th>
          ${arms.map(
            (arm, index) =>
              html`<th>
                ${arm.label}
                <div class="arm-number">Arm ${index + 1}</div>
              </th>`,
          )}
        </tr>
      </thead>
      <tbody>
        ${cases.map(
          (item) =>
            html`<tr>
              <th scope="row">
                ${item.label}
                <div class="case-meta">
                  ${renderProfileBadge(item.taskProfile)}${renderCoverageBadge(coverage.view(item))}
                </div>
              </th>
              ${arms.map(() => html`<td>${trialText(item)}</td>`)}
            </tr>`,
        )}
      </tbody>
    </table>
  </div>`;
}

export function renderEvalLaunchPlan(options: EvalLaunchPlanOptions) {
  const { cases, arms, problems, busy } = options;
  const trials = cases.length * arms.length;
  const projects = [...new Set(cases.map((item) => item.project))];
  return html`<section class="eval-panel">
      <div class="eval-panel-head">
        <div class="eval-panel-title">Planned trials</div>
        <div>${renderCoverageCheck(options.coverage, cases)}</div>
      </div>
      ${trials
        ? renderMatrix(options)
        : html`<p>${evalMatrixSummary(cases.length, arms.length)}</p>`}
    </section>
    <section class="eval-panel">
      <div class="readiness">
        <div>
          <label
            >Parallel slot cap
            <input
              type="number"
              min="1"
              data-testid="eval-slot-cap"
              .value=${String(options.evalSlotCap)}
              @change=${(event: Event) =>
                options.setEvalSlotCap(Number((event.target as HTMLInputElement).value))}
            />
          </label>
          <p>At most this many trials of the suite run at once. The rest wait in the queue.</p>
        </div>
        <div data-testid="eval-slot-readiness">
          <div class="field-label">Slots</div>
          ${projects.map((project) => {
            const { free, total } = evalSlotReadiness(options.slots, project);
            return html`<p>${project}: ${free} of ${total} ready</p>`;
          })}
        </div>
      </div>
      ${problems.length
        ? html`<ul class="problems" data-testid="eval-launch-problems">
            ${problems.map((problem) => html`<li>${problem}</li>`)}
          </ul>`
        : nothing}
      <div class="wizard-foot">
        <p>Trials keep their output as artifacts. They open no PR and push nothing.</p>
        <button
          class="eval-button primary"
          data-testid="eval-launch"
          ?disabled=${problems.length > 0 || Boolean(busy)}
          @click=${options.launch}
        >
          Launch ${trials} trial${trials === 1 ? '' : 's'}
        </button>
      </div>
    </section>`;
}
