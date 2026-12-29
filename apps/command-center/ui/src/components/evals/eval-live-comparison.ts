// Live trials of one case in the compare workbench: reads each run, its result package, its recorded
// evidence and its retained patch over the routes run detail uses.
import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  benchPatchSha256,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
  EVAL_COMPARE_LIVE_MAX,
  EVAL_DATASET_VIEW,
  type EvalBenchPatch,
  type EvalComparePatchDiff,
  evalComparePatches,
  type EvalCompareSubject,
  type EvalCompareWorkbench,
  evalRunIdentityView,
  type EvalTrialResultGetResult,
  isEvalTrialRun,
  Methods,
  missingBenchPatch,
  readBenchPatch,
  type Run,
  type RunGetResult,
  type RunListRow,
  type RunRecipeRunsForRunResult,
  type ViewStateField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './eval-compare-workbench.js';

import { fetchRunArtifactBytes } from '../../content-prefetch.js';
import { getState } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import { sameEvalCase } from './eval-compare-picks.js';
import { evalLiveTrialLabel } from './eval-live-trial-cards.js';
import {
  evalLiveSubject,
  type EvalTrialPatchSource,
  evalTrialPatchSource,
} from './eval-live-trial-model.js';
import { evalComparedDataset } from './eval-live-trials.js';
import { evalRunQuery, evalRunRecipesQuery } from './eval-trial-evidence.js';

interface HeldPatch {
  key: string;
  patch: EvalBenchPatch;
}

const READING = missingBenchPatch('Reading the retained patch…');

/** The patch the trial froze: the copy kept with the output first, and only the exact bytes. */
async function readTrialPatch(
  runId: string,
  path: string,
  { sha256, bundleDigest }: Pick<EvalTrialPatchSource, 'sha256' | 'bundleDigest'>,
): Promise<EvalBenchPatch> {
  let problem = '';
  for (const bundle of bundleDigest ? [bundleDigest, undefined] : [undefined]) {
    try {
      const bytes = await fetchRunArtifactBytes({ runId, path, bundleDigest: bundle });
      const digest = benchPatchSha256(bytes);
      if (!sha256 || digest === sha256)
        return readBenchPatch(new TextDecoder().decode(bytes), digest);
      problem = 'The patch kept by this run is not the one its output was frozen with.';
    } catch (error) {
      // The other copy may still be readable; when none is, this is shown in place of the patch.
      problem ||= error instanceof Error ? error.message : String(error);
    }
  }
  return missingBenchPatch(problem);
}

const NO_DIFFS: readonly EvalComparePatchDiff[] = [];

/** What a set of patch differences was made from. */
const patchDiffKey = (subjects: readonly EvalCompareSubject[], baselineId: string) =>
  JSON.stringify([
    baselineId,
    ...subjects.map(({ id, patch, baseSha }) => [id, patch.sha256, patch.missingReason, baseSha]),
  ]);

/** Everything read about one compared trial. */
class TrialReads {
  readonly run: ResourceQueryController<RunGetResult>;
  readonly recipes: ResourceQueryController<RunRecipeRunsForRunResult>;
  private readonly result: ResourceQueryController<EvalTrialResultGetResult>;
  private patch?: HeldPatch;
  private held?: { inputs: readonly unknown[]; subject: EvalCompareSubject };

  constructor(private readonly host: LitElement) {
    this.run = new ResourceQueryController(host);
    this.recipes = new ResourceQueryController(host);
    this.result = new ResourceQueryController(host);
  }

  sync(runId: string | undefined): void {
    this.run.setQuery(runId ? evalRunQuery(runId) : undefined);
    this.recipes.setQuery(runId ? evalRunRecipesQuery(runId) : undefined);
    const run = runId ? this.run.state.data?.run : undefined;
    // Only a trial that froze its output has a package with the first output's own totals.
    const packaged = Boolean(run?.engineState?.evalExperiment?.blind?.firstOutput);
    this.result.setQuery(
      runId && packaged
        ? resourceQuery<EvalTrialResultGetResult>(Methods.EVAL_TRIAL_RESULT_GET, { runId })
        : undefined,
    );
    if (run) this.readPatch(run);
  }

  retry(): void {
    void this.run.retry();
    void this.recipes.retry();
    void this.result.retry();
    this.patch = undefined;
    this.host.requestUpdate();
  }

