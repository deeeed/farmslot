// The live trials of one case side by side, each against the baseline its cards name.
import { html, nothing } from 'lit';

import {
  evalFixRoundsLabel,
  evalRunArmMode,
  evalRunDisplay,
  evalRunFixRounds,
  evalRunIdentityView,
  isTerminalRunStatus,
  type RunListRow,
} from '@farmslot/protocol';

import { renderEvalRecipeArm, renderEvalRunEngine } from './eval-arm-badges.js';
import {
  type EvalLiveBaseline,
  evalLiveUsage,
  evalTrialCount,
  evalUsageLines,
} from './eval-live-trials.js';
import { renderEvalSort } from './eval-sort.js';

export interface EvalLiveTrialCards {
  /** Undefined while the runs or the dataset are still read. */
  trials: readonly RunListRow[] | undefined;
  baseline: EvalLiveBaseline | null;
  pin: (runId: string) => void;
  /** Opens the trial in place of its case, on its diff if asked. */
  open: (runId: string, diff: boolean) => void;
  /** The control that picks a trial for the compare workbench. */
  pick: (run: RunListRow) => unknown;
  /** What the picked trials open; empty while none is picked. */
  picks: unknown;
  /** The count that opens the same trials in the live matrix. */
  count: unknown;
}

export const evalLiveTrialLabel = (run: RunListRow): string => {
  const view = evalRunIdentityView(run);
  return view?.trialLabel || view?.arm || run.variant || run.id.slice(0, 8);
};

function renderCard(run: RunListRow, { baseline, pin, pick, open }: EvalLiveTrialCards) {
  const armMode = evalRunArmMode(run);
  const rounds = evalRunFixRounds(run);
  const isBase = baseline?.runId === run.id;
  // The diff of a running trial is its slot's, which would leave this page.
  const finished = isTerminalRunStatus(run.status);
  return html`<article
    class="eval-panel eval-open-card ${isBase ? 'base' : ''}"
    data-testid="eval-case-live-trial"
    data-row-id=${run.id}
  >
    <button
      class="case"
      data-testid="eval-live-open"
      data-opens-run=${run.id}
      @click=${() => open(run.id, false)}
    >
      ${evalLiveTrialLabel(run)}
    </button>
    ${renderEvalRunEngine(run)}
    ${armMode
      ? html`<div class="arm-badges">
          ${renderEvalRecipeArm(armMode, evalRunDisplay(run)?.armLibraries ?? [])}
        </div>`
      : nothing}
    <strong class="status-pill ${run.status}">${run.status}</strong>
    ${rounds ? html`<div>${evalFixRoundsLabel(rounds)}</div>` : nothing}
    ${evalUsageLines(evalLiveUsage(run), isBase || !finished ? undefined : baseline?.usage).map(
      ({ text, delta, better }) =>
        // Less is only better in a trial that finished, so no other one is coloured.
        html`<div>
          ${text}${delta
            ? html` <span
                data-testid="eval-live-delta"
                class=${run.status !== 'done' || better == null ? '' : better ? 'added' : 'removed'}
                >${delta}</span
              >`
            : nothing}
        </div>`,
    )}
    <small>Run ${run.id.slice(0, 8)}</small>
    <div class="bar">
      ${pick(run)}
      <button class="eval-button pin-baseline" aria-pressed=${isBase} @click=${() => pin(run.id)}>
        ${isBase ? 'Baseline' : 'Pin as baseline'}
      </button>
      <button
        class="eval-button"
        data-testid="eval-live-run-link"
        @click=${() => open(run.id, false)}
      >
        Run detail
      </button>
      <button
        class="eval-button"
        data-testid="eval-live-diff-link"
        title=${finished
          ? 'Open on its diff'
          : 'Open on its captured diff, or on the live diff of its slot before one is kept'}
        @click=${() => open(run.id, true)}
      >
        Diff & evidence
      </button>
    </div>
  </article>`;
}

export function renderEvalLiveTrialCards(options: EvalLiveTrialCards) {
  const { trials, baseline, count, picks } = options;
  return html`<section data-testid="eval-case-live-trials">
    <div class="eval-panel-head">
      <h3>Live gateway trials</h3>
      <div class="bar">${trials?.length ? renderEvalSort() : nothing}${count}</div>
    </div>
    ${trials?.length
      ? html`<p>
            ${evalTrialCount(trials.length)}.
            ${baseline
              ? `Compared with ${baseline.label}. Trials still running are not compared.`
              : 'Pin a finished trial to compare the others with it.'}
          </p>
          <div class="cards">${trials.map((run) => renderCard(run, options))}</div>
          ${picks}`
      : nothing}
  </section>`;
}
