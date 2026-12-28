// The compare workbench: compared outputs under one row of tabs, for archived benchmark trials and
// for live trials of this gateway alike. The view that owns the trials reads them.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  EVAL_BENCH_FILE,
  EVAL_BENCH_TAB,
  EVAL_BENCH_TABS,
  EVAL_COMPARE_DIFF_STYLE,
  EVAL_DATASET_VIEW,
  type EvalBenchDiffFile,
  type EvalBenchTab,
  evalCompareBaseline,
  type EvalComparePatchDiff,
  type EvalCompareSubject,
  type EvalCompareWorkbench,
  withEvalCompareBaseline,
} from '@farmslot/protocol';

import '../diff-viewer/pierre-views.js';
import './eval-trial-evidence.js';

import { renderSanitizedHtml, type SafeHtml, sanitizeHtml } from '../../utils/safe-html.js';
import { ViewStateController } from '../../utils/view-state.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

import {
  EVAL_COMPARISON_CSS,
  exportEvalComparisonHtml,
  renderEvalComparisonBody,
  renderPatchDiff,
  renderProofCards,
  renderReviews,
} from './eval-comparison-html.js';

const TAB_LABELS: Record<EvalBenchTab, string> = {
  scorecard: 'Scorecard',
  patches: 'Diffs',
  evidence: 'Evidence',
  files: 'Files',
  findings: 'Findings',
  drift: 'Scope',
};
/** Files whose diffs open at once; the others wait for a press. */
const OPEN_FILES = 2;

@customElement('eval-compare-workbench')
export class EvalCompareWorkbenchView extends LitElement {
  @property({ attribute: false }) data: EvalCompareWorkbench | null = null;
  /** Said instead of the comparison, or above one that is still being completed. */
  @property() notice = '';
  /** True while the patches are still compared, so a report would miss their differences. */
  @property({ type: Boolean }) comparing = false;
  /** The controls that choose which trials are compared. */
  @property({ attribute: false }) choices: unknown = nothing;
  @property({ attribute: false }) refresh: () => void = () => {};
  /** Runs this gateway can still show the captures of. */
  @property({ attribute: false }) readable: ReadonlySet<string> = new Set();
  private readonly view = new ViewStateController(this).state;
  private readonly testFilter = new DiffTestFilterController(this);
  /** Sanitized HTML by what it was made from: a workbench renders on every run event. */
  private readonly rendered = new WeakMap<object, Map<string, SafeHtml>>();

  private safe(source: object, key: string, make: () => string) {
    const held = this.rendered.get(source) ?? new Map<string, SafeHtml>();
    this.rendered.set(source, held);
    const known = held.get(key) ?? sanitizeHtml(make());
    held.set(key, known);
    return renderSanitizedHtml(known);
  }

  private based?: { from: EvalCompareWorkbench; id: string; data: EvalCompareWorkbench };
  /** The same object while nothing changed, so what was rendered from it is kept. */
  private comparison(): EvalCompareWorkbench | null {
    if (!this.data) return null;
    const id = this.view.get(EVAL_DATASET_VIEW.baseline);
    if (this.based?.from !== this.data || this.based.id !== id)
      this.based = { from: this.data, id, data: withEvalCompareBaseline(this.data, id) };
    return this.based.data;
  }

