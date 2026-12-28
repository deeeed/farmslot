import { css, html, LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
  evalArchiveWorkbench,
  evalBenchArmText,
  type EvalBenchComparison,
  type EvalBenchResult,
  type EvalBenchTrial,
  type EvalCompareWorkbench,
  formatHarnessModelLabel,
  Methods,
  resolveEvalHarnessIdentity,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './eval-compare-workbench.js';

import { getState, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

/** Whether two trials worked on the same pinned change, so they can be compared. */
export function sameBenchCase(a: EvalBenchTrial, b: EvalBenchTrial): boolean {
  return (
    a.item === b.item &&
    a.dataset === b.dataset &&
    a.problemType === b.problemType &&
    JSON.stringify(a.reference) === JSON.stringify(b.reference)
  );
}

@customElement('eval-bench-comparison-view')
export class EvalBenchComparisonView extends LitElement {
  @property({ attribute: false }) bench: EvalBenchResult | null = null;
  private readonly data = new ResourceQueryController<EvalBenchComparison>(this);
  private readonly view = new ViewStateController(this);
  @state() private listed = getState().runsObservation.data?.runs;
  private held?: { from: EvalBenchComparison; data: EvalCompareWorkbench };
  private unsubscribe?: () => void;

  connectedCallback(): void {
    super.connectedCallback();
    this.listed = getState().runsObservation.data?.runs;
    this.unsubscribe = subscribe(
      ({ runsObservation }) => (this.listed = runsObservation.data?.runs),
    );
    this.syncQuery();
  }
  disconnectedCallback(): void {
    this.unsubscribe?.();
    super.disconnectedCallback();
  }
  protected override willUpdate(): void {
    this.syncQuery();
  }
  private ids(): string[] {
    return [...this.view.state.get(EVAL_BENCH_COMPARE)];
  }
  private syncQuery(): void {
    const runIds = this.ids();
    this.data.setQuery(
      runIds.length > 0 && runIds.length <= 2
        ? resourceQuery<EvalBenchComparison>(Methods.EVAL_BENCH_COMPARISON_GET, { runIds })
        : undefined,
    );
  }
  private setTrials(first: string, second = ''): void {
    this.view.state.update((values) => {
      values.set(EVAL_BENCH_COMPARE, [first, second].filter(Boolean));
      values.set(EVAL_BENCH_FILE, '');
    });
  }
  private comparison(): EvalCompareWorkbench | null {
    const from = this.data.state.data;
    if (!from) return null;
    if (this.held?.from !== from) this.held = { from, data: evalArchiveWorkbench(from) };
    return this.held.data;
  }
  /** Archived trials whose run this gateway still lists, and so may still hold captures of. */
  private readable(ids: readonly string[]): ReadonlySet<string> {
    return new Set(ids.filter((id) => this.listed?.some((run) => run.id === id)));
  }
  render() {
    const ids = this.ids();
    const bench = this.bench;
    const first = bench?.trials.find((t) => t.runId === ids[0]);
    const choices = first && bench ? bench.trials.filter((t) => sameBenchCase(t, first)) : [];
    const cases = [
      ...new Map(
        (this.bench?.trials ?? []).map((t) => [
          JSON.stringify([t.dataset, t.item, t.problemType, t.reference]),
          t,
        ]),
      ).values(),
    ];
    const data = this.comparison();
    const notice = data
      ? ''
      : ids.length > 2
        ? 'Choose at most two trials.'
        : (this.data.state.error?.message ?? 'Reading comparison…');
    const controls = html`<label
        >Case<select @change=${(e: Event) => this.setTrials((e.target as HTMLSelectElement).value)}>
          <option value="" disabled .selected=${!first}>Select a case</option>
          ${cases.map(
            (t) =>
              html`<option value=${t.runId} .selected=${Boolean(first && sameBenchCase(first, t))}>
                ${t.item} · ${t.problemType}
              </option>`,
          )}
        </select></label
      >
      <label
        >First trial<select
          @change=${(e: Event) => {
            const next = (e.target as HTMLSelectElement).value;
            this.setTrials(next, ids[1] === next ? '' : ids[1]);
          }}
        >
          ${choices.map((t) => {
            const harness = resolveEvalHarnessIdentity({
              harnessProfile: t.harnessProfile,
              runner: t.runner,
              route: t.route,
            });
            return html`<option value=${t.runId} .selected=${ids[0] === t.runId}>
              ${formatHarnessModelLabel(harness.id, t.model)} · ${evalBenchArmText(t)} ·
              ${t.runId.slice(0, 8)}
            </option>`;
          })}
        </select></label
      >
      <label
        >Second trial<select
          @change=${(e: Event) => this.setTrials(ids[0], (e.target as HTMLSelectElement).value)}
        >
          <option value="" .selected=${!ids[1]}>None</option>
          ${choices
            .filter((t) => t.runId !== ids[0])
            .map((t) => {
              const harness = resolveEvalHarnessIdentity({
                harnessProfile: t.harnessProfile,
                runner: t.runner,
                route: t.route,
              });
              return html`<option value=${t.runId} .selected=${ids[1] === t.runId}>
                ${formatHarnessModelLabel(harness.id, t.model)} · ${evalBenchArmText(t)} ·
                ${t.runId.slice(0, 8)}
              </option>`;
            })}
        </select></label
      > `;
    return html`<eval-compare-workbench
      .data=${data}
      .notice=${notice}
      .choices=${controls}
      .readable=${this.readable(ids)}
      .refresh=${() => void this.data.retry()}
    ></eval-compare-workbench>`;
  }
  static styles = css`
    :host {
      display: block;
      height: 100%;
      min-height: 0;
      min-width: 0;
    }
  `;
}
