import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  Methods,
  type NodesListResult,
  normalizeLaunchFolder,
  tmuxSessionCwdError,
  type TmuxWorkerCreateSessionResult,
  type TmuxWorkerListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../terminal/terminal-view.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState } from '../../state.js';
import { isXtermNode } from '../../utils/history-shortcuts.js';
import { deepActiveElement, isTyping } from '../../utils/keyboard-focus.js';
import { readLaunchMemory, rememberLaunch } from '../../utils/launch-memory.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import { subscribeOperatorPrefs } from '../../utils/operator-prefs.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import { planningChoiceStyles } from '../shared/planning-controls.js';
import { folderName } from '../shared/recent-folders.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { encodeWorkerTerminalRef } from '../terminal/split-view-model.js';

import { frontDoorStyles } from './front-door-styles.js';
import { HOME, pickShellNode, shellFolders, shellKeyChoice } from './quick-shell-model.js';
import { quickShellStyles } from './quick-shell-styles.js';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A node reports a new pane within a few seconds. */
const LISTED_WITHIN_MS = 15_000;
const LAUNCHER_KEY = /^([0-9]|Arrow(Up|Down|Left|Right))$/;
/** A read this long after the start counts, even from a gateway whose clock is a little behind. */
const REPORTED_AFTER_MS = 10_000;

interface OpenShell extends TmuxWorkerCreateSessionResult {
  farm: string;
  nodeId: string;
  cwd: string;
  startedAt: number;
}

/**
 * Plain tmux shells over the page, one per node and folder. It opens on the last node and folder
 * launched in, with the keyboard on their shell or on the button that starts it. Hiding the drawer
 * keeps every shell running.
 */
@customElement('quick-shell-drawer')
export class QuickShellDrawer extends LitElement {
  @state() private open = false;
  @state() private nodeId = '';
  @state() private cwd = '';
  /** What is typed in the folder field and not chosen yet. */
  @state() private draft?: string;
  /** Shells being started, by target. Each start answers only for its own node and folder. */
  @state() private starting: ReadonlySet<string> = new Set();
  /** Start was asked for before the nodes were read. */
  @state() private eager = false;
  @state() private ending?: OpenShell;
  @state() private error = '';
  /** Most recently shown last. */
  @state() private shells: readonly OpenShell[] = [];
  private wanted = '';
  private farm?: string;
  /** The operator chose this node or folder, or used its shell: nothing that loads later moves it. */
  private chosen = false;
  private stopPrefs?: () => void;
  private focusFrame = 0;
  private returnFocus?: HTMLElement;
  private readonly nodes = new ResourceQueryController<NodesListResult>(this, () => this.sync());
  private readonly panes = new ResourceQueryController<TmuxWorkerListResult>(this, () =>
    this.dropEnded(),
  );

  static styles = [frontDoorStyles, planningChoiceStyles, quickShellStyles];

  override connectedCallback(): void {
    super.connectedCallback();
    this.stopPrefs = subscribeOperatorPrefs(() => {
      this.sync();
      this.requestUpdate();
    });
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopPrefs?.();
    cancelAnimationFrame(this.focusFrame);
  }

  /**
   * Opens the drawer where the last launch was; the same key again hides it. A `node`, by the start
   * of its name, was asked for in the Command Bar: its shell opens at once.
   */
  show(node = ''): void {
    if (this.open && !node) {
      this.close();
      return;
    }
    if (!this.open) this.returnFocus = deepActiveElement() ?? undefined;
    this.open = true;
    this.reset();
    this.wanted = node;
    this.eager = node !== '';
    this.nodes.setQuery(resourceQuery(Methods.NODES_LIST, {}));
    this.sync();
    void this.takeKeyboard();
  }

  private reset(): void {
    this.farm = getResourceWorkspaceKey();
    this.error = '';
    this.wanted = '';
    this.eager = false;
    this.chosen = false;
    this.nodeId = '';
    this.draft = undefined;
  }

  /** Nodes, preferences or the farm changed. Another farm keeps nothing chosen for this one. */
  private sync(): void {
    if (!this.open) return;
    if (this.farm !== getResourceWorkspaceKey()) this.reset();
    this.preselect();
    this.startWhenReady();
  }

