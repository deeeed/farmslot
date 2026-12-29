// What stays in reach above the live trials: how they are grouped, the way to one group, and folding
// all of them. Also the strip on a card that says what changed since the case last ran.
import { css, html, nothing, unsafeCSS } from 'lit';
import { guard } from 'lit/directives/guard.js';

import {
  EVAL_LIVE_GROUPING_LABELS,
  EVAL_LIVE_GROUPINGS,
  EVAL_LIVE_VIEW,
  evalGroupIsOpen,
  type EvalLiveGroup,
  type EvalLiveGrouping,
  type EvalRelaunch,
  type EvalSetupField,
  setAllEvalGroups,
  setEvalGrouping,
  type ViewStateContext,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';

export function renderEvalLiveControls(input: {
  view: ViewStateContext;
  groups: readonly EvalLiveGroup[];
  /** Id of the group at the top of the list. */
  current: string | undefined;
  jump: (id: string) => void;
}) {
  const { view, groups, current, jump } = input;
  const by = view.get(EVAL_LIVE_VIEW.group);
  const noun: Record<EvalLiveGrouping, string> = { case: 'case', batch: 'batch' };
  const top = current ?? groups[0]?.id ?? '';
  // A folded group is not picked yet, so that choosing it is a change that opens it.
  const picked = top && evalGroupIsOpen(view, top) ? top : '';
  const anyOpen = groups.some(({ id }) => evalGroupIsOpen(view, id));
  return html`<div
    class="live-controls"
    data-testid="eval-live-controls"
    data-total=${groups.reduce((total, { runs }) => total + runs.length, 0)}
  >
    ${renderChoiceButtons({
      options: EVAL_LIVE_GROUPINGS,
      value: by,
      labels: EVAL_LIVE_GROUPING_LABELS,
      ariaLabel: 'Group trials',
      testId: 'eval-live-group-by',
      keys: true,
      onSelect: (next) => view.update((values) => setEvalGrouping(values, next), 'replace'),
    })}
    ${groups.length > 1
      ? html`<select
          data-testid="eval-live-jump"
          aria-label=${`Jump to a ${noun[by]}`}
          title=${`Jump to a ${noun[by]}`}
          @change=${(event: Event) => {
            if (event.target instanceof HTMLSelectElement) jump(event.target.value);
          }}
        >
          ${guard([groups, picked, by], () => [
            html`<option value="" disabled .selected=${!picked}>Jump to a ${noun[by]}…</option>`,
            ...groups.map(
              ({ id, label, runs }) =>
                html`<option value=${id} .selected=${id === picked}>
                  ${label} (${runs.length})
                </option>`,
            ),
          ])}
        </select>`
      : nothing}
    ${groups.length
      ? html`<button
          class="eval-button"
          data-testid="eval-live-fold-all"
          @click=${() =>
            view.update(
              (values) => setAllEvalGroups(values, anyOpen ? 'closed' : 'open'),
              'replace',
            )}
        >
          ${anyOpen ? 'Collapse all' : 'Expand all'}
        </button>`
      : nothing}
  </div>`;
}

const FIELD_LABELS: Record<EvalSetupField, string> = {
  runner: 'Runner',
  model: 'Model',
  effort: 'Effort',
  recipes: 'Recipes',
  skills: 'Skills',
  harness: 'Harness',
};

export function renderEvalRelaunch(relaunch: EvalRelaunch | undefined) {
  if (!relaunch) return nothing;
  const { priorRunId, changes } = relaunch;
  const prior = priorRunId.slice(0, 8);
  return html`<div
    class="relaunch"
    data-testid="eval-relaunch"
    data-prior=${priorRunId}
    title=${`Compared with run ${prior}, the one before it on this case`}
  >
    ${changes.length
      ? changes.map(
          ({ field, from, to }) =>
            html`<span class="change" data-field=${field}
              ><b>${FIELD_LABELS[field]}</b> <s>${from}</s> → ${to}</span
            >`,
        )
      : html`<span>Same setup as run ${prior}</span>`}
  </div>`;
}

export const evalLiveControlStyles = css`
  .live-controls {
    display: flex;
    flex: 1 1 320px;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }
  .live-controls > * {
    flex: none;
  }
  .live-controls .choice-grid {
    display: flex;
    flex-wrap: nowrap;
  }
  .live-controls select {
    flex: 1 1 0;
    min-width: 0;
    max-width: 460px;
    min-height: 32px;
    padding: 5px 8px;
    text-overflow: ellipsis;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.textMuted)};
    border-radius: 4px;
  }
  @media (max-width: 860px) {
    .live-controls {
      flex-wrap: wrap;
    }
    /* A case name needs the whole line on a phone. */
    .live-controls select {
      order: 1;
      flex-basis: 100%;
      max-width: none;
    }
  }
  .live-group {
    padding-top: 14px;
  }
  .live-group h3 {
    margin: 0;
  }
  .live-group p {
    margin: 4px 0 6px;
  }
  .live-group .fold {
    display: flex;
    gap: 6px;
    width: 100%;
    padding: 4px 0;
    border: 0;
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .live-group .fold:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .windowed-row .cards {
    margin: 0;
    padding-bottom: 10px;
    grid-template-columns: repeat(var(--eval-columns, 1), minmax(0, 1fr));
  }
  .relaunch {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin: 6px 0;
    padding-left: 8px;
    border-left: 2px solid ${unsafeCSS(colors.accent)};
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .relaunch .change {
    min-width: 0;
    max-width: 100%;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .relaunch b {
    font-weight: 600;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .relaunch s {
    color: ${unsafeCSS(colors.textSecondary)};
  }
`;
