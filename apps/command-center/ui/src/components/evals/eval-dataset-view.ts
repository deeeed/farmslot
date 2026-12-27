import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import {
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
  EVAL_BENCH_TAB,
  EVAL_BENCH_VIEW,
  EVAL_DATASET_VIEW as fields,
  type EvalBenchResult,
  type EvalBenchTrial,
  evalCaseBaseSha,
  evalCaseSplit,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import './eval-dataset-editor.js';
import './eval-intake-view.js';

import { getState } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';

import { renderProfileBadge, renderSplitBadge } from './eval-case-fields.js';
import {
  EvalCoverageController,
  renderCoverageBadge,
  renderCoverageCheck,
} from './eval-coverage.js';
import {
  caseSource,
  datasetMatrix,
  type EvalArm,
  hasMiss,
  relativeVerdict,
} from './eval-dataset-model.js';
import { datasetStyles } from './eval-dataset-styles.js';
import { evalCaseBadgeStyles } from './eval-top-bar.js';

function efficiency(trial: EvalBenchTrial) {
  const { turns, wallMinutes, costUsd } = trial.usage;
  return html`<div>${turns ?? '—'} turns · ${wallMinutes?.toFixed(1) ?? '—'} min</div>
    <small>${costUsd == null ? 'Unmetered' : `Est. $${costUsd.toFixed(4)}`}</small>`;
}
function integrity(trial: EvalBenchTrial) {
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
function outcome(trial: EvalBenchTrial, base?: EvalBenchTrial[]) {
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
function notice(state: ResourceQueryState, label: string) {
  if (state.error) return html`<p role="alert">${label}: ${state.error.message}</p>`;
  if (!state.data || heldDataIsSaved(state))
    return html`<p role="status">
      ${state.data ? `Showing saved ${label}` : `Reading ${label}…`}
    </p>`;
  return nothing;
}

@customElement('eval-dataset-view')
export class EvalDatasetView extends LitElement {
  /** The create or add-case form is open. */
  @state() private editing = false;
  private readonly benchQuery = new ResourceQueryController<EvalBenchResult>(this);
  private readonly coverage = new EvalCoverageController(this);
  private readonly list = new ResourceQueryController<EvalDatasetListResult>(this);
  private readonly detail = new ResourceQueryController<EvalDatasetGetResult>(this);
  private readonly view = new ViewStateController(this).state;

  protected override willUpdate() {
    const datasetId = this.view.get(fields.dataset);
    this.list.setQuery(datasetId ? undefined : resourceQuery(Methods.EVAL_DATASET_LIST, {}));
    this.detail.setQuery(
      datasetId ? resourceQuery(Methods.EVAL_DATASET_GET, { datasetId }) : undefined,
    );
    this.benchQuery.setQuery(datasetId ? resourceQuery(Methods.EVAL_BENCH_GET, {}) : undefined);
  }
  private choose(datasetId: string) {
    this.editing = false;
    this.view.update((v) => {
      v.set(fields.dataset, datasetId);
      v.set(fields.caseId, '');
      v.set(fields.baseline, '');
      v.set(fields.host, '');
      v.set(fields.rows, 'all');
      v.set(fields.strict, 'all');
    });
  }
  private readonly refresh = () => {
    void this.list.retry();
    void this.detail.retry();
    void this.benchQuery.retry();
  };
  private saved(datasetId: string) {
    this.choose(datasetId);
    this.refresh();
  }
  private editor(datasetId: string) {
    const { slots = [] } = getState().fleet ?? {};
    const projects = [
      ...slots.map((slot) => slot.project),
      ...(this.list.state.data?.datasets.map((dataset) => dataset.project) ?? []),
    ];
    return html`<eval-dataset-editor
      .datasetId=${datasetId}
      .projects=${[...new Set(projects.filter(Boolean))].sort()}
      @eval-dataset-saved=${(event: CustomEvent<string>) => this.saved(event.detail)}
      @eval-dataset-cancel=${() => (this.editing = false)}
    ></eval-dataset-editor>`;
  }
  private launch(datasetId: string) {
    this.dispatchEvent(new CustomEvent('eval-launch-dataset', { detail: datasetId }));
  }
  private launchButton(datasetId: string, caseCount: number) {
    return html`<button
      class="eval-button primary launch"
      data-testid="eval-launch-dataset"
      ?disabled=${!caseCount}
      @click=${() => this.launch(datasetId)}
    >
      Launch dataset
    </button>`;
  }
  private datasetCards() {
    const list = this.list.state;
    const datasets = list.data?.datasets;
    return html`${notice(list, 'datasets')}
      <div class="cards">
        ${datasets?.map(
          (d) =>
            html`<article class="eval-panel" data-testid="eval-dataset-card">
              <button class="case" @click=${() => this.choose(d.datasetId)}>${d.label}</button>
              <small>${d.project} · ${d.datasetId}</small>
              <p>${d.description}</p>
              <div class="eval-panel-head">
                <span>${d.caseCount} ${d.caseCount === 1 ? 'case' : 'cases'}</span>
                ${this.launchButton(d.datasetId, d.caseCount)}
              </div>
            </article>`,
        )}
      </div>
      ${datasets?.length === 0 ? html`<p>No datasets stored on this gateway.</p>` : nothing}`;
  }
  private datasets() {
    const selected = this.view.get(fields.dataset);
    return html`<div class="eval-panel-head">
        <div class="bar">
          ${selected
            ? html`<button class="eval-button" @click=${() => this.choose('')}>All datasets</button>
                <code>${selected}</code>`
            : html`<h2>Saved datasets</h2>`}
        </div>
        <div class="bar">
          <button class="eval-button" @click=${this.refresh}>Refresh</button>
          <button
            class="eval-button"
            data-testid=${selected ? 'eval-add-case' : 'eval-create-dataset'}
            aria-expanded=${this.editing}
            @click=${() => (this.editing = !this.editing)}
          >
            ${selected ? 'Add case' : 'New dataset'}
          </button>
        </div>
      </div>
      ${this.editing ? this.editor(selected) : nothing}
      ${selected ? this.inspector() : this.datasetCards()}`;
  }
  /** Commit each case starts from, for the native build check. */
  private coverageTarget(entry: EvalDatasetCase) {
    return { project: entry.project, baseSha: evalCaseBaseSha(entry.source) };
  }
  private splits(cases: EvalDatasetCase[]) {
    const counts = new Map<string, number>();
    for (const entry of cases) {
      const split = evalCaseSplit(entry);
      if (split) counts.set(split, (counts.get(split) ?? 0) + 1);
    }
    return [...counts].map(([split, count]) => renderSplitBadge(`${split} ${count}`));
  }
  private inspector() {
    const state = this.detail.state;
    const data = state.data;
    if (!data) return notice(state, 'dataset');
    const { dataset, cases } = data;
    const selected = this.view.get(fields.caseId);
    const strict = this.view.get(fields.strict) === 'unnudged';
    const host = this.view.get(fields.host);
    const { arms, hosts, counted } = datasetMatrix(
      data,
      this.benchQuery.state.data?.trials ?? [],
      strict,
      host,
      this.view.get(fields.axis),
    );
    const pinned = this.view.get(fields.baseline);
    const base = arms.find((arm) => arm.id === pinned) ?? arms[0];
    return html`${notice(state, 'dataset')}
      <div class="eval-panel-head">
        <div>
          <h2>${dataset.label}</h2>
          <p>
            ${[
              dataset.project,
              `${cases.length} ${cases.length === 1 ? 'case' : 'cases'}`,
              dataset.description,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <div class="bar">${this.splits(cases)}</div>
        </div>
        <div class="bar">
          ${renderCoverageCheck(
            this.coverage,
            cases.map((entry) => this.coverageTarget(entry)),
          )}${this.launchButton(dataset.datasetId, cases.length)}
        </div>
      </div>
      ${!cases.length
        ? html`<p>No cases in this dataset.</p>`
        : html` ${notice(this.benchQuery.state, 'benchmark trials')}
          ${this.benchQuery.state.data && !arms.length
            ? html`<p>No matching benchmark receipts. Showing the stored case roster.</p>`
            : nothing}
          ${arms.length
            ? html`${this.controls(hosts, host, strict, Boolean(selected))}
                <div class="eval-panel">
                  ${counted} matching trials across ${arms.length} arms. ${base.label} is the
                  baseline. Scores use pre-review verdicts only.
                </div>`
            : nothing}
          ${selected
            ? this.caseDetail(cases, selected, arms, base)
            : this.matrix(cases, arms, base)}`}`;
  }
  private controls(hosts: string[], host: string, strict: boolean, detail: boolean) {
    const misses = this.view.get(fields.rows) === 'misses';
    const axes = ['wave', 'model', 'harness', 'host'] as const;
    return html`<div class="bar">
      <div>
        <small>Compare by</small>${renderChoiceButtons({
          options: axes,
          value: this.view.get(fields.axis),
          keys: true,
          ariaLabel: 'Compare by',
          labels: { wave: 'Wave', model: 'Model', harness: 'Harness', host: 'Host' },
          onSelect: (axis) =>
            this.view.update((v) => {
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
            @click=${() => this.view.set(fields.rows, misses ? 'all' : 'misses')}
          >
            Flips & misses only
          </button>`}
      ${detail
        ? nothing
        : renderChoiceButtons({
            options: ['outcome', 'efficiency', 'friction', 'media'] as const,
            value: this.view.get(fields.lens),
            keys: true,
            ariaLabel: 'Trial metrics',
            labels: {
              outcome: 'Outcome',
              efficiency: 'Efficiency',
              friction: 'Integrity & friction',
              media: 'Diff & media',
            },
            onSelect: (lens) => this.view.set(fields.lens, lens),
          })}
      <button
        class="eval-button"
        aria-pressed=${strict}
        @click=${() => this.view.set(fields.strict, strict ? 'all' : 'unnudged')}
      >
        Strict unnudged only
      </button>
      <label
        >Host<select
          @change=${(e: Event) => this.view.set(fields.host, (e.target as HTMLSelectElement).value)}
        >
          <option value="" .selected=${!host}>All hosts</option>
          ${[...new Set([...hosts, ...(host ? [host] : [])])].map(
            (h) => html`<option .selected=${host === h}>${h}</option>`,
          )}
        </select></label
      >
    </div>`;
  }
  private pin(arm: EvalArm, base: EvalArm) {
    return html`<button
        class="pin"
        aria-pressed=${arm === base}
        @click=${() => this.view.set(fields.baseline, arm.id)}
      >
        ${arm.label}<span>${arm === base ? 'Baseline' : 'Pin as baseline'}</span></button
      ><small>${arm.detail}</small>`;
  }
  private matrix(cases: EvalDatasetCase[], arms: EvalArm[], base: EvalArm) {
    const lens = this.view.get(fields.lens);
    const rows =
      arms.length && this.view.get(fields.rows) === 'misses'
        ? cases.filter((c) => hasMiss(c, arms))
        : cases;
    if (!rows.length) return html`<p>No scored misses under these filters.</p>`;
    return html`<div class="matrix" tabindex="0" role="region" aria-label="Case by arm matrix">
      <table>
        <thead>
          <tr>
            <th>Case<small>Open for intake and candidates</small></th>
            ${arms.map(
              (arm) =>
                html`<th class=${arm === base ? 'base' : ''}>
                  ${this.pin(arm, base)}${arm.scored
                    ? `${arm.solved}/${arm.scored} solved`
                    : 'No scored trials'}
                </th>`,
            )}
          </tr>
        </thead>
        <tbody>
          ${rows.map(
            (entry) =>
              html`<tr>
                <th scope="row">
                  <button class="case" @click=${() => this.view.set(fields.caseId, entry.caseId)}>
                    ${entry.label || entry.caseId}
                  </button>
                  <small>${caseSource(entry)}</small>
                  <div class="bar" data-testid="eval-case-badges">
                    ${renderProfileBadge(entry.taskProfile)}${renderSplitBadge(
                      evalCaseSplit(entry),
                    )}${renderCoverageBadge(this.coverage.view(this.coverageTarget(entry)))}
                  </div>
                  ${entry.candidateStrategies.map((strategy) => strategy.label).join(' · ')}
                </th>
                ${arms.map(
                  (arm) =>
                    html`<td class=${arm === base ? 'base' : ''}>
                      ${arm.byCase
                        .get(entry.caseId)
                        ?.map(
                          (t) =>
                            html`<div>
                              ${lens === 'media'
                                ? html`<button
                                      class="eval-button"
                                      @click=${() =>
                                        this.openEvidence(t, base.byCase.get(entry.caseId))}
                                    >
                                      Diff & evidence</button
                                    ><small>${t.visualCount ?? 'Unknown'} visuals</small>`
                                : lens === 'efficiency'
                                  ? efficiency(t)
                                  : lens === 'friction'
                                    ? integrity(t)
                                    : outcome(
                                        t,
                                        arm !== base ? base.byCase.get(entry.caseId) : undefined,
                                      )}<small>${t.host ?? 'Host unknown'}</small>
                            </div>`,
                        ) ?? 'No matching run'}
                    </td>`,
                )}
              </tr>`,
          )}
        </tbody>
      </table>
    </div>`;
  }
  private openEvidence(trial: EvalBenchTrial, base: EvalBenchTrial[] = []) {
    const [other] = base;
    const pair =
      base.length === 1 &&
      other.runId !== trial.runId &&
      JSON.stringify(other.reference) === JSON.stringify(trial.reference);
    this.view.update((v) => {
      v.set(EVAL_BENCH_COMPARE, pair ? [other.runId, trial.runId] : [trial.runId]);
      v.set(EVAL_BENCH_VIEW, 'results');
      v.set(EVAL_BENCH_TAB, 'patches');
      v.set(EVAL_BENCH_FILE, '');
    });
  }
  private caseDetail(cases: EvalDatasetCase[], caseId: string, arms: EvalArm[], base: EvalArm) {
    const index = cases.findIndex((c) => c.caseId === caseId);
    const entry = cases[index];
    const back = html`<button class="eval-button" @click=${() => this.view.set(fields.caseId, '')}>
      Back to matrix
    </button>`;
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
                @click=${() => this.view.set(fields.caseId, cases[index + offset].caseId)}
              >
                ${offset === 1 ? 'Next' : 'Previous'}
              </button>`,
          )}
        </div>
      </div>
      <div>
        <h2>${entry.label || entry.caseId}</h2>
        <small>${caseId} · ${entry.taskProfile} · ${caseSource(entry)}</small>
        <code>Objective ${entry.objectiveHash}</code>
      </div>
      <div class="cards">
        ${arms.map(
          (arm) =>
            html`<article class="eval-panel ${arm === base ? 'base' : ''}">
              ${this.pin(arm, base)}
              ${arm.byCase.get(caseId)?.map(
                (trial) =>
                  html`<div>
                    ${outcome(
                      trial,
                      arm === base ? undefined : base.byCase.get(caseId),
                    )}${efficiency(trial)}${integrity(trial)}
                    <small>${trial.host ?? 'Host unknown'} · ${trial.runId}</small>
                    <button
                      class="eval-button"
                      @click=${() => this.openEvidence(trial, base.byCase.get(caseId))}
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
  override render() {
    return html`<div class="eval-cockpit">${this.datasets()}</div>`;
  }
  static override styles = [datasetStyles, evalCaseBadgeStyles];
}
