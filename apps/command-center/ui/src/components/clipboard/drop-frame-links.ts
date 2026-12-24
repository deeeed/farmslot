import { html, nothing, type ReactiveController, type TemplateResult } from 'lit';

import { dropLinksHostMessage, dropLinksUrl, parseDropLinksFrameMessage } from '@farmslot/protocol';

import { gatewayHttpOrigin } from '../../utils/gateway-origin.js';
import { chatViewHash } from '../../utils/markdown.js';
import { navigateHash } from '../../utils/url-state.js';

import { DROP_FRAME_SANDBOX } from './clipboard-panel-model.js';

export interface DropFrameLinksHost extends EventTarget {
  readonly renderRoot: ParentNode;
  addController(controller: ReactiveController): void;
  requestUpdate(): void;
}

/**
 * The live frame of a previewed drop, and the links clicked in it. The frame asks for a view; this
 * goes there only for a `farmslot://` view or `/drops/` address that Chat would link too, and only
 * while the reader's own click or key press is still fresh. When the frame shows another page, it
 * offers to load the drop again.
 */
export class DropFrameLinks implements ReactiveController {
  private url = '';
  private frame: EventTarget | null = null;
  private loads = 0;
  /** The drop announced itself since the last load; any other page in the frame does not. */
  private ready = false;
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
          This preview left the drop.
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
    this.loads = 0;
    this.ready = false;
    this.left = false;
  }

  private setLeft(left: boolean): void {
    if (this.left === left) return;
    this.left = left;
    this.host.requestUpdate();
  }

  private readonly onLoad = ({ target }: Event): void => {
    if (this.frame !== target) {
      this.frame = target;
      this.loads = 0;
    }
    this.loads += 1;
    // The first load is the drop, also when it is an SVG or from a gateway without the link script.
    this.setLeft(this.loads > 1 && !this.ready);
    this.ready = false;
  };

  private readonly onMessage = ({ source, origin, data }: MessageEvent): void => {
    const frame = this.host.renderRoot.querySelector<HTMLIFrameElement>('iframe.frame');
    if (!frame?.contentWindow || source !== frame.contentWindow || origin !== 'null') return;
    const message = parseDropLinksFrameMessage(data);
    if (!message) return;
    if (message.kind === 'open') return this.open(message.href);
    this.ready = true;
    this.setLeft(false);
    // An opaque origin can only be addressed as `*`; the answer holds nothing private.
    frame.contentWindow.postMessage(dropLinksHostMessage(gatewayHttpOrigin()), '*');
  };

  private open(href: string): void {
    // A click in the frame activates this page too; a script alone does not.
    if (!navigator.userActivation?.isActive) return;
    const hash = chatViewHash(href, gatewayHttpOrigin());
    if (hash) navigateHash(hash);
  }
}