  /** Holds the keyboard from the first frame, so Escape works while the nodes are read. */
  private async takeKeyboard(): Promise<void> {
    await this.updateComplete;
    this.renderRoot.querySelector('section')?.focus();
    await this.focusAction();
  }

  private close(): void {
    this.open = false;
    this.eager = false;
    cancelAnimationFrame(this.focusFrame);
    this.returnFocus?.focus();
  }

  private get machines(): string[] {
    const local = resolveLocalGatewayMachine(getState().fleet?.slots);
    const connected = this.nodes.state.data?.nodes.map(({ machine }) => machine) ?? [];
    return [...new Set([...(local ? [local] : []), ...connected])];
  }

  private get folders(): string[] {
    return shellFolders(readLaunchMemory(), this.nodeId);
  }

  private shellOn(nodeId: string, cwd?: string): OpenShell | undefined {
    const farm = getResourceWorkspaceKey();
    return this.shells
      .filter(
        (shell) =>
          shell.farm === farm && shell.nodeId === nodeId && (cwd ?? shell.cwd) === shell.cwd,
      )
      .at(-1);
  }

  private get shown(): OpenShell | undefined {
    return this.shellOn(this.nodeId, this.cwd);
  }

  private get target(): string {
    return JSON.stringify([getResourceWorkspaceKey(), this.nodeId, this.cwd]);
  }

  /** The last node and folder, or the node asked for, until the operator chooses. */
  private preselect(): void {
    if (this.chosen && this.nodeId) return;
    if (!this.nodes.state.data || !this.nodes.belongsToWorkspace) return;
    const { nodeId, problem } = pickShellNode(
      this.wanted,
      this.machines,
      readLaunchMemory().lastNodeId,
    );
    if (problem !== undefined) {
      this.error = problem;
      return;
    }
    const before = this.target;
    this.selectNode(nodeId);
    // The node asked for stays, whatever the preferences say later.
    if (this.wanted) this.chosen = true;
    if (this.target !== before) void this.focusAction();
  }

  /** Its last shown shell, else the folder last launched in there. */
  private selectNode(nodeId: string): void {
    this.select(
      nodeId,
      this.shellOn(nodeId)?.cwd ?? shellFolders(readLaunchMemory(), nodeId)[0] ?? HOME,
    );
  }

  private select(nodeId: string, cwd: string): void {
    this.draft = undefined;
    if (nodeId === this.nodeId && cwd === this.cwd) return;
    this.nodeId = nodeId;
    this.cwd = cwd;
    this.error = '';
    this.panes.setQuery(resourceQuery(Methods.TMUX_WORKER_LIST, { machines: [nodeId] }));
    const { shown } = this;
    if (shown) this.shells = [...this.shells.filter((shell) => shell !== shown), shown];
  }

  private pickNode(nodeId: string): void {
    this.chosen = true;
    this.eager = false;
    // Its button again keeps the folder.
    if (nodeId !== this.nodeId) this.selectNode(nodeId);
    void this.focusAction();
  }

  private pickFolder(cwd: string): void {
    this.chosen = true;
    this.eager = false;
    this.select(this.nodeId, cwd);
    void this.focusAction();
  }

  /** Takes a typed folder. False when it cannot be one; the field keeps it. */
  private useDraft(): boolean {
    const cwd = normalizeLaunchFolder(this.draft ?? '');
    if (!cwd) return true;
    this.error = tmuxSessionCwdError(cwd) ?? '';
    if (this.error) return false;
    this.select(this.nodeId, cwd);
    return true;
  }

  private launch(): void {
    if (!this.useDraft()) return;
    this.chosen = true;
    this.eager = true;
    this.startWhenReady();
    void this.focusAction();
  }

  /** Starts what was asked for once this farm's nodes are current. */
  private startWhenReady(): void {
    if (!this.eager || !this.nodeId || !this.nodes.actable) return;
    this.eager = false;
    if (this.machines.includes(this.nodeId)) void this.start();
    else this.error = `${this.nodeId} is not connected. Choose another node.`;
  }

