// A fenced `mermaid` block in a chat message, drawn as a diagram. Chat markdown renders the block as
// <cm-mermaid-diagram> around its escaped source; this element reads the source on mount and only
// then imports mermaid, so a page with no diagram never fetches it. A block whose fence has not
// closed yet (still streaming) and a block mermaid rejects stay as source, with a short status.
import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { putCapped } from '../../utils/markdown.js';
import { renderSanitizedHtml, type SafeHtml, sanitizeHtml } from '../../utils/safe-html.js';

import { openMermaidDialog } from './mermaid-dialog.js';
import * as guard from './mermaid-guard.js';
import { mermaidCss } from './mermaid-styles.js';

type Mermaid = (typeof import('mermaid'))['default'];
type Outcome = { svg: SafeHtml } | { error: string };

const COPIED_MS = 1200;
const OUTCOME_LIMIT = 100;
const LOCKED_KEYS = ['theme', 'themeCSS', 'themeVariables', 'darkMode', 'fontFamily', 'htmlLabels'];

let mermaid: Promise<Mermaid> | undefined;
/** Rendered diagrams by source: a streamed message re-creates its blocks on every delta. */
const outcomes = new Map<string, Promise<Outcome>>();
let renders = 0;

function loadMermaid(): Promise<Mermaid> {
  if (mermaid) return mermaid;
  const loading = import('mermaid').then(({ default: api }) => {
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      // An init directive or front matter in the source may not loosen these.
      secure: [...(api.mermaidAPI.getConfig().secure ?? []), ...LOCKED_KEYS],
      theme: 'dark',
      htmlLabels: false,
      fontFamily: fonts.mono,
      themeVariables: {
        darkMode: true,
        background: colors.bgSidebar,
        mainBkg: colors.bgCard,
        primaryColor: colors.bgCard,
        primaryTextColor: colors.textPrimary,
        primaryBorderColor: colors.accent,
        secondaryColor: colors.bgCardHover,
        tertiaryColor: colors.bgSurface,
        lineColor: colors.textSecondary,
        textColor: colors.textPrimary,
        fontFamily: fonts.mono,
        fontSize: '12px',
      },
    });
    return api;
  });
  // A failed chunk load is forgotten, so the next diagram that mounts imports again. Attached once,
  // when this attempt starts, and it clears only this attempt, never a later retry.
  loading.catch(() => {
    if (mermaid === loading) mermaid = undefined;
  });
  mermaid = loading;
  return loading;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs `task` after every task queued before it. Mermaid keeps one database per diagram type (C4
 * shares one across renders), so a parse must not interleave with another block's render.
 */
export function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  // The queue only orders tasks: each caller still gets its own task's rejection from `run`.
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

type ViewState = { view: 'diagram' | 'source'; wrap: boolean };
/** The reader's Diagram/Source and Wrap choice by source: a streamed message re-creates blocks. */
const viewStates = new Map<string, ViewState>();
export const viewStateFor = (source: string) => viewStates.get(source);
export const rememberViewState = (source: string, state: ViewState) =>
  putCapped(viewStates, source, state, OUTCOME_LIMIT);

export async function draw(source: string): Promise<Outcome> {
  // Checked before mermaid loads: rendering such a source fetches before anything sanitizes it.
  if (guard.mermaidLoadsResources(source)) return { error: guard.EXTERNAL_RESOURCES_ERROR };
  const api = await loadMermaid();
  // Mermaid only applies its size limit in render: check it before parsing too.
  const limit = api.mermaidAPI.getConfig().maxTextSize ?? 50_000;
  if (source.length > limit)
    return { error: `Mermaid diagram is too large: ${source.length} of ${limit} characters` };
  return serialized(() => parseAndRender(api, source));
}

async function parseAndRender(api: Mermaid, source: string): Promise<Outcome> {
  // Invalid syntax is expected from a model: it shows as the block's status, not as a throw. Bad
  // front matter throws synchronously, so the call itself sits inside the try.
  try {
    const diagram = await api.mermaidAPI.getDiagramFromText(source);
    // Parsed, not drawn: shapes, actors and styles as mermaid read them, before any fetch.
    if (guard.diagramLoadsResources(diagram)) return { error: guard.EXTERNAL_RESOURCES_ERROR };
  } catch (error) {
    return { error: message(error) };
  }
  const id = `cm-mermaid-${++renders}`;
  try {
    const { svg } = await api.render(id, source);
    // securityLevel 'strict' already escapes labels; DOMPurify drops anything else active. Its SVG
    // allowlist keeps <image> and <feImage>, which load their href: a diagram never needs one.
    return { svg: sanitizeHtml(svg, { forbidTags: ['image', 'feimage'] }) };
  } catch (error) {
    // A diagram that parses can still fail to lay out; mermaid leaves its scratch node behind.
    document.getElementById(`d${id}`)?.remove();
    return { error: message(error) };
  }
}

function outcomeFor(source: string): Promise<Outcome> {
  let outcome = outcomes.get(source);
  if (outcome) return outcome;
  outcome = draw(source);
  // A failed chunk load is not cached, so the next mount tries again.
  outcome.catch(() => outcomes.delete(source));
  putCapped(outcomes, source, outcome, OUTCOME_LIMIT);
  return outcome;
}

