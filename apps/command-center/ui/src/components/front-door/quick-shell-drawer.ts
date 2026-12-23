import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  Methods,
  type NodesListResult,
  type TmuxWorkerCreateSessionResult,
  type TmuxWorkerListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/sleek-select.js';
import '../terminal/terminal-view.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState } from '../../state.js';
import { colors, radii } from '../../styles/theme-tokens.js';
import { deepActiveElement } from '../../utils/keyboard-focus.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import type { SleekSelectChangeDetail } from '../shared/sleek-select.js';
import { encodeWorkerTerminalRef } from '../terminal/split-view-model.js';

import { frontDoorStyles } from './front-door-styles.js';
import { pickShellNode } from './quick-shell-model.js';

/** A node reports a new pane within a few seconds. */
const LISTED_WITHIN_MS = 15_000;

interface OpenShell extends TmuxWorkerCreateSessionResult {
  farm: string;
}

/**
 * A plain tmux shell on a node, over the page. Closing the drawer hides it and keeps the shell;
 * opening it again shows the same one.
 */
@customElement('quick-shell-drawer')
export class QuickShellDrawer extends LitElement {
  @state() private open = false;
  @state() private nodeId = '';
  @state() private busy: '' | 'start' | 'end' = '';
  @state() private error = '';
  @state() private shells: ReadonlyMap<string, OpenShell> = new Map();
  private wanted = '';
  private late?: ReturnType<typeof setTimeout>;
  private focusFrame = 0;
  private returnFocus?: HTMLElement;
  private readonly nodes = new ResourceQueryController<NodesListResult>(this, () => this.choose());
  private readonly panes = new ResourceQueryController<TmuxWorkerListResult>(this);

