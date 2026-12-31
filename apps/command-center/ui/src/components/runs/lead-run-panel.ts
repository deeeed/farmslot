// ADR-088: a lead-driven run in its detail page: whose turn it is, what changed, and how it ended.
import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type DropListResult,
  type GitDiffResult,
  isTerminalRunStatus,
  leadDrivenState,
  Methods,
  type Run,
  type RunLeadReview,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { formatDuration } from '@farmslot/protocol/format';
import { splitUnifiedDiff } from '@farmslot/protocol/unified-diff';

import '../diff-viewer/diff-review.js';

import { fetchRunArtifactBytes } from '../../content-prefetch.js';
import { colors, radii, spacing } from '../../styles/theme-tokens.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';
import { runArtifactUrl } from '../workspace/workspace-artifacts.js';

import { type LeadRunView, leadRunView } from './lead-run-model.js';

const shortSha = (sha: string) => sha.slice(0, 8);

@customElement('lead-run-panel')
export class LeadRunPanel extends LitElement {
  static override styles = css`
    :host {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      box-sizing: border-box;
      gap: ${unsafeCSS(spacing.md)};
      margin: ${unsafeCSS(spacing.md)} 0;
      padding: ${unsafeCSS(spacing.lg)};
      border: 1px solid ${unsafeCSS(colors.borderControl)};
      border-radius: ${unsafeCSS(radii.md)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 13px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.xl)};
    }
    .muted {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .lead {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    h4 {
      margin: 0;
      font-size: 12px;
    }
    ul {
      margin: 0;
      padding-left: 18px;
    }
    a {
      color: ${unsafeCSS(colors.accentHover)};
    }
    details {
      min-width: 0;
    }
    summary {
      cursor: pointer;
      padding: ${unsafeCSS(spacing.sm)} 0;
    }
    .add {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .del {
      color: ${unsafeCSS(colors.textDanger)};
    }
    .file {
      max-width: 100%;
      overflow-x: auto;
    }
  `;

  @property({ attribute: false }) run?: Run;
  @state() private openFiles: ReadonlySet<string> = new Set();
  @state() private savedDiff?: { runId: string; path: string; text?: string; error?: string };
  @state() private now = Date.now();

  private readonly liveDiff = new ResourceQueryController<GitDiffResult>(this, () =>
    this.requestUpdate(),
  );
  private readonly drops = new ResourceQueryController<DropListResult>(this, () =>
    this.requestUpdate(),
  );
  private readonly testFilter = new DiffTestFilterController(this);
  private clock?: ReturnType<typeof setInterval>;
  private readTurn?: string;

