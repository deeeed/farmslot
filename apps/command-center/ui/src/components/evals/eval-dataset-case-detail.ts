// One case of the open dataset: where it comes from, its prompt and its trials side by side.
import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import {
  type EvalBenchTrial,
  type EvalCaseReference,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
} from '@farmslot/protocol';

import './eval-case-provenance.js';
import './eval-case-prompt.js';
import './eval-intake-view.js';

import { efficiency, integrity, outcome } from './eval-dataset-cells.js';
import { caseSource, type EvalArm } from './eval-dataset-model.js';

export interface EvalCaseDetailOptions {
  datasetId: string;
  cases: readonly EvalDatasetCase[];
  caseId: string;
  /** What the case's reference package records of the original change. */
  reference?: EvalCaseReference;
  arms: readonly EvalArm[];
  /** Absent without arms. */
  base?: EvalArm;
  /** Where `open('')` leads; the matrix when omitted. */
  backLabel?: string;
  /** Shown under the case's name. */
  membership?: unknown;
  /** Opens another case; empty goes back. */
  open: (caseId: string) => void;
  /** Opens Launch with only this case picked. */
  launch: () => void;
  saved: () => void;
  tags: (entry: EvalDatasetCase) => unknown;
  pin: (arm: EvalArm) => unknown;
  /** The case's live trials, apart from the archived ones of the arms. */
  live: unknown;
  openEvidence: (trial: EvalBenchTrial, base?: EvalBenchTrial[]) => void;
}

function renderCaseBar({ cases, open, launch }: EvalCaseDetailOptions, index: number) {
  const step = (offset: number, label: string) =>
    html`<button
      class="eval-button"
      data-testid=${`eval-case-${label.toLowerCase()}`}
      ?disabled=${!cases[index + offset]}
      @click=${() => open(cases[index + offset].caseId)}
    >
      ${label}
    </button>`;
  return html`<div class="bar case-switch">
    ${step(-1, 'Previous')}
    <label
      >Case ${index + 1} of ${cases.length}
      <select
        data-testid="eval-case-choice"
        aria-label="Case to show"
        @change=${(event: Event) => open((event.target as HTMLSelectElement).value)}
      >
        ${cases.map(
          (entry, position) =>
            html`<option value=${entry.caseId} .selected=${position === index}>
              ${position + 1}. ${entry.label || entry.caseId}
            </option>`,
        )}
      </select></label
    >
    ${step(1, 'Next')}
    <button
      class="eval-button primary"
      data-testid="eval-launch-case"
      ?disabled=${!evalDatasetLaunchCase(cases[index])}
      @click=${launch}
    >
      Launch trial
    </button>
  </div>`;
}

export function renderEvalCaseDetail(options: EvalCaseDetailOptions) {
  const { cases, caseId, arms, base, open, pin, live, openEvidence } = options;
  const index = cases.findIndex((c) => c.caseId === caseId);
  const entry = cases[index];
  const back = html`<button
    class="eval-button"
    data-testid="eval-case-back"
    @click=${() => open('')}
  >
    ${options.backLabel ?? 'Back to matrix'}
  </button>`;
  if (!entry)
    return html`${back}
      <p role="alert">Case not found in this dataset.</p>`;
  return html`<div class="eval-panel-head">${back}${renderCaseBar(options, index)}</div>
    <div>
      <h2>${entry.label || entry.caseId}</h2>
      ${options.membership ?? nothing} ${options.tags(entry)}
      ${keyed(
        entry.caseId,
        html`<eval-case-provenance
          .datasetId=${options.datasetId}
          .entry=${entry}
          .reference=${options.reference}
          @eval-case-saved=${options.saved}
        ></eval-case-provenance>`,
      )}
      <small>${caseId} · ${entry.taskProfile} · ${caseSource(entry)}</small>
      <code>Objective ${entry.objectiveHash}</code>
    </div>
    <eval-case-prompt .entry=${entry}></eval-case-prompt>
    ${live} ${arms.length ? html`<h3>Archived benchmark trials</h3>` : nothing}
    <div class="cards">
      ${arms.map(
        (arm) =>
          html`<article class="eval-panel ${arm === base ? 'base' : ''}">
            ${pin(arm)}
            ${arm.byCase.get(caseId)?.map(
              (trial) =>
                html`<div>
                  ${outcome(
                    trial,
                    arm === base ? undefined : base?.byCase.get(caseId),
                  )}${efficiency(trial)}${integrity(trial)}
                  <small>${trial.host ?? 'Host unknown'} · ${trial.runId}</small>
                  <button
                    class="eval-button"
                    @click=${() => openEvidence(trial, base?.byCase.get(caseId))}
                  >
                    Diff & evidence
                  </button>
                </div>`,
            ) ?? 'No matching run'}
          </article>`,
      )}
    </div>
    ${entry.candidateStrategies.length
      ? html`<section class="eval-panel">
          <strong>Stored strategies</strong>${entry.candidateStrategies.map(
            (s) =>
              html`<p>
                ${s.label} · ${s.axes?.model?.name} <code>${s.candidateStrategyFingerprint}</code>
              </p>`,
          )}
        </section>`
      : nothing}
    ${keyed(entry.caseId, html`<eval-intake-view .entry=${entry}></eval-intake-view>`)}`;
}