  static styles = [
    frontDoorStyles,
    css`
      section {
        position: fixed;
        right: 12px;
        bottom: 12px;
        z-index: 44;
        display: flex;
        flex-direction: column;
        width: min(960px, calc(100vw - 24px));
        height: min(440px, calc(100vh - 80px));
        border: 1px solid ${unsafeCSS(colors.accent)};
        border-radius: ${unsafeCSS(radii.lg)};
        background: ${unsafeCSS(colors.bgSurface)};
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
      }
      header {
        display: flex;
        flex: none;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
      }
      header sleek-select {
        width: 180px;
      }
      .grow {
        flex: 1;
        min-width: 0;
      }
      terminal-view {
        flex: 1;
        min-height: 0;
        overflow: hidden;
        border-radius: 0 0 ${unsafeCSS(radii.lg)} ${unsafeCSS(radii.lg)};
      }
      p {
        margin: 0;
        padding: 10px 12px;
      }
    `,
  ];

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.late);
    cancelAnimationFrame(this.focusFrame);
  }

  /** Opens the drawer on `node`, by the start of its name; the same key again hides it. */
  show(node = ''): void {
    if (this.open && !node) {
      this.close();
      return;
    }
    if (!this.open) this.returnFocus = deepActiveElement() ?? undefined;
    this.open = true;
    this.error = '';
    this.wanted = node;
    if (node) this.nodeId = '';
    this.nodes.setQuery(resourceQuery(Methods.NODES_LIST, {}));
    this.choose();
    if (this.shown) this.focusTerminal();
  }

  private close(): void {
    this.open = false;
    cancelAnimationFrame(this.focusFrame);
    this.returnFocus?.focus();
  }

  private get machines(): string[] {
    const local = resolveLocalGatewayMachine(getState().fleet?.slots);
    const connected = this.nodes.state.data?.nodes.map(({ machine }) => machine) ?? [];
    return [...new Set([...(local ? [local] : []), ...connected])];
  }

  private get shown(): OpenShell | undefined {
    const shell = this.shells.get(this.nodeId);
    return shell?.farm === getResourceWorkspaceKey() ? shell : undefined;
  }

  private choose(): void {
    if (!this.open || this.nodeId || !this.nodes.state.data) return;
    const { nodeId, problem } = pickShellNode(this.wanted, this.machines);
    if (problem !== undefined) this.error = problem;
    else void this.use(nodeId);
  }

  private async use(nodeId: string): Promise<void> {
    this.nodeId = nodeId;
    this.error = '';
    this.panes.setQuery(resourceQuery(Methods.TMUX_WORKER_LIST, { machines: [nodeId] }));
    if (!this.shown) await this.start();
    this.focusTerminal();
  }

  private async start(): Promise<void> {
    if (this.busy) return;
    const { nodeId } = this;
    this.busy = 'start';
    this.error = '';
    try {
      const farm = getResourceWorkspaceKey() ?? '';
      const started = await gateway.request<TmuxWorkerCreateSessionResult>(
        Methods.TMUX_WORKER_CREATE_SESSION,
        { nodeId },
      );
      this.shells = new Map([...this.shells, [nodeId, { ...started, farm }]]);
      clearTimeout(this.late);
      this.late = setTimeout(() => void this.checkListed(nodeId), LISTED_WITHIN_MS);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = '';
    }
  }

  private listed(shell: OpenShell): boolean {
    const target = encodeWorkerTerminalRef(shell.worker);
    return Boolean(
      this.panes.state.data?.workers.some((pane) => encodeWorkerTerminalRef(pane.ref) === target),
    );
  }

  private async checkListed(nodeId: string): Promise<void> {
    await this.panes.retry();
    const shell = this.shells.get(nodeId);
    if (nodeId !== this.nodeId || !shell || this.listed(shell)) return;
    this.forget(nodeId);
    this.error = `${nodeId} did not report the new shell. Start another one.`;
  }

  private forget(nodeId: string): void {
    this.shells = new Map([...this.shells].filter(([id]) => id !== nodeId));
  }

  private async end({ worker, pid }: OpenShell): Promise<void> {
    if (!window.confirm(`End this shell on ${worker.nodeId}? Programs running in it will stop.`))
      return;
    this.busy = 'end';
    this.error = '';
    try {
      await gateway.request(Methods.TMUX_WORKER_END_SESSION, { worker, expectedPid: pid });
      this.forget(worker.nodeId);
      this.close();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = '';
    }
  }

  /** The terminal mounts a moment after its pane is listed. */
  private focusTerminal(): void {
    const until = performance.now() + LISTED_WITHIN_MS;
    const attempt = () => {
      if (!this.open || performance.now() > until) return;
      if (this.renderRoot.querySelector('terminal-view')?.focusTerminal()) return;
      this.focusFrame = requestAnimationFrame(attempt);
    };
    cancelAnimationFrame(this.focusFrame);
    attempt();
  }

  private renderBody() {
    const { shown } = this;
    if (shown && this.listed(shown))
      return html`<terminal-view
        quiet-chrome
        .workerRefJson=${encodeWorkerTerminalRef(shown.worker)}
        @terminal-close=${() => {
          this.forget(this.nodeId);
          this.close();
        }}
      ></terminal-view>`;
    if (shown || this.busy === 'start')
      return html`<p class="muted" role="status">Opening a shell on ${this.nodeId}…</p>`;
    if (this.nodeId)
      return html`<p>
        <button type="button" class="btn primary" @click=${() => void this.use(this.nodeId)}>
          Start a shell
        </button>
      </p>`;
    const { data, error } = this.nodes.state;
    if (data) return nothing;
    return html`<p class="muted">${error?.message ?? 'Reading nodes…'}</p>`;
  }

  override render() {
    if (!this.open) return nothing;
    const { shown } = this;
    return html`<section aria-label="Quick Shell" data-testid="quick-shell">
      <header>
        <strong>Quick Shell</strong>
        <sleek-select
          compact
          searchable
          mode="popover"
          aria-label="Node"
          heading="Node"
          data-testid="quick-shell-node"
          .options=${this.machines.map((machine) => ({ value: machine, label: machine }))}
          .value=${this.nodeId}
          ?disabled=${this.busy !== ''}
          @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) =>
            void this.use(event.detail.value)}
        ></sleek-select>
        <span class="muted grow">
          ${shown ? html`<code>${shown.worker.session}</code> keeps running when hidden` : nothing}
        </span>
        ${shown
          ? html`<button
              type="button"
              class="btn danger"
              data-testid="quick-shell-end"
              ?disabled=${this.busy !== ''}
              @click=${() => void this.end(shown)}
            >
              End shell
            </button>`
          : nothing}
        <button
          type="button"
          class="btn quiet"
          data-testid="quick-shell-close"
          @click=${() => this.close()}
        >
          Hide
        </button>
      </header>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${this.renderBody()}
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'quick-shell-drawer': QuickShellDrawer;
  }
}
