// Picks past live trials that no dataset stores yet and saves them as cases.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  EVAL_FILTER_VIEW,
  EVAL_TASK_PROFILES,
  type EvalDatasetSummary,
  type RunListRow,
  viewChoiceField,
  viewToggleField,
} from '@farmslot/protocol';

import { getState, subscribe } from '../../state.js';
import { colors } from '../../styles/theme-tokens.js';
import { ViewStateController } from '../../utils/view-state.js';

import { renderProfileBadge } from './eval-case-fields.js';
import { datasetStyles } from './eval-dataset-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import {
  type EvalImportDestination,
  evalImportDestinationProblem,
  type EvalImportTarget,
  evalImportTargets,
  filterEvalImportTargets,
} from './eval-import-model.js';
import { type EvalImportOutcome, saveEvalImport } from './eval-import-save.js';
import { type EvalStoredDataset, evalTrialCount } from './eval-live-trials.js';
import { EvalStickyController, evalStickyStyles } from './eval-sticky.js';
import { evalCaseBadgeStyles } from './eval-top-bar.js';

export const EVAL_IMPORT_PANEL = viewChoiceField('panel', '', ['', 'import']);
const SHOW_SAVED = viewToggleField('folds', 'evalImportSaved', false);

type Target = EvalImportTarget<RunListRow>;

@customElement('eval-import-view')
export class EvalImportView extends LitElement {
  @property({ attribute: false }) datasets: readonly EvalDatasetSummary[] = [];
  /** The cases of those datasets, as far as they are read. */
  @property({ attribute: false }) stored: readonly EvalStoredDataset[] = [];
  /** How many of them are not read, so a target may be saved without saying so. */
  /** Whether the stored datasets are known at all; `unread` counts those listed without cases. */
  @property({ type: Boolean }) listed = false;
  @property({ type: Number }) unread = 0;
  @state() private observation = getState().runsObservation;
  @state() private selected: ReadonlySet<string> = new Set();
  @state() private datasetId = '';
  @state() private label = '';
  @state() private progress = '';
  @state() private error = '';
  @state() private outcome: EvalImportOutcome | null = null;
  private targets: Target[] = [];
  private readonly view = new ViewStateController(this).state;
  private readonly sticky = new EvalStickyController(this);
  private unsub?: () => void;