  override connectedCallback(): void {
    super.connectedCallback();
    this.clock = setInterval(() => (this.now = Date.now()), 30_000);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.clock);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const run = this.run;
    if (!changed.has('run') || !run) return;
    const lead = leadDrivenState(run);
    const before = changed.get('run');
    if (before && before.id !== run.id) this.openFiles = new Set();
    this.now = Date.now();
    this.drops.setQuery(resourceQuery<DropListResult>(Methods.DROP_LIST, {}));
    const base = run.worktreeHeadAtDispatch;
    const open = !isTerminalRunStatus(run.status) && !lead?.close;
    this.liveDiff.setQuery(
      open && run.slotId && base
        ? resourceQuery<GitDiffResult>(Methods.GIT_DIFF, {
            slotId: run.slotId,
            runId: run.id,
            base,
            target: 'worktree',
            includeUntracked: true,
          })
        : undefined,
    );
    // The files moved during the turn that just ended.
    const turn = `${run.id}:${lead?.turnCount ?? 0}`;
    if (this.readTurn !== undefined && this.readTurn !== turn && open) void this.liveDiff.retry();
    this.readTurn = turn;
    const saved = lead?.close?.finalDiffPath;
    const shown = this.savedDiff;
    if (shown && shown.runId !== run.id) this.savedDiff = undefined;
    if (saved && (shown?.runId !== run.id || shown.path !== saved))
      void this.readSavedDiff(run.id, saved);
  }

  private async readSavedDiff(runId: string, path: string): Promise<void> {
    this.savedDiff = { runId, path };
    let read: { text?: string; error?: string };
    try {
      read = { text: new TextDecoder().decode(await fetchRunArtifactBytes({ runId, path })) };
    } catch (error) {
      read = { error: error instanceof Error ? error.message : String(error) };
    }
    if (this.run?.id === runId) this.savedDiff = { runId, path, ...read };
  }

  private toggleFile(path: string, open: boolean): void {
    const files = new Set(this.openFiles);
    if (open) files.add(path);
    else files.delete(path);
    this.openFiles = files;
  }

  private renderDiff(view: LeadRunView) {
    const live = this.liveDiff.state.data?.diff;
    const text = view.close ? this.savedDiff?.text : live;
    const failure = view.close ? this.savedDiff?.error : readFailureText(this.liveDiff);
    if (view.close && !view.close.finalDiffPath) return nothing;
    const files = text ? splitUnifiedDiff(text).files : [];
    const listed = this.testFilter.split(files);
    return html`<section data-testid="lead-run-diff">
      <div class="row">
        <h4>${view.close ? 'Final changes' : 'Changes since the start'}</h4>
        ${this.testFilter.renderControls(listed.summary)}
      </div>
      ${failure ? html`<div role="alert">Could not read the changes. ${failure}</div>` : nothing}
      ${text === undefined && !failure
        ? html`<div class="muted">Reading the changes…</div>`
        : nothing}
      ${text !== undefined && !files.length
        ? html`<div class="muted">No file has changed.</div>`
        : nothing}
      ${listed.visible.map(
        (file) =>
          html`<details
            ?open=${this.openFiles.has(file.path)}
            @toggle=${(event: Event) =>
              this.toggleFile(file.path, (event.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>
              ${file.path} <span class="add">+${file.additions}</span>
              <span class="del">-${file.deletions}</span>
            </summary>
            ${this.openFiles.has(file.path)
              ? html`<div class="file">
                  <diff-review .diff=${file.diff} .filename=${file.path}></diff-review>
                </div>`
              : nothing}
          </details>`,
      )}
    </section>`;
  }

  private renderPatch(runId: string, path: string | undefined, label: string) {
    if (!path) return nothing;
    return html`<li>
      <a href=${runArtifactUrl(runId, { path })} target="_blank" rel="noopener">${label}</a>
    </li>`;
  }

  private renderReview(runId: string, review: RunLeadReview) {
    const range = `${shortSha(review.baseSha)}..${shortSha(review.headSha)}`;
    const result = {
      running: 'running',
      failed: `failed: ${review.error ?? 'no reason recorded'}`,
      completed:
        review.verdict === 'approve' ? 'approved' : `${review.issueCount ?? 'some'} finding(s)`,
    }[review.status];
    return html`<li>
      ${review.runner}${review.model ? ` ${review.model}` : ''} on ${range}: ${result}
      ${review.summary ? html`<div class="muted">${review.summary}</div>` : nothing}
      ${review.artifactPath
        ? html`<a
            href=${runArtifactUrl(runId, { path: review.artifactPath })}
            target="_blank"
            rel="noopener"
            >Read the findings</a
          >`
        : nothing}
    </li>`;
  }

  override render() {
    const { run } = this;
    const view = run && leadRunView(run, this.now);
    if (!run || !view) return nothing;
    const drops = this.drops.state.data?.drops.filter((drop) => drop.runId === run.id) ?? [];
    return html`
      <div class="row" data-testid="lead-run-state">
        <strong class=${view.onLead ? 'lead' : ''}>${view.headline}</strong>
        <span data-testid="lead-run-counts"
          >${view.turns} turn${view.turns === 1 ? '' : 's'} · ${view.steers}
          steer${view.steers === 1 ? '' : 's'} · ${formatDuration(view.leadWaitMs) || '0s'} waiting
          on the lead</span
        >
        ${view.leadHref ? html`<a href=${view.leadHref}>Open the lead's chat</a>` : nothing}
      </div>
      ${view.lastInput ? html`<div class="muted">${view.lastInput}</div>` : nothing}
      ${view.close
        ? html`<ul data-testid="lead-run-close">
            ${view.closeFacts.map((fact) => html`<li>${fact}</li>`)}
            ${this.renderPatch(run.id, view.close.patchPath, 'Uncommitted files, as a patch')}
            ${this.renderPatch(
              run.id,
              view.close.stagedPatchPath,
              'Their staged versions, as a patch',
            )}
          </ul>`
        : nothing}
      ${view.reviews.length
        ? html`<section data-testid="lead-run-reviews">
            <h4>Reviews</h4>
            <ul>
              ${view.reviews.map((review) => this.renderReview(run.id, review))}
            </ul>
          </section>`
        : nothing}
      ${drops.length
        ? html`<section data-testid="lead-run-drops">
            <h4>Drops from this run</h4>
            <ul>
              ${drops.map(
                (drop) =>
                  html`<li>
                    <a href="#drops?drop=${encodeURIComponent(drop.id)}"
                      >${drop.label ?? drop.title ?? drop.text.slice(0, 80)}</a
                    >
                  </li>`,
              )}
            </ul>
          </section>`
        : nothing}
      ${this.renderDiff(view)}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'lead-run-panel': LeadRunPanel;
  }
}