  private readPatch(run: Run): void {
    const source = evalTrialPatchSource(run);
    // A frozen patch never changes; a trial that has none yet may still leave one.
    const key = JSON.stringify([run.id, source]);
    if (this.patch?.key === key) return;
    const settle = (patch: EvalBenchPatch) => {
      if (this.patch?.key !== key) return;
      this.patch = { key, patch };
      this.host.requestUpdate();
    };
    if (!source) {
      const review = Boolean(run.engineState?.evalExperiment?.blind?.reviewInput);
      this.patch = {
        key,
        patch: missingBenchPatch(
          review
            ? 'A review trial leaves findings, not a code change.'
            : 'No patch retained by this trial yet.',
        ),
      };
      return;
    }
    const { path, missingReason } = source;
    if (!path) {
      this.patch = {
        key,
        patch:
          missingReason === 'no-source-diff'
            ? readBenchPatch('', source.sha256)
            : missingBenchPatch(
                `This output's patch was not kept: ${missingReason ?? 'no reason'}.`,
              ),
      };
      return;
    }
    this.patch = { key, patch: READING };
    void readTrialPatch(run.id, path, source).then(settle);
  }

  /** The same object until one of its reads changes, so what is derived from it is kept. */
  subject(): EvalCompareSubject | undefined {
    const run = this.run.state.data?.run;
    if (!run) return undefined;
    const slot = getState().fleet?.slots.find((entry) => entry.slot === run.slotId);
    const host = slot?.machine ?? null;
    const patch = this.patch?.patch ?? READING;
    const result = this.result.state.data?.candidatePackage;
    const recipes = this.recipes.state.data;
    const inputs = [run, result, recipes, patch, host];
    if (!this.held || inputs.some((value, index) => value !== this.held?.inputs[index]))
      this.held = {
        inputs,
        subject: evalLiveSubject({ run, result, recipes, patch, host }),
      };
    return this.held.subject;
  }
}

@customElement('eval-live-comparison')
export class EvalLiveComparison extends LitElement {
  @property({ attribute: false }) runs: readonly RunListRow[] = [];
  /** Where the link keeps the compared trials. */
  @property({ attribute: false }) field: ViewStateField<readonly string[]> = EVAL_BENCH_COMPARE;
  /** Differences between patches, with the patches and baseline they were made from. */
  @state() private compared?: { key: string; diffs: readonly EvalComparePatchDiff[] };
  private readonly view = new ViewStateController(this).state;
  private readonly reads = Array.from(
    { length: EVAL_COMPARE_LIVE_MAX },
    () => new TrialReads(this),
  );
  /** The comparison being computed or shown. */
  private diffKey = '';
  private held?: { inputs: readonly unknown[]; data: EvalCompareWorkbench };

  private ids(): string[] {
    return this.view.get(this.field).slice(0, EVAL_COMPARE_LIVE_MAX);
  }

  protected override willUpdate(): void {
    const ids = this.ids();
    this.reads.forEach((read, index) => read.sync(ids[index]));
  }

  protected override updated(): void {
    const data = this.held?.data;
    if (data) this.comparePatches(data);
  }

  private baselineId(subjects: readonly EvalCompareSubject[]): string {
    const pinned = this.view.get(EVAL_DATASET_VIEW.baseline);
    return subjects.find(({ id }) => id === pinned)?.id ?? subjects[0].id;
  }

  private comparison(): EvalCompareWorkbench | null {
    const ids = this.ids();
    const subjects = this.reads
      .slice(0, ids.length)
      .map((read) => read.subject())
      .filter((subject) => subject !== undefined);
    if (!subjects.length || subjects.length < ids.length) return null;
    const baselineId = this.baselineId(subjects);
    // Differences of the trials or baseline chosen before are never shown, nor exported.
    const patchDiffs =
      this.compared?.key === patchDiffKey(subjects, baselineId) ? this.compared.diffs : NO_DIFFS;
    const inputs = [...subjects, baselineId, patchDiffs];
    const held = this.held;
    if (
      held &&
      held.inputs.length === inputs.length &&
      inputs.every((value, index) => value === held.inputs[index])
    )
      return held.data;
    const run = this.reads[0].run.state.data?.run;
    const identity = run && evalRunIdentityView(run);
    this.held = {
      inputs,
      data: {
        kind: 'live',
        title: identity?.title ?? subjects[0].label,
        repo: identity?.caseLabel ?? null,
        capturedAt: new Date().toISOString(),
        dataset: evalComparedDataset(
          this.reads.flatMap(({ run: { state } }, index) =>
            index < ids.length && state.data ? [state.data.run] : [],
          ),
        ),
        baselineId,
        subjects,
        patchDiffs,
      },
    };
    return this.held.data;
  }

