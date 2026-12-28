import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  clearEvalComparison,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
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
  evalLiveRollups,
  evalScorecardFilterGroups,
  filterEvalBenchTrials,
  filterEvalScorecardRuns,
  isEvalTrialRun,
  Methods,
  resolveEvalHarnessIdentity,
  sortEvalBenchTrials,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getState, subscribe } from '../../state.js';
import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { ViewStateController } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { sameBenchCase } from './eval-bench-comparison-view.js';
import { evalCockpitStyles } from './eval-cockpit-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import { renderEvalLiveScorecards } from './eval-live-scorecards.js';
import { EvalSplitController, evalSplitStyles } from './eval-split-panel.js';
import { EvalStickyController, evalStickyStyles } from './eval-sticky.js';

function display(value: number | null | undefined): string {
  return value == null
    ? 'Not captured'
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}
function cost(value: number | null | undefined): string {
  return value == null ? 'Unmetered' : `$${value.toFixed(4)}`;
}

@customElement('eval-bench-view')
export class EvalBenchView extends LitElement {
  private readonly data = new ResourceQueryController<EvalBenchResult>(this);
  private readonly view = new ViewStateController(this);
  private readonly sticky = new EvalStickyController(this);
  private readonly split = new EvalSplitController(this, {
    // Without the archive there is nothing to compare, and the list says why.
    selected: () => (this.data.state.data ? (this.compared()[0] ?? '') : ''),
    close: () => this.view.state.update((values) => clearEvalComparison(values), 'replace'),
    wide: () => this.compared().length > 0,
  });

  @state() private runs = getState().runsObservation;
  private unsubscribe?: () => void;

