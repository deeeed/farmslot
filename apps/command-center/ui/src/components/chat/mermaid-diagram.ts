// A fenced `mermaid` block in a chat message, drawn as a diagram. Chat markdown renders the block as
// <cm-mermaid-diagram> around its escaped source; this element reads the source on mount. Mermaid
// runs in one hidden frame that may not use the network (mermaid-sandbox.ts), created on the first
// diagram, so a page with no diagram never loads it. The SVG comes back and shows as an image.
// A block whose fence has not closed and a block mermaid rejects stay as source, with a status.
import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { putCapped } from '../../utils/capped-map.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';

import { type MermaidImage, openMermaidDialog } from './mermaid-dialog.js';
import type { FrameReply } from './mermaid-renderer-frame.js';
import {
  buildRendererSrcdoc,
  parseSvgDimensions,
  rememberViewState,
  serialized,
  svgToImageDataUrl,
  viewStateFor,
} from './mermaid-sandbox.js';
import { mermaidCss } from './mermaid-styles.js';

export type MermaidOutcome = MermaidImage | { error: string; transient?: boolean };

export const MERMAID_LAYOUT_EVENT = 'cm-mermaid-layout';

const COPIED_MS = 1200;
const OUTCOME_LIMIT = 100;
const FRAME_START_MS = 15_000;
const RENDER_TIMEOUT_MS = 30_000;

/** Rendered diagrams by source: a streamed message re-creates its blocks on every delta. */
const outcomes = new Map<string, Promise<MermaidOutcome>>();

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** One render frame with the requests it owns; tearing it down fails only its own requests. */
type Pending = Map<
  number,
  { resolve: (reply: FrameReply) => void; timer: ReturnType<typeof setTimeout> }
>;
type Renderer = { iframe: HTMLIFrameElement; port: Promise<MessagePort>; pending: Pending };
let renderer: Renderer | undefined;
let requests = 0;

/** Drops `owner` (it failed to start or stopped answering); the next diagram starts a new frame. */
function teardown(owner: Renderer, error: string) {
  if (renderer === owner) renderer = undefined;
  owner.iframe.remove();
  for (const { resolve, timer } of owner.pending.values()) {
    clearTimeout(timer);
    resolve({ error, transient: true });
  }
  owner.pending.clear();
}

function toReply(data: Record<string, unknown>): FrameReply {
  const { svg, width, height, error, transient } = data;
  if (typeof svg === 'string' && typeof width === 'number' && typeof height === 'number')
    return { svg, width, height };
  return {
    error: typeof error === 'string' ? error : 'Mermaid renderer sent an unknown reply',
    transient: transient === true,
  };
}

async function connect(iframe: HTMLIFrameElement, pending: Pending): Promise<MessagePort> {
  // Resolved here, not at module load: only a browser that draws a diagram needs the frame bundle.
  const { default: frameModuleUrl } = await import('./mermaid-renderer-frame.ts?worker&url');
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  iframe.srcdoc = buildRendererSrcdoc(new URL(frameModuleUrl, location.href).href, nonce);
  return new Promise<MessagePort>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onReady);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error('Mermaid renderer did not start'));
    }, FRAME_START_MS);
    const onReady = (event: MessageEvent<unknown>) => {
      if (event.source !== iframe.contentWindow || event.origin !== location.origin) return;
      if (!isRecord(event.data) || event.data.type !== 'cm-mermaid-ready') return;
      done();
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (!isRecord(data) || typeof data.id !== 'number') return;
        const entry = pending.get(data.id);
        pending.delete(data.id);
        if (entry) clearTimeout(entry.timer);
        entry?.resolve(toReply(data));
      };
      iframe.contentWindow?.postMessage({ type: 'cm-mermaid-port' }, location.origin, [
        channel.port2,
      ]);
      resolve(channel.port1);
    };
    window.addEventListener('message', onReady);
    document.body.append(iframe);
  });
}

