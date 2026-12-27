import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateParams,
  type EvalDatasetCreateResult,
  evalExperimentSource,
  evalLaunchCaseProblem,
  type EvalPackageSource,
  type EvalReviewRange,
  evalReviewRangeOf,
  type EvalTaskProfile,
  isFullCommit,
  Methods,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';

import { renderReviewFields, renderTaskProfileChoice } from './eval-case-fields.js';
import { datasetStyles } from './eval-dataset-styles.js';
import { evalWizardStyles } from './eval-launch-wizard-renderer.js';
import { normalizeGithubPrRef } from './github-pr-ref.js';

type StoredSourceKind = 'merged-pr' | 'prior-run' | 'git-ref';

/** The stored source of what an operator typed; null while it names nothing. */
export function storedCaseSource(input: {
  kind: StoredSourceKind;
  ref: string;
  repository?: string;
  baseSha?: string;
}): EvalPackageSource | null {
  const ref = input.ref.trim();
  const baseSha = input.baseSha?.trim();
  const base = baseSha ? { baseSha } : {};
  if (!ref) return null;
  if (input.kind === 'prior-run') return { kind: 'prior-run', runId: ref };
  if (input.kind === 'git-ref') {
    const repository = input.repository?.trim();
    return { kind: 'git-ref', ref, ...(repository ? { repository } : {}), ...base };
  }
  const match = normalizeGithubPrRef(ref).match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
  return match ? { kind: 'merged-pr', repo: match[1], prNumber: Number(match[2]), ...base } : null;
}

const SOURCE_FIELDS: Record<StoredSourceKind, { label: string; placeholder: string }> = {
  'merged-pr': { label: 'PR URL or ref', placeholder: 'owner/repo#123' },
  'prior-run': { label: 'Run id', placeholder: 'Finished fix-bug or dev run' },
  'git-ref': { label: 'Git ref', placeholder: 'Branch, tag or commit' },
};

/** Creates a dataset, or adds a case to the one it is given. */
@customElement('eval-dataset-editor')
export class EvalDatasetEditor extends LitElement {
  /** Empty to create a dataset. */
  @property() datasetId = '';
  @property({ attribute: false }) projects: readonly string[] = [];
  @state() private project = '';
  @state() private label = '';
  @state() private description = '';
  @state() private kind: StoredSourceKind = 'merged-pr';
  @state() private ref = '';
  @state() private repository = '';
  @state() private baseSha = '';
  @state() private range: Partial<EvalReviewRange> = {};
  @state() private split = '';
  @state() private problem = '';
  @state() private profile: EvalTaskProfile = 'fix-bug';
  @state() private busy = false;
  @state() private error = '';