  connectedCallback(): void {
    super.connectedCallback();
    this.runs = getState().runsObservation;
    this.unsubscribe = subscribe(({ runsObservation }) => (this.runs = runsObservation));
    this.data.setQuery(resourceQuery<EvalBenchResult>(Methods.EVAL_BENCH_GET, {}));
  }
  disconnectedCallback(): void {
    this.unsubscribe?.();
    super.disconnectedCallback();
  }
  private compared(): readonly string[] {
    return this.view.state.get(EVAL_BENCH_COMPARE);
  }
  private compare(...runIds: string[]): void {
    if (runIds.join() === this.compared().join()) return this.split.close();
    this.view.state.update((values) => {
      values.set(EVAL_BENCH_COMPARE, runIds);
      values.set(EVAL_BENCH_FILE, '');
    });
  }
  /** A press on the row opens the trial, except on what the row itself offers. */
  private readonly pressRow = (event: MouseEvent, trial: EvalBenchTrial): void => {
    if (event.target instanceof Element && event.target.closest('a, button')) return;
    this.compare(trial.runId);
  };
  private trialButtons(trial: EvalBenchTrial, open: EvalBenchTrial | undefined) {
    const expanded = this.compared().includes(trial.runId);
    const pairs = open && open.runId !== trial.runId && sameBenchCase(open, trial);
    return html`<button
        data-testid="eval-open-bench-trial"
        data-row-id=${trial.runId}
        aria-expanded=${expanded}
        @click=${() => this.compare(trial.runId)}
      >
        Compare
      </button>
      ${pairs && !expanded
        ? html`<button
            data-testid="eval-compare-with-open"
            @click=${() => this.compare(open.runId, trial.runId)}
          >
            Add to comparison
          </button>`
        : nothing}`;
  }
  private groupBy(): EvalBenchGroupMode {
    return this.view.state.get(EVAL_BENCH_GROUP_BY);
  }
  private setGroupBy(mode: EvalBenchGroupMode): void {
    this.view.state.set(EVAL_BENCH_GROUP_BY, mode);
  }
  private trialHarness(trial: EvalBenchTrial) {
    return resolveEvalHarnessIdentity({
      harnessProfile: trial.harnessProfile,
      runner: trial.runner,
      route: trial.route,
    });
  }
  private original(trial: EvalBenchTrial) {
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
  private reviews(row: EvalBenchRollup) {
    const text = evalBenchReviewsText(row);
    return text ? html`<br /><small data-testid="eval-bench-reviews">${text}</small>` : nothing;
  }
  private refresh() {
    return html`<button class="eval-button" @click=${() => void this.data.retry()}>
      Refresh
    </button>`;
  }
  render() {
    return this.split.render({
      testId: 'eval-bench-layout',
      label: 'Trial comparison',
      list: this.list(),
      detail: () =>
        html`<eval-bench-comparison-view
          .bench=${this.data.state.data ?? null}
        ></eval-bench-comparison-view>`,
      runIds: this.compared(),
      // Its own pickers change the trials, and keep their focus while they do.
      detailKey: 'comparison',
    });
  }
  private list() {
    const { data } = this.data.state;
    const { state: view } = this.view;
    const live = (this.runs.data?.runs ?? []).filter(isEvalTrialRun);
    const archived = data?.trials ?? [];
    const liveRows = filterEvalScorecardRuns(live, view);
    const trials = filterEvalBenchTrials(archived, view);
    const total = live.length + archived.length;
    return html`<div class="eval-cockpit eval-scroll">
      <div class="eval-panel-head">
        <p>Live trials of this gateway first, then the imported benchmark archive.</p>
        ${this.refresh()}
      </div>
      ${total
        ? renderEvalFilterBar({
            view,
            groups: evalScorecardFilterGroups(live, archived, view),
            placeholder: 'Case, PR, model, runner, harness or verdict',
            shown: liveRows.length + trials.length,
            total,
            noun: 'trials',
            dated: archived.length > 0,
          })
        : nothing}
      ${renderEvalLiveScorecards(evalLiveRollups(liveRows))} ${this.archive(trials)}
    </div>`;
  }
  /** The imported records, and one line when they are missing or can no longer be read. */
  private archive(trials: EvalBenchTrial[]) {
    const { data } = this.data.state;
    const text =
      evalBenchArchiveNotice(this.data.state) ?? (data ? null : 'Reading benchmark records…');
    const notice = text
      ? html`<section class="eval-panel archive-notice" data-testid="eval-bench-notice">
          <h3>Benchmark archive</h3>
          <p role="status">${text}</p>
        </section>`
      : nothing;
    if (!data?.configured) return notice;
    return html`${notice}
      <section class="eval-panel">
        <h3>${text ? 'Benchmark records read earlier' : 'Benchmark archive'}</h3>
        <p>
          Original before review is the main score; merged output is compared separately.
          ${data.dataset ?? ''}
        </p>
        ${this.groupToggle()}
      </section>
      ${this.rollup(trials)}${this.trialTable(trials)}${this.failures(data)}`;
  }
  private groupToggle() {
    const groupBy = this.groupBy();
    return html`<div class="eval-group-toggle" role="group" aria-label="Grouping mode">
      <span class="group-label">Group by</span>
      <button
        type="button"
        class="chip ${groupBy === 'harness-model' ? 'active' : ''}"
        data-testid="eval-bench-group-harness-model"
        aria-pressed=${String(groupBy === 'harness-model')}
        @click=${() => this.setGroupBy('harness-model')}
      >
        Harness × Model
      </button>
      <button
        type="button"
        class="chip ${groupBy === 'model' ? 'active' : ''}"
        data-testid="eval-bench-group-model"
        aria-pressed=${String(groupBy === 'model')}
        @click=${() => this.setGroupBy('model')}
      >
        Model only
      </button>
    </div>`;
  }
  private rollup(trials: EvalBenchTrial[]) {
    const rows = evalBenchRollups(trials, { groupBy: this.groupBy() });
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
                      <strong>${r.model}</strong>
                    </span>
                  </td>
                  <td>${r.problemType}<br /><small>${evalBenchArmText(r)}</small></td>
                  <td>${r.cases} / ${r.trials}</td>
                  <td>${r.solved} / ${r.scored}${this.reviews(r)}</td>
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
  private trialTable(filtered: EvalBenchTrial[]) {
    const { trials, undated } = sortEvalBenchTrials(
      filtered,
      this.runs.data?.runs ?? [],
      this.view.state.get(EVAL_SORT),
    );
    const compared = this.compared();
    const open = this.data.state.data?.trials.find((t) => t.runId === compared[0]);
    return html`<section class="eval-panel">
      <h3>Trials and pinned originals</h3>
      ${undated
        ? html`<p data-testid="eval-bench-undated">
            ${undated} of ${trials.length} have no date, because this gateway does not list their
            run. They come last, in archive order.
          </p>`
        : nothing}
      <div class="table-scroll">
        <table data-testid="eval-bench-trials">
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
              const harness = this.trialHarness(t);
              return html`<tr
                class="trial-row ${compared.includes(t.runId) ? 'selected' : ''}"
                @click=${(event: MouseEvent) => this.pressRow(event, t)}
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
                    <strong>${t.model}</strong>
                  </span>
                  <br />${this.trialButtons(t, open)}<br /><small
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
                <td>${this.original(t)}</td>
              </tr>`;
            })}
          </tbody>
        </table>
      </div>
      ${!trials.length ? html`<p>No trials match these filters.</p>` : nothing}
    </section>`;
  }
  private failures(data: EvalBenchResult) {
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
  static styles = [
    evalCockpitStyles,
    evalFilterBarStyles,
    evalStickyStyles,
    evalSplitStyles,
    css`
      :host {
        display: block;
        height: 100%;
        min-height: 0;
      }
      .eval-cockpit {
        grid-template-columns: minmax(0, 1fr);
      }
      .eval-panel {
        min-width: 0;
      }
      small,
      p {
        overflow-wrap: anywhere;
      }
      .archive-notice {
        border-style: dashed;
      }
      button {
        background: #16162a;
        color: #e0e0e8;
        border: 1px solid #555570;
        border-radius: 4px;
        padding: 8px;
      }
      button {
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
      .trial-row.selected {
        ${unsafeCSS(selectedItemDeclarations)}
      }
      a {
        color: #a5a8ff;
      }
      small,
      p {
        color: #a0a0b4;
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
        border-bottom: 1px solid #303046;
        min-width: 110px;
      }
      th {
        color: #a5a8ff;
      }
      td:first-child {
        min-width: 230px;
      }
      td:last-child {
        min-width: 270px;
      }
      h3 {
        margin-top: 0;
      }
      p {
        font-size: 12px;
        line-height: 1.6;
      }
    `,
  ];
}
