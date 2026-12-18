import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';
import { Directive, directive, type Part, PartType } from 'lit/directive.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { highlightGeneration } from '../../utils/code-highlight.js';
import { renderChatMarkdown } from '../../utils/markdown.js';

export type MarkdownDocumentView = 'rendered' | 'raw';

const COPIED_MS = 1200;

/** Typography for a whole markdown document (drops, workspace files) rendered by `renderChatMarkdown`. */
export const markdownDocumentStyles = css`
  .md-doc {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .md-doc-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    padding: 8px 16px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .md-doc-toggle {
    display: inline-flex;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    overflow: hidden;
  }
  .md-doc-toggle button {
    appearance: none;
    border: 0;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    padding: 4px 10px;
    cursor: pointer;
  }
  .md-doc-toggle button[aria-pressed='true'] {
    background: ${unsafeCSS(colors.accent)};
    color: #0b0e14;
  }
  .md-doc-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 20px 28px 40px;
  }
  .md-doc-body[hidden] {
    display: none;
  }
  .md-doc-rendered {
    max-width: 880px;
    font-family: system-ui, sans-serif;
    font-size: 14px;
    line-height: 1.6;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }
  .md-doc-rendered > :first-child {
    margin-top: 0;
  }
  .md-doc-rendered h1,
  .md-doc-rendered h2,
  .md-doc-rendered h3,
  .md-doc-rendered h4 {
    margin: 1.4em 0 0.5em;
    line-height: 1.25;
  }
  .md-doc-rendered h1 {
    font-size: 1.7em;
    padding-bottom: 0.3em;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .md-doc-rendered h2 {
    font-size: 1.35em;
    padding-bottom: 0.25em;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .md-doc-rendered h3 {
    font-size: 1.15em;
  }
  .md-doc-rendered p,
  .md-doc-rendered ul,
  .md-doc-rendered ol,
  .md-doc-rendered blockquote,
  .md-doc-rendered table {
    margin: 0 0 0.9em;
  }
  .md-doc-rendered ul,
  .md-doc-rendered ol {
    padding-left: 1.6em;
  }
  .md-doc-rendered li + li {
    margin-top: 0.25em;
  }
  .md-doc-rendered a {
    color: ${unsafeCSS(colors.accentHover)};
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .md-doc-rendered blockquote {
    padding: 0 1em;
    color: ${unsafeCSS(colors.textSecondary)};
    border-left: 3px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .md-doc-rendered hr {
    border: 0;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    margin: 1.5em 0;
  }
  .md-doc-rendered code {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 0.9em;
    background: ${unsafeCSS(colors.bgSidebar)};
    padding: 1px 4px;
    border-radius: 3px;
  }
  .md-doc-rendered pre {
    margin: 0;
    padding: ${unsafeCSS(spacing.md)};
    overflow-x: auto;
    background: transparent !important;
  }
  .md-doc-rendered pre code {
    background: none;
    padding: 0;
  }
  .md-doc-rendered .cm-code {
    margin: 0 0 0.9em;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSidebar)};
    overflow: hidden;
  }
  .md-doc-rendered .cm-code[data-wrap='true'] pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .md-doc-rendered .cm-code-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 4px 0 ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    user-select: none;
  }
  .md-doc-rendered .cm-code-actions {
    display: flex;
    gap: 4px;
  }
  .md-doc-rendered .cm-code-actions button {
    font: inherit;
    color: ${unsafeCSS(colors.textMuted)};
    background: transparent;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 1px 6px;
    cursor: pointer;
  }
  .md-doc-rendered .cm-code-actions button:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.bgCardHover)};
  }
  .md-doc-rendered .cm-code-actions button[aria-pressed='true'] {
    color: ${unsafeCSS(colors.accent)};
  }
  .md-doc-rendered table {
    border-collapse: collapse;
    display: block;
    overflow-x: auto;
  }
  .md-doc-rendered th,
  .md-doc-rendered td {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    padding: 4px 10px;
  }
  .md-doc-rendered th {
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .md-doc-raw {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 13px;
    line-height: 1.55;
  }
`;

export interface MarkdownCodeBlockElement {
  setAttribute(name: string, value: string): void;
  querySelector(selector: string): { setAttribute(name: string, value: string): void } | null;
}

export interface MarkdownWrapContainer {
  querySelectorAll(selector: string): Iterable<MarkdownCodeBlockElement>;
}

const wrapStateByContainer = new WeakMap<
  MarkdownWrapContainer,
  { markdown: string; unwrapped: Set<number> }
>();

/** Records a reader's Wrap toggle for the `index`-th `.cm-code` block in `container`. */
export function recordMarkdownCodeWrap(
  container: MarkdownWrapContainer,
  index: number,
  wrapped: boolean,
): void {
  const state = wrapStateByContainer.get(container);
  if (!state || index < 0) return;
  if (wrapped) state.unwrapped.delete(index);
  else state.unwrapped.add(index);
}

/**
 * Syncs per-block Wrap state for a rendered markdown container: resets when `markdown` changes,
 * otherwise re-applies reader-unwrapped blocks after `.innerHTML` refreshes (e.g. when a syntax
 * highlighter grammar finishes loading).
 */
