// One case of the open dataset: its trials per arm, and every other case one press away.
import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import type { EvalBenchTrial, EvalDatasetCase } from '@farmslot/protocol';

import './eval-intake-view.js';

import { efficiency, integrity, outcome } from './eval-dataset-cells.js';
import { caseSource, type EvalArm } from './eval-dataset-model.js';

export interface EvalCaseDetailOptions {
  cases: readonly EvalDatasetCase[];
  caseId: string;
  arms: readonly EvalArm[];
  base: EvalArm;
  /** Opens another case; empty goes back to the matrix. */
  open: (caseId: string) => void;
  pin: (arm: EvalArm) => unknown;
  /** The case's live trials, apart from the archived ones of the arms. */
  live: unknown;
  openEvidence: (trial: EvalBenchTrial, base?: EvalBenchTrial[]) => void;
}

export function renderEvalCaseDetail(options: EvalCaseDetailOptions) {
  const { cases, caseId, arms, base, open, pin, live, openEvidence } = options;
  const index = cases.findIndex((c) => c.caseId === caseId);
  const entry = cases[index];
  const back = html`<button class="eval-button" @click=${() => open('')}>Back to matrix</button>`;
  if (!entry)
    return html`${back}
      <p role="alert">Case not found in this dataset.</p>`;
  return html`<div class="eval-panel-head">
      ${back}
      <div class="bar">
        ${[-1, 1].map(
          (offset) =>
            html`<button
              class="eval-button"
              ?disabled=${!cases[index + offset]}
              @click=${() => open(cases[index + offset].caseId)}
            >
              ${offset === 1 ? 'Next' : 'Previous'}
            </button>`,
        )}
      </div>
    </div>
    <nav class="case-list" aria-label="Cases of this dataset">
      ${cases.map(
        (other) =>
          html`<button
            class="eval-button"
            data-testid="eval-case-choice"
            aria-current=${other === entry}
            @click=${() => open(other.caseId)}
          >
            ${other.label || other.caseId}
          </button>`,
      )}
    </nav>
    <div>
      <h2>${entry.label || entry.caseId}</h2>
      <small>${caseId} · ${entry.taskProfile} · ${caseSource(entry)}</small>
      <code>Objective ${entry.objectiveHash}</code>
    </div>
    ${live} ${arms.length ? html`<h3>Archived benchmark trials</h3>` : nothing}
    <div class="cards">
      ${arms.map(
        (arm) =>
          html`<article class="eval-panel ${arm === base ? 'base' : ''}">
            ${pin(arm)}
            ${arm.byCase.get(caseId)?.map(
              (trial) =>
                html`<div>
                  ${outcome(trial, arm === base ? undefined : base.byCase.get(caseId))}${efficiency(
                    trial,
                  )}${integrity(trial)}
                  <small>${trial.host ?? 'Host unknown'} · ${trial.runId}</small>
                  <button
                    class="eval-button"
                    @click=${() => openEvidence(trial, base.byCase.get(caseId))}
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
