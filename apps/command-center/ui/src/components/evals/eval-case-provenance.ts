// Where a stored case comes from: its pull request, ticket and commits, and the form that edits
// them. Operator-only: none of it is part of the launch request or of anything a worker reads.
import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  evalCaseProvenanceProblem,
  evalCaseProvenanceView,
  type EvalCaseReference,
  type EvalDatasetCase,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetGetResult,
  Methods,
  withEvalCaseProvenance,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { datasetStyles } from './eval-dataset-styles.js';
import { evalStoredCaseFields } from './eval-import-model.js';

const FIELDS = [
  ['jiraKey', 'Jira key', 'TEAM-123'],
  ['jiraUrl', 'Jira URL', 'https://…/browse/TEAM-123'],
  ['prUrl', 'PR URL', 'https://github.com/owner/repo/pull/123'],
  ['baseSha', 'Base commit', 'Full commit id'],
  ['mergeCommitSha', 'Merge commit', 'Full commit id'],
  ['mergedAt', 'Merged at', '2026-01-31'],
  ['domain', 'Domain', 'checkout'],
  ['split', 'Split', 'dev, holdout…'],
  ['cohort', 'Cohort', 'wave-1'],
] as const;

@customElement('eval-case-provenance')
export class EvalCaseProvenance extends LitElement {
  @property() datasetId = '';
  @property({ attribute: false }) entry!: EvalDatasetCase;
  @property({ attribute: false }) reference?: EvalCaseReference;
  /** What was typed, by key; null while the form is closed. */
  @state() private draft: Record<string, string> | null = null;
  @state() private busy = false;
  @state() private error = '';

  private async save(event: Event) {
    event.preventDefault();
    if (this.busy || !this.draft) return;
    const draft = {
      ...this.draft,
      ...(this.draft.jiraKey ? { jiraKey: this.draft.jiraKey.toUpperCase() } : {}),
    };
    this.error = evalCaseProvenanceProblem(withEvalCaseProvenance({}, draft)) ?? '';
    if (this.error) return;
    this.busy = true;
    try {
      const { datasetId } = this;
      const { caseId } = this.entry;
      // An upsert replaces the metadata whole, and the page may show a saved copy of the case.
      const { cases } = await gateway.request<EvalDatasetGetResult>(Methods.EVAL_DATASET_GET, {
        datasetId,
      });
      const current = cases.find((entry) => entry.caseId === caseId);
      if (!current) throw new Error('This case is no longer in the dataset.');
      const params: EvalDatasetCaseUpsertParams = {
        datasetId,
        case: {
          ...evalStoredCaseFields(current),
          metadata: withEvalCaseProvenance(current.metadata, draft),
        },
      };
      await gateway.request<EvalDatasetCaseUpsertResult>(Methods.EVAL_DATASET_CASE_UPSERT, params);
      this.draft = null;
      this.dispatchEvent(new CustomEvent('eval-case-saved'));
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }
  private form(draft: Record<string, string>) {
    const { metadata } = this.entry;
    return html`<form class="eval-panel" data-testid="eval-provenance-form" @submit=${this.save}>
      <p>Only operators see this. It never reaches a worker or its prompt.</p>
      <div class="fields">
        ${FIELDS.map(
          ([key, label, placeholder]) =>
            html`<label
              >${label}
              <input
                data-testid=${`eval-provenance-${key}`}
                placeholder=${placeholder}
                .value=${draft[key] ?? String(metadata?.[key] ?? '')}
                @input=${(event: InputEvent) => {
                  this.draft = { ...draft, [key]: (event.target as HTMLInputElement).value };
                  this.error = '';
                }}
            /></label>`,
        )}
      </div>
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
      <div class="bar">
        <button
          class="eval-button primary"
          data-testid="eval-provenance-save"
          ?disabled=${this.busy}
        >
          ${this.busy ? 'Saving…' : 'Save provenance'}
        </button>
        <button type="button" class="eval-button" @click=${() => this.toggle(false)}>Cancel</button>
      </div>
    </form>`;
  }
  private toggle(open: boolean) {
    this.error = '';
    this.draft = open ? {} : null;
  }
  override render() {
    const { links, badges } = evalCaseProvenanceView(this.entry, this.reference);
    return html`<div class="bar" data-testid="eval-provenance">
        ${links.map(({ id, label, value, detail, url }) =>
          url
            ? html`<a
                class="fact"
                data-testid=${`eval-provenance-link-${id}`}
                href=${url}
                title=${detail}
                target="_blank"
                rel="noopener noreferrer"
                ><small>${label}</small>${value} ↗</a
              >`
            : html`<span class="fact" title=${detail}><small>${label}</small>${value}</span>`,
        )}
        ${badges.map(
          ({ id, label, value }) =>
            html`<span class="fact" data-testid=${`eval-provenance-badge-${id}`}
              ><small>${label}</small>${value}</span
            >`,
        )}
        ${links.length || badges.length ? nothing : html`<span>No provenance recorded.</span>`}
        <button
          class="eval-button"
          data-testid="eval-provenance-edit"
          aria-expanded=${this.draft !== null}
          @click=${() => this.toggle(this.draft === null)}
        >
          ${links.some(({ id }) => id === 'jira') ? 'Edit provenance' : 'Add Jira or provenance'}
        </button>
      </div>
      ${this.draft ? this.form(this.draft) : nothing}`;
  }
  static override styles = [
    datasetStyles,
    css`
      :host {
        display: block;
        margin: 8px 0;
      }
      .fact {
        display: inline-flex;
        align-items: baseline;
        gap: 5px;
        border: 1px solid currentColor;
        border-radius: 4px;
        padding: 3px 7px;
        font-size: 12px;
        text-decoration: none;
      }
      .fact small {
        margin: 0;
        font-size: 11px;
      }
      form {
        margin-top: 8px;
      }
      .fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
        gap: 8px;
        margin: 8px 0;
      }
      .fields label {
        display: grid;
        gap: 4px;
        min-width: 0;
      }
      .fields input {
        box-sizing: border-box;
        width: 100%;
        min-width: 0;
      }
    `,
  ];
}