  private async start(): Promise<void> {
    const { nodeId, cwd, target } = this;
    if (this.shown || this.starting.has(target)) return;
    const farm = getResourceWorkspaceKey() ?? '';
    this.chosen = true;
    this.error = '';
    this.starting = new Set([...this.starting, target]);
    try {
      const started = await gateway.request<TmuxWorkerCreateSessionResult>(
        Methods.TMUX_WORKER_CREATE_SESSION,
        { nodeId, cwd },
      );
      const shell = { ...started, farm, nodeId, cwd, startedAt: Date.now() };
      // The most recently shown one stays last.
      this.shells = this.target === target ? [...this.shells, shell] : [shell, ...this.shells];
      if (farm === (getResourceWorkspaceKey() ?? '')) void rememberLaunch(nodeId, cwd);
      setTimeout(() => void this.panes.retry(), LISTED_WITHIN_MS);
      if (this.target === target) this.focusTerminal();
    } catch (error) {
      if (this.target === target) this.error = errorText(error);
    } finally {
      this.starting = new Set([...this.starting].filter((each) => each !== target));
    }
  }

  private listed(shell: OpenShell): boolean {
    const target = encodeWorkerTerminalRef(shell.worker);
    return Boolean(
      this.panes.state.data?.workers.some((pane) => encodeWorkerTerminalRef(pane.ref) === target),
    );
  }

  /** A shell its node no longer lists has ended, or never opened: offer a new one. */
  private dropEnded(): void {
    const { shown } = this;
    const { status, data, observedAt = 0 } = this.panes.state;
    if (!shown || status !== 'ready' || this.listed(shown)) return;
    // A read from before the node had time to report the shell says nothing about it.
    if (observedAt < shown.startedAt + REPORTED_AFTER_MS) return;
    if (!data?.nodes.some((node) => node.nodeId === shown.nodeId && node.ok)) return;
    // A folder being typed, or any other control in use here, keeps the keyboard.
    const at = this.shadowRoot?.activeElement;
    const free = !at || at === this.renderRoot.querySelector('terminal-view');
    this.forget(shown);
    this.error = `${shown.nodeId} does not list this shell. Start another one.`;
    if (free) void this.focusAction();
  }

  private forget(ended: OpenShell): void {
    this.shells = this.shells.filter((shell) => shell !== ended);
  }

  private async end(shell: OpenShell): Promise<void> {
    const { worker, pid } = shell;
    if (!window.confirm(`End this shell on ${worker.nodeId}? Programs running in it will stop.`))
      return;
    this.ending = shell;
    this.error = '';
    // The drawer may be hidden, or show something else, by the time this is answered.
    const isShown = () => this.open && this.shown === shell;
    try {
      await gateway.request(Methods.TMUX_WORKER_END_SESSION, { worker, expectedPid: pid });
      const wasShown = isShown();
      this.forget(shell);
      if (wasShown) this.close();
    } catch (error) {
      if (isShown()) this.error = errorText(error);
    } finally {
      if (this.ending === shell) this.ending = undefined;
    }
  }

  /** Focuses the shell, or the button that starts it, unless the operator has moved to the page. */
  private async focusAction(): Promise<void> {
    cancelAnimationFrame(this.focusFrame);
    await this.updateComplete;
    const at = deepActiveElement();
    if (!this.open || (at && at !== document.body && !this.shadowRoot?.activeElement)) return;
    const { shown } = this;
    if (!shown) {
      this.renderRoot.querySelector<HTMLElement>('[data-testid="quick-shell-start"]')?.focus();
      return;
    }
    if (!this.listed(shown)) void this.panes.retry();
    this.focusTerminal();
  }

