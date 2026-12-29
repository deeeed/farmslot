// How the archived trials of a dataset are grouped, measured and narrowed.
import { html, nothing } from 'lit';

import { EVAL_DATASET_VIEW as fields, type ViewStateContext } from '@farmslot/protocol';

import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';

export interface EvalDatasetControls {
  view: ViewStateContext;
  hosts: readonly string[];
  host: string;
  strict: boolean;
  /** One case is open, which has no matrix to narrow. */
  detail: boolean;
}

export function renderEvalDatasetControls({
  view,
  hosts,
  host,
  strict,
  detail,
}: EvalDatasetControls) {
  const misses = view.get(fields.rows) === 'misses';
  const axes = ['wave', 'model', 'harness', 'host'] as const;
  return html`<div class="bar">
    <div>
      <small>Compare by</small>${renderChoiceButtons({
        options: axes,
        value: view.get(fields.axis),
        keys: true,
        ariaLabel: 'Compare by',
        labels: { wave: 'Wave', model: 'Model', harness: 'Harness', host: 'Host' },
        onSelect: (axis) =>
          view.update((v) => {
            v.set(fields.axis, axis);
            v.set(fields.baseline, '');
          }),
      })}
    </div>
    ${detail
      ? nothing
      : html`<button
          class="eval-button"
          aria-pressed=${misses}
          @click=${() => view.set(fields.rows, misses ? 'all' : 'misses')}
        >
          Flips & misses only
        </button>`}
    ${detail
      ? nothing
      : renderChoiceButtons({
          options: ['outcome', 'efficiency', 'friction', 'media'] as const,
          value: view.get(fields.lens),
          keys: true,
          ariaLabel: 'Trial metrics',
          labels: {
            outcome: 'Outcome',
            efficiency: 'Efficiency',
            friction: 'Integrity & friction',
            media: 'Diff & media',
          },
          onSelect: (lens) => view.set(fields.lens, lens),
        })}
    <button
      class="eval-button"
      aria-pressed=${strict}
      @click=${() => view.set(fields.strict, strict ? 'all' : 'unnudged')}
    >
      Strict unnudged only
    </button>
    <label
      >Host<select
        @change=${(e: Event) => view.set(fields.host, (e.target as HTMLSelectElement).value)}
      >
        <option value="" .selected=${!host}>All hosts</option>
        ${[...new Set([...hosts, ...(host ? [host] : [])])].map(
          (h) => html`<option .selected=${host === h}>${h}</option>`,
        )}
      </select></label
    >
  </div>`;
}
