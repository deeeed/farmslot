// Newest or oldest first, one choice for every Evals list, kept in the link.
import { html } from 'lit';

import { EVAL_SORT, EVAL_SORTS } from '@farmslot/protocol';

import { browserViewState } from '../../utils/view-state.js';

const LABELS = { newest: 'Newest first', oldest: 'Oldest first' };

export function renderEvalSort() {
  const current = browserViewState.get(EVAL_SORT);
  return html`<label class="eval-sort"
    >Sort<select
      data-testid="eval-sort"
      @change=${(event: Event) => {
        const chosen = EVAL_SORTS.find(
          (sort) => event.target instanceof HTMLSelectElement && event.target.value === sort,
        );
        if (chosen) browserViewState.set(EVAL_SORT, chosen, 'replace');
      }}
    >
      ${EVAL_SORTS.map(
        (sort) =>
          html`<option value=${sort} .selected=${sort === current}>${LABELS[sort]}</option>`,
      )}
    </select></label
  >`;
}