  private download(data: EvalCompareWorkbench): void {
    const blob = new Blob([exportEvalComparisonHtml(data)], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `eval-${data.title.replace(/[^a-z0-9._-]+/gi, '-')}-comparison.html`;
    anchor.click();
    // The browser must consume the URL before it is released.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private baselineChoice(data: EvalCompareWorkbench) {
    const base = evalCompareBaseline(data);
    return html`<label
      >Baseline<select
        data-testid="eval-compare-baseline"
        @change=${(event: Event) => {
          if (event.target instanceof HTMLSelectElement)
            this.view.set(EVAL_DATASET_VIEW.baseline, event.target.value);
        }}
      >
        ${data.subjects.map(
          ({ id, label, arm }) =>
            html`<option value=${id} .selected=${id === base.id}>
              ${[label, arm].filter(Boolean).join(' · ')}
            </option>`,
        )}
      </select></label
    >`;
  }

  private tabs(current: EvalBenchTab) {
    return html`<nav class="tabs" aria-label="Comparison">
      ${EVAL_BENCH_TABS.map(
        (tab) =>
          html`<button
            data-testid=${`eval-compare-tab-${tab}`}
            aria-pressed=${tab === current}
            @click=${() => this.view.set(EVAL_BENCH_TAB, tab)}
          >
            ${TAB_LABELS[tab]}
          </button>`,
      )}
    </nav>`;
  }

  private diffControls(files: readonly string[], file: string) {
    const style = this.view.get(EVAL_COMPARE_DIFF_STYLE);
    return html`<div class="choices">
      <label
        >File<select
          data-testid="eval-compare-file"
          @change=${(event: Event) => {
            if (event.target instanceof HTMLSelectElement)
              this.view.set(EVAL_BENCH_FILE, event.target.value);
          }}
        >
          <option value="" .selected=${!file}>All ${files.length} files</option>
          ${files.map(
            (path) => html`<option value=${path} .selected=${path === file}>${path}</option>`,
          )}
        </select></label
      >
      <div class="toggle" role="group" aria-label="Diff layout">
        ${(['unified', 'split'] as const).map(
          (option) =>
            html`<button
              data-testid=${`eval-compare-diff-${option}`}
              aria-pressed=${option === style}
              @click=${() => this.view.set(EVAL_COMPARE_DIFF_STYLE, option)}
            >
              ${option === 'unified' ? 'Unified' : 'Split'}
            </button>`,
        )}
      </div>
    </div>`;
  }

  private outputDiff({ patch }: EvalCompareSubject, file: EvalBenchDiffFile | undefined) {
    if (patch.text === null) return html`<p>${patch.missingReason}</p>`;
    if (!file) return html`<p>This output does not change this file.</p>`;
    return html`<pierre-diff-view
      .filename=${file.path}
      .diff=${file.text}
      .diffStyle=${this.view.get(EVAL_COMPARE_DIFF_STYLE)}
    ></pierre-diff-view>`;
  }

  private fileDiffs(data: EvalCompareWorkbench, path: string, open: boolean) {
    const files = data.subjects.map(({ patch }) => patch.files.find((file) => file.path === path));
    return html`<details
      class="file"
      data-testid="eval-compare-file-diff"
      data-path=${path}
      ?open=${open}
      @toggle=${() => this.requestUpdate()}
    >
      <summary>
        <strong>${path}</strong>
        ${files.map((file, index) =>
          file
            ? html`<small
                >${data.subjects[index].label}
                <span class="added">+${file.additions}</span>
                <span class="removed">−${file.deletions}</span></small
              >`
            : nothing,
        )}
      </summary>
      ${this.isOpen(path, open)
        ? html`<div class="columns outputs">
            ${data.subjects.map(
              (subject, index) =>
                html`<article data-trial=${subject.id}>
                  <h4>${subject.label}</h4>
                  ${this.outputDiff(subject, files[index])}
                </article>`,
            )}
          </div>`
        : nothing}
    </details>`;
  }

  /** The element keeps what the operator opened; before its first render, the default does. */
  private isOpen(path: string, initial: boolean): boolean {
    const element = this.renderRoot.querySelector(`details[data-path="${CSS.escape(path)}"]`);
    return element instanceof HTMLDetailsElement ? element.open : initial;
  }

  private patchDiff(data: EvalCompareWorkbench, diff: EvalComparePatchDiff, file: string) {
    return html`<div data-testid="eval-diff-of-diffs" class="comparison-content">
      ${this.safe(diff, `${file}|${this.testFilter.hideTests}`, () =>
        renderPatchDiff(data, diff, file, (path) => this.testFilter.hides(path)),
      )}
    </div>`;
  }

  private diffs(data: EvalCompareWorkbench) {
    const lines = new Map<string, { path: string; additions: number; deletions: number }>();
    for (const { path, additions, deletions } of data.subjects.flatMap(
      ({ patch }) => patch.files,
    )) {
      const held = lines.get(path) ?? { path, additions: 0, deletions: 0 };
      held.additions += additions;
      held.deletions += deletions;
      lines.set(path, held);
    }
    const files = [...lines.keys()].sort();
    const file = this.view.get(EVAL_BENCH_FILE);
    // A picked file stays visible, even a test.
    const split = this.testFilter.split([...lines.values()], file);
    const shown = files.includes(file) ? [file] : split.visible.map(({ path }) => path).sort();
    return html`${this.diffControls(files, file)} ${this.testFilter.renderControls(split.summary)}
    ${data.subjects.map(({ label, patch, patchNote }) =>
      patch.missingReason || patchNote
        ? html`<p>${label}: ${patch.missingReason ?? patchNote}</p>`
        : nothing,
    )}
    ${file && !files.includes(file)
      ? html`<p role="status">No compared output changes ${file}.</p>`
      : nothing}
    ${repeat(
      shown,
      (path) => path,
      (path, index) => this.fileDiffs(data, path, index < OPEN_FILES),
    )}
    ${this.comparing ? html`<p role="status">Comparing the patches…</p>` : nothing}
    ${data.patchDiffs.map((diff) => this.patchDiff(data, diff, files.includes(file) ? file : ''))}`;
  }

  private captures({ id, kind }: EvalCompareSubject) {
    if (this.readable.has(id))
      return html`<eval-trial-evidence .runId=${id}></eval-trial-evidence>`;
    return html`<p data-testid="eval-no-captures">
      ${kind === 'archive'
        ? 'Screenshots and videos: Not captured in archive.'
        : 'This gateway no longer lists the run, so its captures cannot be read.'}
    </p>`;
  }

  private evidence(data: EvalCompareWorkbench) {
    return html`<div class="columns" data-testid="eval-compare-evidence">
      ${data.subjects
        .filter(({ kind }) => kind !== 'original')
        .map(
          (subject) =>
            html`<article data-trial=${subject.id} data-testid="eval-evidence-column">
              <h4>${subject.label} <small>${subject.arm}</small></h4>
              ${this.captures(subject)}
              <div class="comparison-content">
                <h5>Acceptance criteria</h5>
                ${this.safe(subject, 'proof', () => renderProofCards(subject))}
                <h5>Review findings</h5>
                ${this.safe(subject, 'reviews', () => renderReviews(subject))}
              </div>
            </article>`,
        )}
    </div>`;
  }

  private body(data: EvalCompareWorkbench, tab: EvalBenchTab) {
    if (tab === 'patches') return this.diffs(data);
    if (tab === 'evidence') return this.evidence(data);
    return this.safe(data, tab, () => renderEvalComparisonBody(data, tab));
  }

  override render() {
    const data = this.comparison();
    const tab = this.view.get(EVAL_BENCH_TAB);
    return html`<div class="shell" data-testid="eval-compare-workbench">
      <header>
        <h2>${data?.title ?? 'Compare outputs'}</h2>
        <div class="actions">
          <button @click=${() => this.refresh()}>Refresh</button>
          <button
            data-testid="eval-compare-export"
            ?disabled=${!data || this.comparing}
            @click=${() => {
              if (data) this.download(data);
            }}
          >
            Export HTML
          </button>
        </div>
      </header>
      <div class="choices">${this.choices}${data ? this.baselineChoice(data) : nothing}</div>
      ${this.tabs(tab)} ${this.notice ? html`<p role="status">${this.notice}</p>` : nothing}
      ${data ? this.body(data, tab) : nothing}
    </div>`;
  }

  static override styles = [
    css`
      ${unsafeCSS(EVAL_COMPARISON_CSS)}
    `,
    css`
      :host {
        display: block;
        height: 100%;
        min-width: 0;
        min-height: 0;
      }
      .shell {
        height: 100%;
        overflow: auto;
        box-sizing: border-box;
        padding: 0 12px 12px;
        color: #e0e0e8;
        background: #0a0a0f;
        font:
          13px/1.5 ui-monospace,
          SFMono-Regular,
          Menlo,
          monospace;
        overflow-wrap: anywhere;
      }
      .shell > header,
      .actions,
      .choices,
      .tabs {
        display: flex;
        flex-wrap: wrap;
        align-items: end;
        gap: 8px;
        margin: 10px 0;
      }
      .shell > header {
        align-items: center;
        justify-content: space-between;
      }
      h2,
      h4 {
        margin: 0;
        font-size: 14px;
      }
      h4 {
        margin-bottom: 8px;
      }
      p,
      small {
        color: #a9a9bd;
        font-size: 12px;
      }
      .tabs {
        position: sticky;
        top: 0;
        z-index: 5;
        margin: 0 -12px 12px;
        padding: 8px 12px;
        border-bottom: 1px solid #303046;
        background: #0a0a0f;
      }
      label {
        display: grid;
        flex: 1 1 200px;
        gap: 4px;
        min-width: 0;
        max-width: 100%;
        font-size: 12px;
      }
      select {
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
      }
      button,
      select {
        padding: 7px 10px;
        border: 1px solid #555570;
        border-radius: 4px;
        background: #16162a;
        color: #e0e0e8;
        font: inherit;
        font-size: 12px;
      }
      button {
        cursor: pointer;
      }
      button:hover:not(:disabled) {
        border-color: #a5a8ff;
      }
      button:disabled {
        border-style: dashed;
        color: #a9a9bd;
        cursor: default;
      }
      button[aria-pressed='true'] {
        border-color: #a5a8ff;
        background: #2a2a4a;
        color: #fff;
      }
      :focus-visible {
        outline: 2px solid #a5a8ff;
        outline-offset: 1px;
      }
      .toggle {
        display: flex;
        gap: 4px;
      }
      .columns {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
        gap: 12px;
      }
      .columns.outputs {
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr));
      }
      article {
        min-width: 0;
      }
      .file {
        margin: 0 0 10px;
        border: 1px solid #303046;
        border-radius: 6px;
      }
      .file > summary {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        padding: 8px 12px;
        background: #12121a;
        cursor: pointer;
      }
      .file > .columns {
        padding: 10px;
      }
      .added {
        color: #8fe3a8;
      }
      .removed {
        color: #ffb0b7;
      }
      pierre-diff-view {
        max-height: 70vh;
        border: 1px solid #303046;
      }
    `,
  ];
}
