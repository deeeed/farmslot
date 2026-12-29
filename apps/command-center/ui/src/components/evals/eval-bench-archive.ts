// The imported benchmark archive under the live scorecards: its rollup, its trials and its failures.
import { css, html, nothing, unsafeCSS } from 'lit';

import {
  EVAL_BENCH_GROUP_BY,
  EVAL_SORT,
  evalBenchArchiveNotice,
  evalBenchArmText,
  evalBenchCostSaving,
  type EvalBenchGroupMode,
  type EvalBenchResult,
  evalBenchReviewsText,
  type EvalBenchRollup,
  evalBenchRollups,
  type EvalBenchTrial,
  evalBenchVerdictText,
  type EvalFilterGroup,
  resolveEvalHarnessIdentity,
  type RunListRow,
  sortEvalBenchTrials,
  type ViewStateContext,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import { sameBenchCase } from './eval-bench-comparison-view.js';
import { renderEvalFilterGroups } from './eval-filter-bar.js';

export interface EvalBenchArchiveOptions {
  view: ViewStateContext;
  state: ResourceQueryState<EvalBenchResult>;
  /** The trials the filters leave. */
  trials: EvalBenchTrial[];
  /** The filters that only narrow the archive. */
  filters: readonly EvalFilterGroup[];
  /** Listed runs, which date the trials. */
  runs: readonly RunListRow[];
  compared: readonly string[];
  compare: (...runIds: string[]) => void;
}

function display(value: number | null | undefined): string {
  return value == null
    ? 'Not captured'
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}
function cost(value: number | null | undefined): string {
  return value == null ? 'Unmetered' : `$${value.toFixed(4)}`;
}

/** A press on the row opens the trial, except on what the row itself offers. */
function pressRow(event: MouseEvent, trial: EvalBenchTrial, { compare }: EvalBenchArchiveOptions) {
  if (event.target instanceof Element && event.target.closest('a, button')) return;
  compare(trial.runId);
}

/** The shared badge; a row over several runners has only its model to show. */
function engine(runner: string | undefined, model: string, effort: string) {
  return runner
    ? renderRunnerModelBadge({ runner, model, effort, hideDefaultEffort: true })
    : html`<strong>${model}</strong>`;
}

function trialButtons(
  trial: EvalBenchTrial,
  open: EvalBenchTrial | undefined,
  { compared, compare }: EvalBenchArchiveOptions,
) {
  const expanded = compared.includes(trial.runId);
  const pairs = open && open.runId !== trial.runId && sameBenchCase(open, trial);
  return html`<button
      data-testid="eval-open-bench-trial"
      data-row-id=${trial.runId}
      aria-expanded=${expanded}
      @click=${() => compare(trial.runId)}
    >
      Compare
    </button>
    ${pairs && !expanded
      ? html`<button
          data-testid="eval-compare-with-open"
          @click=${() => compare(open.runId, trial.runId)}
        >
          Add to comparison
        </button>`
      : nothing}`;
}

function trialHarness(trial: EvalBenchTrial) {
  return resolveEvalHarnessIdentity({
    harnessProfile: trial.harnessProfile,
    runner: trial.runner,
    route: trial.route,
  });
}

function original(trial: EvalBenchTrial) {
  const o = trial.original;
  const saving = evalBenchCostSaving(trial);
  return o
    ? html`<strong>${o.model}</strong><br />
        ${cost(o.usage.costUsd)} · ${display(o.usage.turns)} turns<br />
        <small
          >In ${display(o.usage.inputTokens)} / out ${display(o.usage.outputTokens)}<br />
          Cache read ${display(o.usage.cacheReadTokens)} / write
          ${display(o.usage.cacheWriteTokens)}</small
        ><br />
        ${saving === null
          ? nothing
          : html`<strong
                >${Math.abs(saving * 100).toFixed(1)}%
                ${saving >= 0 ? 'cheaper' : 'more expensive'}</strong
              ><br />`}
        <small
          >${o.scope}<br />${o.startedAt} to ${o.completedAt}<br />
          <a href=${`#run/${encodeURIComponent(o.runId)}`}
            >Original run ${o.runId.slice(0, 8)}</a
          ></small
        >`
    : html`<span
        >${trial.reference.head ? 'Original usage not captured' : 'Original unavailable'}</span
      >`;
}

function reviews(row: EvalBenchRollup) {
  const text = evalBenchReviewsText(row);
  return text ? html`<br /><small data-testid="eval-bench-reviews">${text}</small>` : nothing;
}

function groupToggle(view: ViewStateContext) {
  const groupBy = view.get(EVAL_BENCH_GROUP_BY);
  const setGroupBy = (mode: EvalBenchGroupMode) => view.set(EVAL_BENCH_GROUP_BY, mode);
  return html`<div class="eval-group-toggle" role="group" aria-label="Grouping mode">
    <span class="group-label">Group by</span>
    <button
      type="button"
      class="chip ${groupBy === 'harness-model' ? 'active' : ''}"
      data-testid="eval-bench-group-harness-model"
      aria-pressed=${String(groupBy === 'harness-model')}
      @click=${() => setGroupBy('harness-model')}
    >
      Harness × Model
    </button>
    <button
      type="button"
      class="chip ${groupBy === 'model' ? 'active' : ''}"
      data-testid="eval-bench-group-model"
      aria-pressed=${String(groupBy === 'model')}
      @click=${() => setGroupBy('model')}
    >
      Model only
    </button>
  </div>`;
}

function rollup({ trials, view }: EvalBenchArchiveOptions) {
  const rows = evalBenchRollups(trials, { groupBy: view.get(EVAL_BENCH_GROUP_BY) });
  return html`<section class="eval-panel">
    <h3>Across cases</h3>
    <p>
      Solved = MATCHES-REF or ACCEPTABLE-ALT versus pre-review original. Mergeable is the judge's
      separate yes/no assessment.
    </p>
    <div class="table-scroll">
      <table data-testid="eval-bench-rollup">
        <thead>
          <tr>
            <th>Harness × Model</th>
            <th>Problem / arm</th>
            <th>Cases / trials</th>
            <th>Solved</th>
            <th>Mergeable</th>
            <th>Recorded cost</th>
            <th>Turns</th>
            <th>Unscored</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(
            (r) =>
              html`<tr>
                <td data-testid="eval-bench-harness-model">
                  <span class="harness-model-cell">
                    <span
                      class="harness-badge ${r.harnessInferred ? 'inferred' : ''}"
                      title=${r.harnessInferred
                        ? 'Inferred from historical record (no harnessProfile receipt)'
                        : (r.harnessProfile?.label ?? r.harnessLabel ?? r.harnessId ?? '')}
                      >${r.harnessId ?? 'legacy'}${r.harnessProfile?.extensionVersion
                        ? ` v${r.harnessProfile.extensionVersion}`
                        : r.harnessLabel?.includes('mixed versions')
                          ? ' · mixed versions'
                          : ''}</span
                    >
                    <span class="harness-sep">×</span>
                    ${engine(r.runner, r.model, r.effort)}
                  </span>
                </td>
                <td>${r.problemType}<br /><small>${evalBenchArmText(r)}</small></td>
                <td>${r.cases} / ${r.trials}</td>
                <td>${r.solved} / ${r.scored}${reviews(r)}</td>
                <td>${r.mergeable} / ${r.mergeabilityKnown}</td>
                <td>
                  ${r.pricedTrials ? cost(r.costUsd) : 'Unmetered'}<br /><small
                    >${r.pricedTrials}/${r.trials} priced</small
                  >
                </td>
                <td>
                  ${r.measuredTurnTrials ? display(r.turns) : 'Not captured'}<br /><small
                    >${r.measuredTurnTrials}/${r.trials} measured</small
                  >
                </td>
                <td>${r.unscored}</td>
              </tr>`,
          )}
        </tbody>
      </table>
    </div>
    <p>
      Counts are trials; repeats stay visible. Cost and turns include unscored attempts. Unknown
      prices are excluded, never $0.
    </p>
  </section>`;
}

function trialTable(options: EvalBenchArchiveOptions) {
  const { view, compared } = options;
  const { trials, undated } = sortEvalBenchTrials(
    options.trials,
    options.runs,
    view.get(EVAL_SORT),
  );
  const open = options.state.data?.trials.find((t) => t.runId === compared[0]);
  return html`<section class="eval-panel">
    <h3>Trials and pinned originals</h3>
    ${undated
      ? html`<p data-testid="eval-bench-undated">
          ${undated} of ${trials.length} have no date, because this gateway does not list their run.
          They come last, in archive order.
        </p>`
      : nothing}
    <div class="table-scroll">
      <table class="archive-trials" data-testid="eval-bench-trials">
        <thead>
          <tr>
            <th>Case / Harness × Model</th>
            <th>Vs pre-review original</th>
            <th>Vs merged</th>
            <th>Mergeability</th>
            <th>Trial usage</th>
            <th>Pinned original / measured saving</th>
          </tr>
        </thead>
        <tbody>
          ${trials.map((t) => {
            const harness = trialHarness(t);
            return html`<tr
              class="trial-row ${compared.includes(t.runId) ? 'selected' : ''}"
              @click=${(event: MouseEvent) => pressRow(event, t, options)}
            >
              <td>
                <strong>${t.item}</strong><br />
                <span class="harness-model-cell" data-testid="eval-bench-trial-harness">
                  <span
                    class="harness-badge ${harness.inferred ? 'inferred' : ''}"
                    title=${harness.inferred
                      ? 'Inferred from historical record (no harnessProfile receipt)'
                      : harness.label}
                    >${harness.id}${t.harnessProfile?.extensionVersion
                      ? ` v${t.harnessProfile.extensionVersion}`
                      : ''}</span
                  >
                  <span class="harness-sep">×</span>
                  ${engine(t.runner ?? t.harnessProfile?.runner, t.model, t.effort)}
                </span>
                <br />${trialButtons(t, open, options)}<br /><small
                  >${t.area} · ${t.sizeClass} · ${evalBenchArmText(t)}</small
                ><br /><a href=${`#run/${encodeURIComponent(t.runId)}`}>${t.runId.slice(0, 8)}</a
                ><br /><small
                  >${t.reference.base || 'Base unavailable'} →
                  ${t.reference.head || 'Original unavailable'}</small
                >
              </td>
              <td>${evalBenchVerdictText(t)}</td>
              <td>${t.verdictVsMerged ?? 'Unjudged'}</td>
              <td>${t.unscored ? 'Unscored' : (t.mergeable ?? 'Not assessed')}</td>
              <td>
                ${cost(t.usage.costUsd)} · ${display(t.usage.turns)} turns<br />${display(
                  t.usage.wallMinutes,
                )}
                min<br />
                <small
                  >In ${display(t.usage.inputTokens)} / out ${display(t.usage.outputTokens)}<br />Cache
                  read ${display(t.usage.cacheReadTokens)} / write
                  ${display(t.usage.cacheWriteTokens)}</small
                >
              </td>
              <td>${original(t)}</td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>
    ${!trials.length ? html`<p>No trials match these filters.</p>` : nothing}
  </section>`;
}

function failures(data: EvalBenchResult) {
  return html`<section class="eval-panel">
    <details>
      <summary>
        Infrastructure failures (${data.infraFailures.length}), excluded from scores
      </summary>
      ${data.infraFailures.map(
        (f) =>
          html`<p>
            ${f.item} · ${f.runId.slice(0, 8)} · ${f.failedStep}<br /><small>${f.error}</small>
          </p>`,
      )}
    </details>
  </section>`;
}

/** The imported records, and one line when they are missing or can no longer be read. */
export function renderEvalBenchArchive(options: EvalBenchArchiveOptions) {
  const { state, view, filters } = options;
  const { data } = state;
  const text = evalBenchArchiveNotice(state) ?? (data ? null : 'Reading benchmark records…');
  const notice = text
    ? html`<section class="eval-panel archive-notice" data-testid="eval-bench-notice">
        <h3>Benchmark archive</h3>
        <p role="status">${text}</p>
      </section>`
    : nothing;
  if (!data?.configured) return notice;
  return html`${notice}
    <section class="eval-panel" data-testid="eval-bench-archive">
      <h3>${text ? 'Benchmark records read earlier' : 'Benchmark archive'}</h3>
      <p>
        Original before review is the main score; merged output is compared separately.
        ${data.dataset ?? ''}
      </p>
      <div class="archive-controls">
        ${groupToggle(view)}${renderEvalFilterGroups(view, filters)}
      </div>
    </section>
    ${rollup(options)}${trialTable(options)}${failures(data)}`;
}

/** Tables, buttons and links of Scorecards, live and archived. */
export const evalBenchTableStyles = css`
  .archive-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 8px 24px;
  }
  .archive-notice {
    border-style: dashed;
  }
  button {
    background: ${unsafeCSS(colors.bgControl)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 4px;
    padding: 8px;
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  button:hover,
  button[aria-expanded='true'],
  .trial-row:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .trial-row {
    cursor: pointer;
  }
  :is(.trial-row, .scorecard-row).selected {
    ${unsafeCSS(selectedItemDeclarations)}
  }
  a {
    color: ${unsafeCSS(colors.textAccent)};
  }
  small,
  p {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .table-scroll {
    overflow-x: auto;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    font-size: 12px;
  }
  th,
  td {
    padding: 12px;
    text-align: left;
    vertical-align: top;
    border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}55;
    box-sizing: border-box;
    min-width: 100px;
    overflow-wrap: anywhere;
  }
  th {
    color: ${unsafeCSS(colors.textAccent)};
  }
  td:first-child {
    min-width: 230px;
  }
  /* The pinned original is the only last column with that much to say. */
  .archive-trials td:last-child {
    min-width: 270px;
  }
  h3 {
    margin-top: 0;
  }
  p {
    font-size: 12px;
    line-height: 1.6;
  }
`;
