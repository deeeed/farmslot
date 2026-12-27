import { html, nothing } from 'lit';

import type { EvalTaskProfile } from '@farmslot/protocol';

import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';

import {
  renderProofFields,
  renderReviewFields,
  renderTaskProfileChoice,
} from './eval-case-fields.js';
import type { EvalCaseCatalogItem, EvalCaseSourceKind } from './eval-suite-helpers.js';

export interface EvalCockpitManualEntryRenderOptions {
  manualProject: string;
  manualProjects: readonly string[];
  manualKind: EvalCaseSourceKind;
  manualTaskProfile: EvalTaskProfile;
  manualPrRef: string;
  manualRunId: string;
  manualPackagePath: string;
  manualGitRef: string;
  manualGitRepository: string;
  manualGitBaseSha: string;
  manualGitHeadSha: string;
  manualLabel: string;
  manualObjective: string;
  manualCriteria: string;
  manualQaProfile: string;
  setManualCriteria: (value: string) => void;
  setManualQaProfile: (value: string) => void;
  matchingPrReference: EvalCaseCatalogItem | null;
  setManualProject: (value: string) => void;
  setManualKind: (value: EvalCaseSourceKind) => void;
  setManualTaskProfile: (value: EvalTaskProfile) => void;
  setManualPrRef: (value: string) => void;
  setManualRunId: (value: string) => void;
  setManualPackagePath: (value: string) => void;
  setManualGitRef: (value: string) => void;
  setManualGitRepository: (value: string) => void;
  setManualGitBaseSha: (value: string) => void;
  setManualGitHeadSha: (value: string) => void;
  setManualLabel: (value: string) => void;
  setManualObjective: (value: string) => void;
  addManualCase: () => void;
}

function matchedReferenceLabel(matchingPrReference: EvalCaseCatalogItem | null): string {
  if (!matchingPrReference) {
    return 'If a matching Farmslot run is listed, Add will use that run instead of GitHub-only extraction.';
  }
  const sourceLabel =
    matchingPrReference.source.kind === 'prior-run' ? 'Matching run found' : 'Merged PR found';
  const runLabel = matchingPrReference.runId
    ? ` · run ${matchingPrReference.runId.slice(0, 8)}`
    : '';
  return `${sourceLabel}: ${matchingPrReference.label}${runLabel}`;
}

function renderSourceChoice(
  options: Pick<EvalCockpitManualEntryRenderOptions, 'manualKind' | 'setManualKind'>,
) {
  return renderChoiceButtons({
    options: ['merged-pr', 'prior-run', 'git-ref', 'package'] as const,
    value: options.manualKind,
    labels: {
      'merged-pr': 'Merged PR',
      'prior-run': 'Prior run',
      'git-ref': 'Pinned git ref',
      package: 'Package',
    },
    ariaLabel: 'Source',
    testId: 'eval-manual-source',
    keys: true,
    onSelect: options.setManualKind,
  });
}

/** The gateway never resolves a ref, so the operator names the commits a trial is pinned to. */
function renderPinnedRef(options: EvalCockpitManualEntryRenderOptions) {
  const field = (
    label: string,
    testId: string,
    placeholder: string,
    value: string,
    set: (value: string) => void,
  ) =>
    html`<label
      >${label}
      <input
        data-testid=${testId}
        placeholder=${placeholder}
        .value=${value}
        @input=${(event: InputEvent) => set((event.target as HTMLInputElement).value)}
    /></label>`;
  const { manualTaskProfile: profile } = options;
  const pinned = profile === 'proof' || profile === 'review';
  return html`${field(
    'Git ref',
    'eval-manual-ref',
    'Branch, tag or commit',
    options.manualGitRef,
    options.setManualGitRef,
  )}
  ${field(
    'Repository',
    'eval-manual-repository',
    'owner/repo',
    options.manualGitRepository,
    options.setManualGitRepository,
  )}
  ${field(
    'Base commit',
    'eval-manual-base',
    'Full commit id the worker starts from',
    options.manualGitBaseSha,
    options.setManualGitBaseSha,
  )}
  ${field(
    pinned ? 'Head commit' : 'Head commit, optional',
    'eval-manual-head',
    pinned
      ? `Full commit id to ${profile === 'proof' ? 'prove' : 'review'}`
      : 'Full commit id of the original work',
    options.manualGitHeadSha,
    options.setManualGitHeadSha,
  )}`;
}