  private async submit(event: Event) {
    event.preventDefault();
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      const datasetId = await (this.datasetId ? this.addCase() : this.createDataset());
      this.dispatchEvent(new CustomEvent('eval-dataset-saved', { detail: datasetId }));
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }
  private async createDataset(): Promise<string> {
    const project = this.project || this.projects[0];
    if (!project || !this.label.trim()) throw new Error('Name the dataset and choose its project.');
    const params: EvalDatasetCreateParams = {
      project,
      label: this.label.trim(),
      description: this.description.trim() || undefined,
    };
    const { dataset } = await gateway.request<EvalDatasetCreateResult>(
      Methods.EVAL_DATASET_CREATE,
      params,
    );
    return dataset.datasetId;
  }
  private async addCase(): Promise<string> {
    const review = this.profile === 'review';
    const source = storedCaseSource({
      kind: this.kind,
      ref: this.ref,
      repository: this.repository,
      baseSha: review ? undefined : this.baseSha,
    });
    if (!source) throw new Error(`Enter a valid ${SOURCE_FIELDS[this.kind].label.toLowerCase()}.`);
    const launch = review ? evalExperimentSource(source) : null;
    const problem =
      launch &&
      evalLaunchCaseProblem({
        label: this.label.trim() || this.ref.trim(),
        objective: this.problem,
        taskProfile: this.profile,
        source: launch,
        ...this.range,
      });
    if (problem) throw new Error(problem);
    if (!review && source.kind === 'git-ref' && !isFullCommit(source.baseSha))
      throw new Error('Enter the full base commit the worker starts from.');
    if (!this.problem.trim()) throw new Error('Add the ticket problem the worker has to solve.');
    const params: EvalDatasetCaseUpsertParams = {
      datasetId: this.datasetId,
      case: {
        source,
        taskProfile: this.profile,
        ...evalReviewRangeOf({ taskProfile: this.profile, ...this.range }),
        problemStatement: this.problem.trim(),
        label: this.label.trim() || undefined,
        ...(this.split.trim() ? { metadata: { split: this.split.trim() } } : {}),
      },
    };
    const { dataset } = await gateway.request<EvalDatasetCaseUpsertResult>(
      Methods.EVAL_DATASET_CASE_UPSERT,
      params,
    );
    return dataset.datasetId;
  }
  private field(
    label: string,
    value: string,
    set: (value: string) => void,
    options: { placeholder?: string; testId?: string } = {},
  ) {
    return html`<label
      >${label}
      <input
        data-testid=${options.testId ?? nothing}
        placeholder=${options.placeholder ?? ''}
        .value=${value}
        @input=${(event: InputEvent) => set((event.target as HTMLInputElement).value)}
    /></label>`;
  }
  private datasetFields() {
    return html`${this.field('Name', this.label, (value) => (this.label = value), {
        testId: 'eval-dataset-name',
      })}
      ${this.field('Description', this.description, (value) => (this.description = value))}
      <div class="wide field">
        <span>Project</span>
        ${this.projects.length
          ? renderChoiceButtons({
              options: this.projects,
              value: this.project || this.projects[0],
              ariaLabel: 'Project',
              testId: 'eval-dataset-project',
              onSelect: (project) => (this.project = project),
            })
          : html`<p>No project is loaded from this gateway yet.</p>`}
      </div>`;
  }
  private caseFields() {
    const source = SOURCE_FIELDS[this.kind];
    return html`<div class="wide field">
        <span>Source</span>
        ${renderChoiceButtons({
          options: ['merged-pr', 'prior-run', 'git-ref'] as const,
          value: this.kind,
          labels: {
            'merged-pr': 'Merged PR',
            'prior-run': 'Prior run',
            'git-ref': 'Pinned git ref',
          },
          ariaLabel: 'Source',
          keys: true,
          onSelect: (kind) => (this.kind = kind),
        })}
      </div>
      ${this.field(source.label, this.ref, (value) => (this.ref = value), {
        placeholder: source.placeholder,
        testId: 'eval-case-ref',
      })}
      ${this.kind === 'git-ref'
        ? this.field('Repository', this.repository, (value) => (this.repository = value), {
            placeholder: 'owner/repo',
          })
        : nothing}
      ${renderReviewFields(
        this.profile,
        this.range,
        (patch) => (this.range = { ...this.range, ...patch }),
      )}
      ${this.kind === 'prior-run' || this.profile === 'review'
        ? nothing
        : this.field('Base commit', this.baseSha, (value) => (this.baseSha = value), {
            placeholder:
              this.kind === 'git-ref'
                ? 'Full commit id the worker starts from'
                : 'Full commit id, for the native build check',
            testId: 'eval-case-base',
          })}
      ${this.field('Label', this.label, (value) => (this.label = value))}
      ${this.field('Split', this.split, (value) => (this.split = value), {
        placeholder: 'dev, holdout…',
      })}
      <div class="wide field">
        <span>Task profile</span>
        ${renderTaskProfileChoice(this.profile, (profile) => (this.profile = profile), ['proof'])}
        <p>
          A stored proof case needs a frozen QA plan, so import it from the CLI, or add a proof case
          to one plan under Launch.
        </p>
      </div>
      <label class="wide"
        >Ticket problem
        <textarea
          rows="4"
          data-testid="eval-case-problem"
          .value=${this.problem}
          @input=${(event: InputEvent) =>
            (this.problem = (event.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>`;
  }
  override render() {
    return html`<form class="eval-panel" @submit=${this.submit}>
      <div class="eval-form-grid">${this.datasetId ? this.caseFields() : this.datasetFields()}</div>
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
      <div class="wizard-foot">
        <button
          type="button"
          class="eval-button"
          @click=${() => this.dispatchEvent(new CustomEvent('eval-dataset-cancel'))}
        >
          Cancel
        </button>
        <button class="eval-button primary" data-testid="eval-dataset-save" ?disabled=${this.busy}>
          ${this.busy ? 'Saving…' : this.datasetId ? 'Add case' : 'Create dataset'}
        </button>
      </div>
    </form>`;
  }
  static override styles = [
    datasetStyles,
    evalWizardStyles,
    css`
      .field > span {
        font-size: 12px;
      }
      .wizard-foot {
        margin-top: 12px;
      }
    `,
  ];
}