function startRenderer(): Renderer {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText =
    'position:fixed;left:-99999px;top:0;width:1200px;height:800px;border:0;visibility:hidden;pointer-events:none';
  const pending: Pending = new Map();
  const owner: Renderer = { iframe, pending, port: connect(iframe, pending) };
  // A frame that fails to start is dropped, so a later diagram tries again.
  owner.port.catch((error: unknown) => teardown(owner, message(error)));
  return owner;
}

/**
 * One render at a time, so each deadline covers only the render it waits for. The frame is picked
 * when the job reaches the front, so a job queued behind a frame that failed gets a new one.
 */
const renderInFrame = (source: string): Promise<FrameReply> =>
  serialized(async () => {
    const owner = (renderer ??= startRenderer());
    let port: MessagePort;
    try {
      port = await owner.port;
    } catch (error) {
      // The frame is already torn down; the block shows why, and a later job starts a new frame.
      return { error: message(error), transient: true };
    }
    return new Promise<FrameReply>((resolve) => {
      const id = ++requests;
      const timer = setTimeout(
        () => teardown(owner, 'Mermaid renderer stopped answering'),
        RENDER_TIMEOUT_MS,
      );
      owner.pending.set(id, { resolve, timer });
      port.postMessage({ id, source });
    });
  });

/** Draws `source` once, uncached: a diagram being edited must not push chat diagrams out. */
export async function drawMermaid(source: string): Promise<MermaidOutcome> {
  const reply = await renderInFrame(source);
  if ('error' in reply) return reply;
  const size =
    reply.width > 0 && reply.height > 0
      ? { width: reply.width, height: reply.height }
      : parseSvgDimensions(reply.svg);
  if (!size) return { error: 'Mermaid returned an SVG without a size' };
  return { imageUrl: svgToImageDataUrl(reply.svg), ...size };
}

function outcomeFor(source: string): Promise<MermaidOutcome> {
  let outcome = outcomes.get(source);
  if (outcome) return outcome;
  outcome = drawMermaid(source);
  // A renderer failure (not the diagram's) is not kept, so the next mount tries again.
  void outcome.then(
    (result) => 'transient' in result && result.transient && outcomes.delete(source),
    () => outcomes.delete(source),
  );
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
  @state() private image?: MermaidImage;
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

  private notifyLayout() {
    this.dispatchEvent(new CustomEvent(MERMAID_LAYOUT_EVENT, { bubbles: true, composed: true }));
  }

  private async draw() {
    const outcome = await outcomeFor(this.source).catch((error: unknown) => ({
      error: `Could not load the diagram renderer: ${message(error)}`,
    }));
    if ('imageUrl' in outcome) {
      this.image = outcome;
      this.status = 'rendered';
    } else {
      this.error = outcome.error;
      this.status = 'error';
    }
    void this.updateComplete.then(() => this.notifyLayout());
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
    if (this.status === 'streaming') return 'incomplete mermaid block';
    if (this.status === 'rendering') return 'rendering';
    if (this.status === 'error') {
      const first = this.error.split('\n')[0].replace(/:\s*$/, '');
      return first.startsWith('Mermaid ') ? first : `Mermaid error: ${first}`;
    }
    return '';
  }

  protected override updated() {
    this.dataset.wrap = String(this.wrap);
    rememberViewState(this.source, { view: this.view, wrap: this.wrap });
  }

  render() {
    const image = this.status === 'rendered' ? this.image : undefined;
    const drawn = image !== undefined;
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
            @click=${() => image && openMermaidDialog(image)}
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
      ${showDiagram && image
        ? html`<div class="cmm-diagram">
            <img
              class="cmm-img"
              src=${image.imageUrl}
              width=${image.width}
              height=${image.height}
              draggable="false"
              alt="Mermaid diagram"
              @load=${() => this.notifyLayout()}
            />
          </div>`
        : this.status === 'rendering' && this.view === 'diagram'
          ? // A small box while drawing: the full source, then a shorter image, would jump the chat.
            html`<div class="cmm-diagram cmm-pending"></div>`
          : html`<pre class="cmm-source"><code>${this.source}</code></pre>`}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'cm-mermaid-diagram': MermaidDiagramElement;
  }
}