/** A PR, and for a review the two commits that pin what is read of it. */
function renderPrFields(options: EvalCockpitManualEntryRenderOptions) {
  return html`
    <label
      >PR URL or ref
      <input
        placeholder="https://github.com/owner/repo/pull/123"
        .value=${options.manualPrRef}
        @input=${(event: InputEvent) => {
          options.setManualPrRef((event.target as HTMLInputElement).value);
        }}
      />
      <small
        >${options.manualTaskProfile === 'review'
          ? 'The reviewer never sees the comments or verdicts of this PR.'
          : matchedReferenceLabel(options.matchingPrReference)}</small
      >
    </label>
    ${renderReviewFields(
      options.manualTaskProfile,
      { baseCommit: options.manualGitBaseSha, headCommit: options.manualGitHeadSha },
      ({ baseCommit, headCommit }) => {
        if (baseCommit !== undefined) options.setManualGitBaseSha(baseCommit);
        if (headCommit !== undefined) options.setManualGitHeadSha(headCommit);
      },
    )}
  `;
}

export function renderEvalCockpitManualEntry(options: EvalCockpitManualEntryRenderOptions) {
  return html`
    <div class="manual-entry">
      <div>
        <div class="eval-panel-title">Add an exact case</div>
        <div class="eval-muted">
          Paste a PR URL/ref when it is faster than browsing. Before launch, Farmslot checks the
          current run catalog first and uses the matching run when one exists.
        </div>
      </div>
      <div class="eval-form-grid">
        <label
          >Project config
          <select
            .value=${options.manualProject}
            @change=${(event: Event) => {
              options.setManualProject((event.target as HTMLSelectElement).value);
            }}
          >
            ${options.manualProjects.map(
              (project) => html`<option value=${project}>${project}</option>`,
            )}
          </select>
          <small>Used only to pick the gateway project config for manual refs.</small>
        </label>
        <div class="wide field">
          <span class="field-label">Source</span>
          ${renderSourceChoice(options)}
        </div>
        <div class="wide field">
          <span class="field-label">Task profile</span>
          ${renderTaskProfileChoice(options.manualTaskProfile, options.setManualTaskProfile)}
        </div>
        ${options.manualKind === 'merged-pr' ? renderPrFields(options) : nothing}
        ${options.manualKind === 'prior-run'
          ? html`<label
              >Run id
              <input
                placeholder="run id"
                .value=${options.manualRunId}
                @input=${(event: InputEvent) => {
                  options.setManualRunId((event.target as HTMLInputElement).value);
                }}
            /></label>`
          : nothing}
        ${options.manualKind === 'package'
          ? html`<label
              >Package path
              <input
                placeholder="/path/reference.result-package.json"
                .value=${options.manualPackagePath}
                @input=${(event: InputEvent) => {
                  options.setManualPackagePath((event.target as HTMLInputElement).value);
                }}
            /></label>`
          : nothing}
        ${options.manualKind === 'git-ref' ? renderPinnedRef(options) : nothing}
        <label
          >Label
          <input
            placeholder="optional case label"
            .value=${options.manualLabel}
            @input=${(event: InputEvent) => {
              options.setManualLabel((event.target as HTMLInputElement).value);
            }}
        /></label>
        <label class="wide"
          >Ticket problem
          <textarea
            rows="3"
            data-testid="eval-manual-problem"
            placeholder="What the worker has to solve"
            .value=${options.manualObjective}
            @input=${(event: InputEvent) => {
              options.setManualObjective((event.target as HTMLTextAreaElement).value);
            }}
          ></textarea>
        </label>
        ${renderProofFields(
          options.manualTaskProfile,
          options.manualCriteria,
          options.manualQaProfile,
          {
            criteria: options.setManualCriteria,
            qaProfile: options.setManualQaProfile,
          },
        )}
      </div>
      <button
        class="eval-button primary"
        data-testid="eval-manual-add"
        @click=${() => options.addManualCase()}
      >
        ${options.matchingPrReference ? 'Add matched case' : 'Add case'}
      </button>
    </div>
  `;
}