export function applyPreservedMarkdownWrap(
  container: MarkdownWrapContainer,
  markdown: string,
): void {
  const existing = wrapStateByContainer.get(container);
  if (!existing || existing.markdown !== markdown) {
    wrapStateByContainer.set(container, { markdown, unwrapped: new Set() });
    return;
  }
  if (!existing.unwrapped.size) return;
  let index = 0;
  for (const block of container.querySelectorAll('.cm-code')) {
    if (existing.unwrapped.has(index)) {
      block.setAttribute('data-wrap', 'false');
      block.querySelector('[data-code-action="wrap"]')?.setAttribute('aria-pressed', 'false');
    }
    index++;
  }
}

class PreserveMarkdownWrap extends Directive {
  render(_markdown: string) {
    return nothing;
  }
  update(part: Part, [markdown]: [string]) {
    if (part.type === PartType.ELEMENT) applyPreservedMarkdownWrap(part.element, markdown);
    return nothing;
  }
}
const preserveMarkdownWrap = directive(PreserveMarkdownWrap);

/**
 * Code block buttons (`data-code-action`) live in rendered markdown, so one delegated listener
 * serves them: `wrap` flips the block's `data-wrap`, `copy` writes the block's code.
 */
export function onMarkdownDocumentClick(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  const action = target?.closest<HTMLButtonElement>('[data-code-action]');
  const block = action?.closest<HTMLElement>('.cm-code');
  if (!action || !block) return;
  if (action.dataset.codeAction === 'wrap') {
    const wrap = block.dataset.wrap !== 'true';
    block.dataset.wrap = String(wrap);
    action.setAttribute('aria-pressed', String(wrap));
    const container = block.closest('.md-doc-rendered');
    if (container) {
      const index = [...container.querySelectorAll('.cm-code')].indexOf(block);
      recordMarkdownCodeWrap(container, index, wrap);
    }
    return;
  }
  if (action.dataset.codeAction !== 'copy') return;
  const code = block.querySelector('pre')?.textContent ?? '';
  void copyTextToClipboard(code).then(
    () => {
      action.textContent = 'Copied';
      window.setTimeout(() => (action.textContent = 'Copy'), COPIED_MS);
    },
    // Neither clipboard path copied; the button keeps its label instead of claiming success.
    () => undefined,
  );
}

// One document is shown at a time; re-renders of the same text reuse its sanitized HTML
// until another syntax-highlighter grammar finishes loading.
let lastRendered: { markdown: string; generation: number; html: string } | undefined;

function renderedHtml(markdown: string): string {
  const generation = highlightGeneration();
  if (lastRendered?.markdown !== markdown || lastRendered.generation !== generation)
    lastRendered = { markdown, generation, html: renderChatMarkdown(markdown) };
  return lastRendered.html;
}

export interface MarkdownDocumentBodyOptions {
  markdown: string;
  testId: string;
  hidden?: boolean;
}

/**
 * Rendered markdown document body (`renderChatMarkdown` + delegated code-block Wrap/Copy).
 * Pair with `markdownDocumentStyles` on the host element.
 */
export function renderMarkdownDocumentBody(options: MarkdownDocumentBodyOptions): TemplateResult {
  return html`<div
    class="md-doc-body md-doc-rendered"
    data-testid="${options.testId}"
    ?hidden=${options.hidden ?? false}
    @click=${onMarkdownDocumentClick}
    .innerHTML=${renderedHtml(options.markdown)}
    ${preserveMarkdownWrap(options.markdown)}
  ></div>`;
}

export interface MarkdownDocumentOptions {
  markdown: string;
  view: MarkdownDocumentView;
  onViewChange: (view: MarkdownDocumentView) => void;
  /** Prefix for `data-testid`s: `<prefix>-markdown-rendered|raw` (toggle), `<prefix>-markdown-rendered-body|raw-body`. */
  testIdPrefix: string;
  /** Extra buttons shown next to the Rendered/Raw toggle. */
  actions?: TemplateResult;
}

/**
 * A markdown document with a Rendered/Raw toggle; Rendered is sanitized `renderChatMarkdown`.
 * Both views stay mounted and the hidden one is `hidden`, so per-block state the reader set in
 * the rendered DOM (code wrap) survives a trip through Raw.
 */
export function renderMarkdownDocument(options: MarkdownDocumentOptions): TemplateResult {
  const { markdown, view, onViewChange, testIdPrefix } = options;
  return html`<div class="md-doc">
    <div class="md-doc-bar">
      <div class="md-doc-toggle" role="group" aria-label="Markdown view mode">
        ${(['rendered', 'raw'] as const).map(
          (mode) =>
            html`<button
              type="button"
              aria-pressed=${view === mode}
              data-testid="${testIdPrefix}-markdown-${mode}"
              @click=${() => onViewChange(mode)}
            >
              ${mode === 'rendered' ? 'Rendered' : 'Raw'}
            </button>`,
        )}
      </div>
      ${options.actions ?? nothing}
    </div>
    ${renderMarkdownDocumentBody({
      markdown,
      testId: `${testIdPrefix}-markdown-rendered-body`,
      hidden: view !== 'rendered',
    })}
    <div
      class="md-doc-body"
      data-testid="${testIdPrefix}-markdown-raw-body"
      ?hidden=${view !== 'raw'}
    >
      <pre class="md-doc-raw">${markdown}</pre>
    </div>
  </div>`;
}