  /** Compared again only when a patch or the baseline changes. */
  private comparePatches({ subjects, baselineId }: EvalCompareWorkbench): void {
    const key = patchDiffKey(subjects, baselineId);
    if (key === this.diffKey || subjects.some(({ patch }) => patch === READING)) return;
    this.diffKey = key;
    const base = subjects.find(({ id }) => id === baselineId);
    if (!base) return;
    const others = subjects.filter(({ id }) => id !== baselineId);
    void Promise.all(others.map((subject) => evalComparePatches(base, subject))).then((diffs) => {
      if (this.diffKey === key) this.compared = { key, diffs };
    });
  }

  private choose(index: number, runId: string): void {
    const ids = this.ids();
    if (runId) ids[index] = runId;
    else ids.splice(index, 1);
    this.view.update((values) => {
      values.set(this.field, [...new Set(ids)]);
      values.set(EVAL_BENCH_FILE, '');
    });
  }

  private choices(ids: readonly string[]) {
    const first = this.runs.find(({ id }) => id === ids[0]);
    if (!first) return nothing;
    const same = this.runs.filter((run) => isEvalTrialRun(run) && sameEvalCase(first, run));
    const count = Math.min(EVAL_COMPARE_LIVE_MAX, same.length, ids.length + 1);
    return Array.from({ length: count }, (_, index) => {
      const taken = ids.filter((_id, other) => other !== index);
      return html`<label
        >Trial ${index + 1}<select
          data-testid="eval-compare-trial"
          @change=${(event: Event) => {
            if (event.target instanceof HTMLSelectElement) this.choose(index, event.target.value);
          }}
        >
          ${index ? html`<option value="" .selected=${!ids[index]}>None</option>` : nothing}
          ${same
            .filter(({ id }) => !taken.includes(id))
            .map(
              (run) =>
                html`<option value=${run.id} .selected=${run.id === ids[index]}>
                  ${evalLiveTrialLabel(run)} · ${run.status} · ${run.id.slice(0, 8)}
                </option>`,
            )}
        </select></label
      >`;
    });
  }

  private notice(data: EvalCompareWorkbench | null, ids: readonly string[]): string {
    const failures = this.reads
      .slice(0, ids.length)
      .flatMap((read) => [readFailureText(read.run), readFailureText(read.recipes)])
      .filter(Boolean);
    if (failures.length) return `Some of a trial could not be read: ${failures.join('; ')}`;
    if (!data) return 'Reading trials…';
    if (this.view.get(this.field).length > EVAL_COMPARE_LIVE_MAX)
      return `Only the first ${EVAL_COMPARE_LIVE_MAX} trials are compared.`;
    return ids.length < 2 ? 'Choose a second trial of this case to compare.' : '';
  }

  override render() {
    const ids = this.ids();
    const runs = this.reads
      .slice(0, ids.length)
      .map((read) => read.run.state.data?.run)
      .filter((run) => run !== undefined);
    const mixed = runs.some((run) => !isEvalTrialRun(run) || !sameEvalCase(runs[0], run));
    const data = mixed ? null : this.comparison();
    return html`<eval-compare-workbench
      .data=${data}
      .notice=${mixed
        ? 'Only live trials of the same case can be compared.'
        : this.notice(data, ids)}
      .choices=${this.choices(ids)}
      .comparing=${Boolean(
        data && this.compared?.key !== patchDiffKey(data.subjects, data.baselineId),
      )}
      .readable=${new Set(ids)}
      .refresh=${() => this.reads.forEach((read) => read.retry())}
    ></eval-compare-workbench>`;
  }

  static override styles = css`
    :host {
      display: block;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }
    label {
      display: grid;
      flex: 1 1 200px;
      gap: 4px;
      min-width: 0;
    }
  `;
}
