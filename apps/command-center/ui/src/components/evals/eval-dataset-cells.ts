// What one trial shows in the case by arm matrix and in the case detail.
import { html, nothing } from 'lit';

import type { EvalBenchTrial } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { heldDataIsSaved } from '../shared/resource-query-controller.js';

import { relativeVerdict } from './eval-dataset-model.js';

export function efficiency(trial: EvalBenchTrial) {
  const { turns, wallMinutes, costUsd } = trial.usage;
  return html`<div>${turns ?? '—'} turns · ${wallMinutes?.toFixed(1) ?? '—'} min</div>
    <small>${costUsd == null ? 'Unmetered' : `Est. $${costUsd.toFixed(4)}`}</small>`;
}

export function integrity(trial: EvalBenchTrial) {
  const counts = trial.frictionCounts;
  return html`<div>
      ${trial.strictUnnudged == null
        ? 'Nudge status unknown'
        : trial.strictUnnudged
          ? 'Strict unnudged'
          : 'Not strict'}
    </div>
    <small
      >${counts
        ? Object.entries(counts)
            .map(([key, count]) => `${key}: ${count}`)
            .join(' · ') || 'None recorded'
        : 'Friction not captured'}</small
    >`;
}

export function outcome(trial: EvalBenchTrial, base?: EvalBenchTrial[]) {
  const delta = relativeVerdict(trial, base);
  return html`<strong>${trial.unscored ?? trial.verdict ?? 'Unscored'}</strong>
    ${trial.assertionsPassed != null && trial.assertionsTotal != null
      ? html`<div>${trial.assertionsPassed}/${trial.assertionsTotal} assertions</div>`
      : nothing}
    ${delta
      ? html`<span class=${delta === 'Regression' ? 'removed' : delta === 'Flip +' ? 'added' : ''}
          >${delta}</span
        >`
      : nothing}`;
}

export function notice(state: ResourceQueryState, label: string) {
  if (state.error) return html`<p role="alert">${label}: ${state.error.message}</p>`;
  if (!state.data || heldDataIsSaved(state))
    return html`<p role="status">
      ${state.data ? `Showing saved ${label}` : `Reading ${label}…`}
    </p>`;
  return nothing;
}
