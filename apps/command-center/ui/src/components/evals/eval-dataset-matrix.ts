// Cases of the open dataset against the arms of its archived trials, with each case's live trials.
import { html } from 'lit';

import {
  EVAL_DATASET_VIEW as fields,
  type EvalBenchTrial,
  evalCaseBaseSha,
  evalCaseSplit,
  type EvalDatasetCase,
  type ViewStateContext,
} from '@farmslot/protocol';

import { renderProfileBadge, renderSplitBadge } from './eval-case-fields.js';
import { type EvalCoverageController, renderCoverageBadge } from './eval-coverage.js';
import { efficiency, integrity, outcome } from './eval-dataset-cells.js';
import { caseSource, type EvalArm } from './eval-dataset-model.js';

/** Commit a case starts from, for the native build check. */
export const evalCoverageTarget = (entry: EvalDatasetCase) => ({
  project: entry.project,
  baseSha: evalCaseBaseSha(entry.source),
});

export function renderArmPin(view: ViewStateContext, arm: EvalArm, base: EvalArm) {
  return html`<button
      class="pin"
      aria-pressed=${arm === base}
      @click=${() => view.set(fields.baseline, arm.id)}
    >
      ${arm.label}<span>${arm === base ? 'Baseline' : 'Pin as baseline'}</span></button
    ><small>${arm.detail}</small>`;
}

export interface EvalMatrixOptions {
  view: ViewStateContext;
  rows: readonly EvalDatasetCase[];
  arms: readonly EvalArm[];
  base: EvalArm;
  coverage: EvalCoverageController;
  liveTrials: (entry: EvalDatasetCase) => unknown;
  tags: (entry: EvalDatasetCase) => unknown;
  openEvidence: (trial: EvalBenchTrial, base?: EvalBenchTrial[]) => void;
}

function renderTrial(
  { view, base, openEvidence }: EvalMatrixOptions,
  entry: EvalDatasetCase,
  arm: EvalArm,
  trial: EvalBenchTrial,
) {
  const lens = view.get(fields.lens);
  const pinned = base.byCase.get(entry.caseId);
  const metrics = () => {
    if (lens === 'efficiency') return efficiency(trial);
    if (lens === 'friction') return integrity(trial);
    if (lens === 'outcome') return outcome(trial, arm !== base ? pinned : undefined);
    return html`<button class="eval-button" @click=${() => openEvidence(trial, pinned)}>
        Diff & evidence</button
      ><small>${trial.visualCount ?? 'Unknown'} visuals</small>`;
  };
  return html`<div>${metrics()}<small>${trial.host ?? 'Host unknown'}</small></div>`;
}

function renderCase(options: EvalMatrixOptions, entry: EvalDatasetCase) {
  const { view, arms, base, coverage, liveTrials, tags } = options;
  return html`<tr data-testid="eval-case-row">
    <th scope="row">
      <button class="case" @click=${() => view.set(fields.caseId, entry.caseId)}>
        ${entry.label || entry.caseId}
      </button>
      <small>${caseSource(entry)}</small>
      <div class="bar" data-testid="eval-case-badges">
        ${renderProfileBadge(entry.taskProfile)}${renderSplitBadge(
          evalCaseSplit(entry),
        )}${renderCoverageBadge(coverage.view(evalCoverageTarget(entry)))}
      </div>
      ${tags(entry)} ${entry.candidateStrategies.map((strategy) => strategy.label).join(' · ')}
    </th>
    <td>${liveTrials(entry)}</td>
    ${arms.map(
      (arm) =>
        html`<td class=${arm === base ? 'base' : ''}>
          ${arm.byCase.get(entry.caseId)?.map((trial) => renderTrial(options, entry, arm, trial)) ??
          'No matching run'}
        </td>`,
    )}
  </tr>`;
}

export function renderEvalDatasetMatrix(options: EvalMatrixOptions) {
  const { view, rows, arms, base } = options;
  if (!rows.length) return html`<p>No scored misses under these filters.</p>`;
  // Without archived arms two columns are left, which fit any width and need no scroller.
  return html`<div
    class="matrix ${arms.length ? '' : 'flat'}"
    tabindex="0"
    role="region"
    aria-label="Case by arm matrix"
  >
    <table>
      <thead>
        <tr>
          <th>Case<small>Open for intake and candidates</small></th>
          <th>Live trials<small>Run on this gateway</small></th>
          ${arms.map(
            (arm) =>
              html`<th class=${arm === base ? 'base' : ''}>
                ${renderArmPin(view, arm, base)}${arm.scored
                  ? `${arm.solved}/${arm.scored} solved in the archive`
                  : 'No scored archive trials'}
              </th>`,
          )}
        </tr>
      </thead>
      <tbody>
        ${rows.map((entry) => renderCase(options, entry))}
      </tbody>
    </table>
  </div>`;
}