  /** The terminal mounts a moment after its pane is listed. */
  private focusTerminal(): void {
    const until = performance.now() + LISTED_WITHIN_MS;
    const attempt = () => {
      if (!this.open || !this.shown || performance.now() > until) return;
      const terminal = this.renderRoot.querySelector('terminal-view');
      // Typing in the terminal it is about to focus is no reason to stop.
      if (isTyping() && this.shadowRoot?.activeElement !== terminal) return;
      if (terminal?.focusTerminal()) return;
      this.focusFrame = requestAnimationFrame(attempt);
    };
    cancelAnimationFrame(this.focusFrame);
    attempt();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || !this.handleKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  private handleKey(event: KeyboardEvent): boolean {
    const { key } = event;
    if (event.composedPath().some(isXtermNode)) {
      this.chosen = true;
      // Every other key is the shell's.
      if (key !== 'Escape' || !event.shiftKey) return false;
      this.renderRoot
        .querySelector<HTMLElement>('.folders [aria-pressed="true"], .folders input')
        ?.focus();
      return true;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    if (key === 'Escape') {
      this.close();
      return true;
    }
    if (event.composedPath()[0] instanceof HTMLInputElement) {
      if (key !== 'Enter') return false;
      this.launch();
      return true;
    }
    // Enter before there is a button to press: it starts as soon as the nodes are read.
    if (key === 'Enter' && event.composedPath()[0] === event.currentTarget) {
      this.launch();
      return true;
    }
    const choice = shellKeyChoice(
      key,
      { all: this.machines, chosen: this.nodeId },
      { all: this.nodeId ? this.folders : [], chosen: this.cwd },
    );
    if (choice?.choose === 'node') this.pickNode(choice.value);
    else if (choice) this.pickFolder(choice.value);
    // The page has its own numbers and arrows; from here they never reach it.
    return LAUNCHER_KEY.test(key);
  }

  private renderNodes() {
    return html`<div role="group" aria-label="Node">
      ${renderChoiceButtons({
        options: this.machines,
        value: this.nodeId,
        testId: 'quick-shell-node',
        onSelect: (nodeId) => this.pickNode(nodeId),
      })}
    </div>`;
  }

  private renderFolders() {
    const { folders } = this;
    return html`<div class="folders" role="group" aria-label="Folder">
      ${renderChoiceButtons({
        options: folders,
        value: this.cwd,
        labels: Object.fromEntries(
          folders.map((path, index) => [path, html`<kbd>${index + 1}</kbd> ${folderName(path)}`]),
        ),
        hints: Object.fromEntries(
          folders.filter((path) => folderName(path) !== path).map((path) => [path, path]),
        ),
        testId: 'quick-shell-folder',
        onSelect: (path) => this.pickFolder(path),
      })}
      <input
        data-testid="quick-shell-cwd"
        aria-label="Another folder"
        placeholder="Another folder"
        spellcheck="false"
        autocapitalize="off"
        .value=${this.draft ?? (folders.includes(this.cwd) ? '' : this.cwd)}
        @input=${(event: InputEvent) => {
          if (!(event.target instanceof HTMLInputElement)) return;
          this.chosen = true;
          this.draft = event.target.value;
        }}
        @change=${() => this.useDraft()}
      />
    </div>`;
  }

  private renderBody() {
    const { shown } = this;
    if (shown && this.listed(shown))
      return html`<terminal-view
        quiet-chrome
        .workerRefJson=${encodeWorkerTerminalRef(shown.worker)}
        @terminal-close=${() => {
          this.forget(shown);
          this.close();
        }}
      ></terminal-view>`;
    if (this.nodeId) {
      const opening = shown !== undefined || this.eager || this.starting.has(this.target);
      // Never disabled while it opens: that would drop the keyboard, and Escape with it.
      return html`<div class="start">
        <button
          type="button"
          class="btn primary"
          data-testid="quick-shell-start"
          aria-disabled=${String(opening)}
          @click=${() => this.launch()}
        >
          ${opening ? 'Opening shell…' : 'Start shell'}
        </button>
        <code data-testid="quick-shell-target">${this.nodeId} · ${this.cwd}</code>
        <span class="muted">
          <kbd>Enter</kbd> start <kbd>1</kbd>–<kbd>3</kbd> folder <kbd>←</kbd> <kbd>→</kbd> node
          <kbd>Esc</kbd> hide
        </span>
      </div>`;
    }
    const { data, error } = this.nodes.state;
    if (data) return nothing;
    return html`<p class="muted">${error?.message ?? 'Reading nodes…'}</p>`;
  }

  override render() {
    if (!this.open) return nothing;
    const { shown } = this;
    return html`<section
      aria-label="Quick Shell"
      data-testid="quick-shell"
      tabindex="-1"
      @keydown=${this.onKeyDown}
      @pointerdown=${() => (this.chosen = true)}
    >
      <header>
        <strong>Quick Shell</strong>
        ${this.renderNodes()}
        <span class="muted grow">
          ${shown ? html`<code>${shown.worker.session}</code> keeps running when hidden` : nothing}
        </span>
        ${shown
          ? html`<button
              type="button"
              class="btn danger"
              data-testid="quick-shell-end"
              ?disabled=${this.ending === shown}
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
        ${this.nodeId ? this.renderFolders() : nothing}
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
