import { html, nothing, type ReactiveController, type TemplateResult } from 'lit';

import { dropLinksHostMessage, dropLinksUrl, parseDropLinksFrameMessage } from '@farmslot/protocol';
import {
  sanitizeShareableViewRoute,
  viewRouteFromLink,
} from '@farmslot/protocol/surfaces/view-links';

import { gatewayHttpOrigin } from '../../utils/gateway-origin.js';
import { chatViewHash } from '../../utils/markdown.js';
import { navigateHash } from '../../utils/url-state.js';

import { DROP_FRAME_SANDBOX } from './clipboard-panel-model.js';

/** How long after the frame's first `load` event the drop's own report of it may arrive. */
const LOADED_MS = 500;

export interface DropFrameLinksHost extends EventTarget {
  readonly renderRoot: ParentNode;
  addController(controller: ReactiveController): void;
  requestUpdate(): void;
}

/**
 * The live frame of a previewed drop, and the links clicked in it. The frame asks for a view; this
 * goes there only for a `farmslot://` view or `/drops/` address that Chat would link too, asked on
 * the port of the link script, while the reader's own click or key press is still fresh. When the
 * frame loads anything else, it offers the drop again.
 */
export class DropFrameLinks implements ReactiveController {
  private url = '';
  private frame: EventTarget | null = null;
  private port?: MessagePort;
  /** The page in the frame has the link script; an SVG or an older gateway's page does not. */
  private scripted = false;
  /** The drop reported that it loaded. */
  private loaded = false;
  private leftTimer?: ReturnType<typeof setTimeout>;
  private loads = 0;
  private left = false;

  constructor(
    private readonly host: DropFrameLinksHost,
    /** Reads the drop again, under a new grant. */
    private readonly reload: () => void,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    window.addEventListener('message', this.onMessage);
  }

  hostDisconnected(): void {
    window.removeEventListener('message', this.onMessage);
    this.forget();
  }

  /** `stage` places the frame, so the bar above it never moves the notes on it. */
  render(
    contentUrl: string,
    title: string,
    stage: (frame: TemplateResult) => TemplateResult,
    testId = 'drop-frame',
  ): TemplateResult {
    if (this.url !== contentUrl) {
      this.url = contentUrl;
      this.forget();
    }
    return html`${this.left
      ? html`<div class="frame-left" role="status" data-testid="drop-frame-left">
          This preview reloaded or went to another page.
          <button class="btn" data-testid="drop-frame-reload" @click=${this.reload}>
            Back to the drop
          </button>
        </div>`
      : nothing}${stage(
      html`<iframe
        class="frame"
        data-testid=${testId}
        sandbox=${DROP_FRAME_SANDBOX}
        src=${dropLinksUrl(contentUrl)}
        title=${title}
        @load=${this.onLoad}
      ></iframe>`,
    )}`;
  }

  private forget(): void {
    clearTimeout(this.leftTimer);
    this.port?.close();
    this.port = undefined;
    this.scripted = false;
    this.loaded = false;
    this.loads = 0;
    this.left = false;
  }

  private follow(frame: EventTarget | null): void {
    if (this.frame === frame) return;
    this.frame = frame;
    this.forget();
  }

  private setLeft(left: boolean): void {
    if (this.left === left) return;
    this.left = left;
    this.host.requestUpdate();
  }

  /**
   * Only the first load is known to be the drop. After another one, a reload included, nothing tells
   * the page's own link script from the drop's scripts, so the reader is offered a new frame.
   */
  private readonly onLoad = ({ target }: Event): void => {
    this.follow(target);
    this.loads += 1;
    clearTimeout(this.leftTimer);
    if (this.loads > 1) this.setLeft(true);
    else if (!this.loaded)
      this.leftTimer = setTimeout(() => this.setLeft(this.scripted), LOADED_MS);
  };

  private readonly onMessage = ({ source, origin, data, ports }: MessageEvent): void => {
    const frame = this.host.renderRoot.querySelector<HTMLIFrameElement>('iframe.frame');
    if (!frame?.contentWindow || source !== frame.contentWindow || origin !== 'null') return;
    const message = parseDropLinksFrameMessage(data);
    if (!message) return;
    this.follow(frame);
    if (message.kind === 'ready') this.accept(ports);
    if (message.kind !== 'loaded' || this.loads > 1) return;
    this.loaded = true;
    clearTimeout(this.leftTimer);
    this.setLeft(false);
  };

  /** Only the first port of a frame: a later one can come from a script of the drop. */
  private accept(ports: readonly MessagePort[]): void {
    this.scripted = true;
    const [port] = ports;
    if (this.port || ports.length !== 1) {
      for (const refused of ports) refused.close();
      return;
    }
    this.port = port;
    port.onmessage = ({ data }) => {
      const message = parseDropLinksFrameMessage(data);
      if (message?.kind === 'open') this.open(message.href);
    };
    port.postMessage(dropLinksHostMessage(gatewayHttpOrigin()));
  }

  private open(href: string): void {
    if (!navigator.userActivation?.isActive) return;
    // A view keeps its filters, and loses what a link must not set, such as an open draft.
    const hash = href.startsWith('farmslot://view/')
      ? sanitizeShareableViewRoute(viewRouteFromLink(href) ?? '')
      : chatViewHash(href, gatewayHttpOrigin());
    if (hash) navigateHash(hash);
  }
}