/** Built on first connection: node tests import this module without a CSSOM. */
let sheet: CSSStyleSheet | undefined;

function adoptStyles(root: Node) {
  if (!(root instanceof Document || root instanceof ShadowRoot)) return;
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(mermaidCss);
  }
  if (!root.adoptedStyleSheets.includes(sheet))
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
}

@customElement('cm-mermaid-diagram')
export class MermaidDiagramElement extends LitElement {
  /** Read once from the markdown's escaped source; the element owns its children after that. */
  private source = '';
  @state() private status: 'streaming' | 'rendering' | 'rendered' | 'error' = 'rendering';
  @state() private view: 'diagram' | 'source' = 'diagram';
  @state() private svg = '' as SafeHtml;
  @state() private error = '';
  /** Source lines wrap, as in a chat code block, until the reader turns it off. */
  @state() private wrap = true;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    if (!this.hasUpdated) {
      this.source = this.querySelector('code')?.textContent ?? '';
      this.replaceChildren();
      const saved = viewStateFor(this.source);
      if (saved) ({ view: this.view, wrap: this.wrap } = saved);
      if (this.dataset.complete === 'false') this.status = 'streaming';
      else void this.draw();
    }
    super.connectedCallback();
    adoptStyles(this.getRootNode());
    // The expand dialog lives on the document, outside any shadow root that holds the message.
    adoptStyles(document);
  }

  private async draw() {
    const outcome = await outcomeFor(this.source).catch((error: unknown) => ({
      error: `Could not load the diagram renderer: ${message(error)}`,
    }));
    if ('svg' in outcome) {
      this.svg = outcome.svg;
      this.status = 'rendered';
    } else {
      this.error = outcome.error;
      this.status = 'error';
    }
  }

  private copy(button: HTMLButtonElement) {
    void copyTextToClipboard(this.source).then(
      () => this.flash(button, 'Copied'),
      (error: unknown) => {
        // Clipboard access can be refused (no focus, no permission): the button says so.
        button.title = message(error);
        this.flash(button, 'Copy failed');
      },
    );
  }

  private flash(button: HTMLButtonElement, text: string) {
    button.textContent = text;
    setTimeout(() => {
      button.textContent = 'Copy';
    }, COPIED_MS);
  }

  private statusLabel() {
    if (this.status === 'streaming') return 'waiting for the block to finish';
    if (this.status === 'rendering') return 'rendering';
    if (this.status === 'error') {
      const first = this.error.split('\n')[0].replace(/:\s*$/, '');
      return first.startsWith('Mermaid ') ? first : `Mermaid error: ${first}`;
    }
    return '';
  }

  /** Mermaid sizes its SVG to 100% of a message bubble that shrinks to fit: give it its own width. */
  protected override updated() {
    this.dataset.wrap = String(this.wrap);
    rememberViewState(this.source, { view: this.view, wrap: this.wrap });
    const svg = this.querySelector<SVGSVGElement>('.cmm-diagram svg');
    const width = svg?.viewBox.baseVal.width;
    if (svg && width) svg.setAttribute('width', String(width));
  }

  render() {
    const drawn = this.status === 'rendered';
    const showDiagram = drawn && this.view === 'diagram';
    const label = this.statusLabel();
    return html`<div class="cmm-head">
        <span class="cmm-lang">mermaid</span>
        ${label
          ? html`<span
              class="cmm-status"
              data-status=${this.status}
              title=${this.status === 'error' ? this.error : label}
              >${label}</span
            >`
          : nothing}
        <span class="cmm-actions" role="toolbar" aria-label="Diagram actions">
          <button
            type="button"
            data-mermaid-action="diagram"
            aria-pressed=${String(showDiagram)}
            ?disabled=${!drawn}
            @click=${() => (this.view = 'diagram')}
          >
            Diagram
          </button>
          <button
            type="button"
            data-mermaid-action="source"
            aria-pressed=${String(!showDiagram)}
            @click=${() => (this.view = 'source')}
          >
            Source
          </button>
          ${showDiagram
            ? nothing
            : html`<button
                type="button"
                data-mermaid-action="wrap"
                title="Wrap lines"
                aria-pressed=${String(this.wrap)}
                @click=${() => (this.wrap = !this.wrap)}
              >
                Wrap
              </button>`}
          <button
            type="button"
            data-mermaid-action="expand"
            title="Open in a zoomable view"
            ?disabled=${!drawn}
            @click=${() => openMermaidDialog(this.svg)}
          >
            Expand
          </button>
          <button
            type="button"
            data-mermaid-action="copy"
            title="Copy Mermaid source"
            @click=${(event: MouseEvent) => {
              if (event.currentTarget instanceof HTMLButtonElement) this.copy(event.currentTarget);
            }}
          >
            Copy
          </button>
        </span>
      </div>
      ${showDiagram
        ? html`<div class="cmm-diagram">${renderSanitizedHtml(this.svg)}</div>`
        : html`<pre class="cmm-source"><code>${this.source}</code></pre>`}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'cm-mermaid-diagram': MermaidDiagramElement;
  }
}