  override connectedCallback() {
    super.connectedCallback();
    this.observation = getState().runsObservation;
    this.unsub = subscribe(({ runsObservation }) => (this.observation = runsObservation));
  }
  override disconnectedCallback() {
    this.unsub?.();
    super.disconnectedCallback();
  }
  protected override willUpdate(changed: Map<PropertyKey, unknown>) {
    if (changed.has('observation') || changed.has('stored') || !this.hasUpdated)
      this.targets = evalImportTargets(this.observation.data?.runs ?? [], this.stored);
  }
  private get destination(): EvalImportDestination {
    const dataset = this.datasets.find((entry) => entry.datasetId === this.datasetId);
    return {
      datasetId: dataset?.datasetId ?? '',
      label: dataset?.label ?? this.label,
      project: dataset?.project ?? '',
    };
  }
  private toggle(keys: readonly string[], on: boolean) {
    const next = new Set(this.selected);
    for (const key of keys)
      if (on) next.add(key);
      else next.delete(key);
    this.selected = next;
  }
  private async save(targets: readonly Target[]) {
    if (this.progress) return;
    this.error = '';
    this.outcome = null;
    this.progress = 'Reading targets…';
    try {
      const outcome = await saveEvalImport(
        targets,
        this.destination,
        this.stored,
        (text) => (this.progress = text),
      );
      this.outcome = outcome;
      this.toggle([...outcome.saved, ...outcome.present], false);
      if (outcome.datasetId) {
        // What is left goes to the same dataset, not to a second one of the same name.
        this.datasetId = outcome.datasetId;
        this.dispatchEvent(new CustomEvent('eval-import-saved'));
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.progress = '';
    }
  }
  private renderDestination() {
    return html`<div class="eval-form-grid">
      <label
        >Save into<select
          data-testid="eval-import-dataset"
          @change=${(event: Event) => {
            if (event.target instanceof HTMLSelectElement) this.datasetId = event.target.value;
          }}
        >
          <option value="" .selected=${!this.destination.datasetId}>New dataset</option>
          ${this.datasets.map(
            (dataset) =>
              html`<option
                value=${dataset.datasetId}
                .selected=${dataset.datasetId === this.datasetId}
              >
                ${dataset.label} (${dataset.project})
              </option>`,
          )}
        </select></label
      >
      ${this.destination.datasetId
        ? nothing
        : html`<label
            >Name of the new dataset<input
              data-testid="eval-import-name"
              .value=${this.label}
              @input=${(event: Event) => {
                if (event.target instanceof HTMLInputElement) this.label = event.target.value;
              }}
          /></label>`}
    </div>`;
  }
  private renderOutcome() {
    if (this.error) return html`<p role="alert">${this.error}</p>`;
    if (!this.outcome) return nothing;
    const { datasetId, saved, cases, present, problems } = this.outcome;
    const merged =
      cases.size < saved.length ? ` as ${cases.size} ${cases.size === 1 ? 'case' : 'cases'}` : '';
    return html`<div class="eval-panel" role="status" data-testid="eval-import-outcome">
      <p>
        ${saved.length
          ? `Saved ${saved.length} ${saved.length === 1 ? 'target' : 'targets'}${merged} to ${this.destination.label}.`
          : 'Nothing was saved.'}
        ${merged ? 'Targets that ask the same of one pull request share a case.' : ''}
        ${present.length ? `${present.length} already there, left as stored.` : ''}
        ${problems.size ? `${problems.size} not saved; each says why below.` : ''}
      </p>
      ${datasetId
        ? html`<button
            class="eval-button primary"
            data-testid="eval-import-open"
            @click=${() =>
              this.dispatchEvent(new CustomEvent('eval-import-open', { detail: datasetId }))}
          >
            Open dataset
          </button>`
        : nothing}
    </div>`;
  }
  private renderActions(shown: readonly Target[], chosen: readonly Target[]) {
    const all = shown.length > 0 && shown.every((target) => this.selected.has(target.key));
    const saved = this.targets.filter((target) => target.savedIn.length).length;
    const includeSaved = this.view.get(SHOW_SAVED);
    // A case not read yet cannot be told from a new one.
    const problem =
      !this.listed || this.unread
        ? 'Saving waits until the cases of every dataset are read.'
        : evalImportDestinationProblem(this.destination, chosen);
    return html`<label class="check"
        ><input
          type="checkbox"
          data-testid="eval-import-all"
          .checked=${all}
          ?disabled=${!shown.length}
          @change=${() =>
            this.toggle(
              shown.map((target) => target.key),
              !all,
            )}
        />Select all ${shown.length} shown</label
      >
      ${saved
        ? html`<button
            class="eval-button"
            data-testid="eval-import-show-saved"
            aria-pressed=${includeSaved}
            @click=${() => this.view.set(SHOW_SAVED, !includeSaved, 'replace')}
          >
            Show already saved (${saved})
          </button>`
        : nothing}
      <button
        class="eval-button primary"
        data-testid="eval-import-save"
        ?disabled=${Boolean(problem || this.progress)}
        @click=${() => void this.save(chosen)}
      >
        Save ${chosen.length} selected
      </button>
      ${this.progress || (chosen.length && problem)
        ? html`<span class="hint" role="status" data-testid="eval-import-hint"
            >${this.progress || problem}</span
          >`
        : nothing}`;
  }
  private renderTarget(target: Target) {
    const { key, runs, savedIn, baseSha } = target;
    const problem = this.outcome?.problems.get(key);
    const id = `target-${key}`;
    return html`<tr data-testid="eval-import-target">
      <td>
        <input
          type="checkbox"
          id=${id}
          .checked=${this.selected.has(key)}
          @change=${() => this.toggle([key], !this.selected.has(key))}
        />
      </td>
      <td>
        <label for=${id}>${target.title}</label>
        <small
          >${[target.reference, baseSha && `base ${baseSha.slice(0, 8)}`, target.project]
            .filter(Boolean)
            .join(' · ')}</small
        >
        <div class="bar">
          ${EVAL_TASK_PROFILES.filter((profile) => profile === target.taskProfile).map(
            renderProfileBadge,
          )}
          ${savedIn.length
            ? html`<span class="coverage-badge covered" data-testid="eval-import-saved"
                >Saved in ${savedIn.join(', ')}</span
              >`
            : nothing}
        </div>
        ${problem
          ? html`<p role="alert" data-testid="eval-import-problem">${problem}</p>`
          : nothing}
      </td>
      <td>
        ${evalTrialCount(runs.length)}
        <small>${runs[0].createdAt.slice(0, 10)} · ${runs[0].status}</small>
      </td>
    </tr>`;
  }
  override render() {
    const { data, error } = this.observation;
    const search = this.view.get(EVAL_FILTER_VIEW.search);
    const project = this.view.get(EVAL_FILTER_VIEW.project);
    const includeSaved = this.view.get(SHOW_SAVED);
    const listed = this.targets.filter((target) => includeSaved || !target.savedIn.length);
    const shown = filterEvalImportTargets(this.targets, { search, project, includeSaved });
    // Only what is on screen is saved: a filter narrows the selection with the list.
    const chosen = shown.filter((target) => this.selected.has(target.key));
    const projects = [...new Set([...this.targets.map((t) => t.project), project])]
      .filter(Boolean)
      .sort();
    return html`<div class="eval-cockpit eval-scroll">
      <div>
        <h2>Import from past runs</h2>
        <p>
          Targets of the live trials loaded here, one row per pull request, base commit and profile.
          Saving copies the case each trial recorded.
        </p>
        ${this.unread
          ? html`<p role="status">
              The cases of ${this.unread} ${this.unread === 1 ? 'dataset' : 'datasets'} are not read
              yet, so a target may already be saved.
            </p>`
          : nothing}
        ${error ? html`<p role="alert">${error.message}</p>` : nothing} ${this.renderDestination()}
      </div>
      ${this.renderOutcome()}
      ${renderEvalFilterBar({
        view: this.view,
        groups: [
          {
            field: EVAL_FILTER_VIEW.project,
            label: 'Project',
            options: projects.map((value) => ({ value, label: value })),
          },
        ],
        placeholder: 'Title, PR, repo, profile, case or commit',
        shown: shown.length,
        total: listed.length,
        noun: 'targets',
        extra: this.renderActions(shown, chosen),
      })}
      ${shown.length
        ? html`<div class="matrix flat">
            <table>
              <thead>
                <tr>
                  <th><span class="sr-only">Select</span></th>
                  <th>Target</th>
                  <th>Runs</th>
                </tr>
              </thead>
              <tbody>
                ${shown.map((target) => this.renderTarget(target))}
              </tbody>
            </table>
          </div>`
        : html`<p role="status">
            ${data
              ? listed.length
                ? 'No target matches these filters.'
                : 'Every past target is already saved in a dataset.'
              : 'Reading runs…'}
          </p>`}
    </div>`;
  }
  static override styles = [
    datasetStyles,
    evalCaseBadgeStyles,
    evalFilterBarStyles,
    evalStickyStyles,
    css`
      :host {
        display: block;
        height: 100%;
      }
      th,
      td {
        min-width: 0;
        max-width: none;
      }
      :is(th, td):first-child {
        width: 20px;
      }
      :is(th, td):last-child {
        width: 132px;
      }
      input[type='checkbox'] {
        width: 18px;
        height: 18px;
        margin: 0;
      }
      td label {
        display: block;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
      }
      label {
        text-transform: none;
        letter-spacing: 0;
      }
      .check {
        display: flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
      }
      .hint {
        flex: 1 1 220px;
        font-size: 12px;
        color: ${unsafeCSS(colors.statusWarn)};
      }
      .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
      }
      @media (max-width: 640px) {
        :is(th, td):last-child {
          width: 88px;
        }
      }
    `,
  ];
}
