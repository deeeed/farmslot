// <workspace-terminal>: the tmux panes linked to a chat, one of them live beside it. A link is
// metadata only (ADR-080 A3.1); input goes through the terminal viewer and its own authorization.
import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type NativeSessionTmuxLinksUpdateParams,
  SESSION_TMUX_LINK_CAP,
  type SessionTmuxLinkInput,
  sessionTmuxLinkKey,
  type SessionTmuxLinkView,
  type TmuxWorkerCreateSessionResult,
  type TmuxWorkerListResult,
  type TmuxWorkerRef,
  type TmuxWorkerSummary,
  type WorkbenchGetResult,
  workbenchRowKey,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState, subscribe } from '../../../state.js';
import { copyTextToClipboard } from '../../../utils/clipboard.js';
import { resolveLocalGatewayMachine } from '../../../utils/local-gateway-machine.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../../../utils/view-state.js';
import { ResourceQueryController } from '../../shared/resource-query-controller.js';
import { encodeWorkerTerminalRef } from '../../terminal/split-view-model.js';

import { workspaceFields } from './workspace-effects.js';
import {
  attachablePanes,
  linkedPane,
  tmuxCommandTarget,
  tmuxPaneChatMessage,
  tmuxPaneLink,
  tmuxPaneTarget,
} from './workspace-terminal-model.js';
import { renderTmuxPanePicker } from './workspace-terminal-picker.js';
import { workspaceTerminalStyles } from './workspace-terminal-styles.js';

/** A node reports new panes within a few seconds. */
const LISTED_WITHIN_MS = 15_000;

@customElement('workspace-terminal')
export class WorkspaceTerminal extends LitElement {
  @property() sessionId = '';
  @property() executionNodeId = 'local';
  @property() sessionCwd = '';
  @property({ type: Boolean }) disableUrlSync = false;
  /** Link key of the shown pane; empty shows the first linked pane that runs. */
  @state() activeKey = '';
  @state() private picking = false;
  @state() private filter = '';
  @state() private busy = '';
  @state() private error = '';
  @state() private notice = '';
  private startedTimer?: ReturnType<typeof setTimeout>;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private stopState?: () => void;
  /** Panes started here, until the machine's inventory lists them or LISTED_WITHIN_MS passes. */
  private readonly started = new Map<string, TmuxWorkerRef>();
  private readonly detail = new ResourceQueryController<WorkbenchGetResult>(this);
  /** The chat's own machine, read by name: complete even when it has no enabled slot. */
  private readonly inventory = new ResourceQueryController<TmuxWorkerListResult>(this);
  /** Links to other machines. The farm read keeps one unreachable machine to its own row. */
  private readonly farmInventory = new ResourceQueryController<TmuxWorkerListResult>(this);
  readonly viewState = new ViewStateBindings(this, [
    viewBinding(
      workspaceFields.terminal,
      () => (this.disableUrlSync ? browserViewState.get(workspaceFields.terminal) : this.activeKey),
      (value) => {
        if (!this.disableUrlSync) this.activeKey = value;
      },
    ),
  ]);

  static styles = workspaceTerminalStyles;

  connectedCallback() {
    super.connectedCallback();
    this.stopState = subscribe(() => this.requestUpdate());
    // xterm loads with the first terminal, not with every chat.
    void import('../../terminal/terminal-view.js').catch((error: unknown) => {
      this.error = `The terminal viewer did not load: ${(error as Error).message}`;
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.stopState?.();
    clearTimeout(this.noticeTimer);
    this.forgetStarted();
  }

  private forgetStarted() {
    clearTimeout(this.startedTimer);
    this.started.clear();
  }

  /** Reads the links and panes again, for the Workspace refresh button. */
  refresh() {
    for (const read of [this.detail, this.inventory, this.farmInventory]) void read.retry();
  }

  /**
   * tmux inventory names machines, so a chat on the gateway's own node is found by machine id.
   * Empty while no slot names that machine.
   */
  get nodeId(): string {
    if (this.executionNodeId !== 'local') return this.executionNodeId;
    return resolveLocalGatewayMachine(getState().fleet?.slots) ?? '';
  }

  private get chatKey(): string {
    return `${this.executionNodeId}/${this.sessionId}`;
  }

  private get links(): readonly SessionTmuxLinkView[] {
    return this.detail.state.data?.detail.tmuxLinks ?? [];
  }

  private get workers(): readonly TmuxWorkerSummary[] {
    const { nodeId } = this;
    return [
      ...(this.inventory.state.data?.workers ?? []),
      ...(this.farmInventory.state.data?.workers ?? []).filter(({ ref }) => ref.nodeId !== nodeId),
    ];
  }

  private inventoryOf(link: SessionTmuxLinkView) {
    return link.executionNodeId === this.nodeId ? this.inventory : this.farmInventory;
  }

  protected willUpdate(changed: Map<string, unknown>) {
    const otherChat = ['sessionId', 'executionNodeId'].some((key) => changed.get(key));
    if (otherChat && this.hasUpdated) {
      this.activeKey = '';
      // The address may already name the pane chosen in the chat that opens.
      this.viewState.restore();
      this.picking = false;
      this.filter = '';
      this.error = '';
      this.notice = '';
      this.forgetStarted();
    }
    for (const [key, ref] of this.started)
      if (
        this.workers.some(
          (worker) => encodeWorkerTerminalRef(worker.ref) === encodeWorkerTerminalRef(ref),
        )
      )
        this.started.delete(key);
    if (!this.started.size) clearTimeout(this.startedTimer);
  }

  protected updated() {
    const { sessionId, executionNodeId } = this;
    this.detail.setQuery(
      sessionId
        ? resourceQuery<WorkbenchGetResult>(Methods.WORKBENCH_GET, {
            key: workbenchRowKey({ entity: 'native', executionNodeId, sessionId }),
          })
        : undefined,
    );
    const { nodeId } = this;
    this.inventory.setQuery(
      nodeId
        ? resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, { machines: [nodeId] })
        : undefined,
    );
    this.farmInventory.setQuery(
      this.links.some((link) => link.executionNodeId !== nodeId)
        ? resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {
            includeDisconnected: true,
          })
        : undefined,
    );
  }

  private paneFor(link: SessionTmuxLinkView): TmuxWorkerRef | undefined {
    return linkedPane(link, this.workers)?.ref ?? this.started.get(sessionTmuxLinkKey(link));
  }

  private get activeLink(): SessionTmuxLinkView | undefined {
    return (
      this.links.find((link) => sessionTmuxLinkKey(link) === this.activeKey) ??
      this.links.find((link) => this.paneFor(link)) ??
      this.links[0]
    );
  }

  /** One action at a time. `current` turns false once its answer belongs to another chat or farm. */
  private async act(name: string, action: (current: () => boolean) => Promise<void>) {
    if (this.busy) return;
    const chat = this.chatKey;
    const farm = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    const current = () =>
      this.isConnected &&
      chat === this.chatKey &&
      farm === getResourceWorkspaceKey() &&
      connection === gateway.resourceConnectionId;
    this.busy = name;
    this.error = '';
    try {
      await action(current);
    } catch (error) {
      if (current()) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = '';
    }
  }

  private showNotice(text: string) {
    this.notice = text;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => (this.notice = ''), 2500);
  }

  private async updateLinks(edit: Pick<NativeSessionTmuxLinksUpdateParams, 'add' | 'remove'>) {
    const { sessionId, executionNodeId } = this;
    await gateway.request(Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE, {
      sessionId,
      executionNodeId,
      ...edit,
    });
    await this.detail.retry();
  }

  private async link(ref: TmuxWorkerRef, role: SessionTmuxLinkInput['role']) {
    const link = tmuxPaneLink(ref, role);
    await this.updateLinks({ add: [link] });
    return sessionTmuxLinkKey(link);
  }

  private start() {
    return this.act('start', async (current) => {
      const { worker } = await gateway.request<TmuxWorkerCreateSessionResult>(
        Methods.TMUX_WORKER_CREATE_SESSION,
        { nodeId: this.nodeId, ...(this.sessionCwd ? { cwd: this.sessionCwd } : {}) },
      );
      // Never link to the chat or farm that took this one's place meanwhile.
      if (!current()) return;
      this.started.set(sessionTmuxLinkKey(tmuxPaneLink(worker, 'shell')), worker);
      clearTimeout(this.startedTimer);
      this.startedTimer = setTimeout(() => {
        // Never listed: it ended at once, or the machine stopped reporting. Say what is known.
        this.started.clear();
        void this.inventory.retry().then(() => this.requestUpdate());
      }, LISTED_WITHIN_MS);
      let key: string;
      try {
        key = await this.link(worker, 'shell');
      } catch (error) {
        this.forgetStarted();
        throw new Error(
          `Started ${tmuxPaneTarget(worker)}, but could not link it: ${(error as Error).message}. Use Attach existing to add it.`,
          { cause: error },
        );
      }
      if (current()) this.show(key);
    });
  }

  private attach(worker: TmuxWorkerSummary) {
    return this.act('attach', async (current) => {
      const key = await this.link(worker.ref, 'other');
      if (current()) this.show(key);
    });
  }

  private show(key: string) {
    this.activeKey = key;
    this.picking = false;
    this.filter = '';
  }

  /** Removes the link only; the tmux pane and its programs keep running. */
  private async removeLink({ executionNodeId, tmuxSession, window, pane }: SessionTmuxLinkView) {
    await this.updateLinks({ remove: [{ executionNodeId, tmuxSession, window, pane }] });
  }

  private unlink(link: SessionTmuxLinkView) {
    return this.act('unlink', async (current) => {
      await this.removeLink(link);
      if (!current()) return;
      this.activeKey = '';
      this.showNotice('Unlinked. The tmux pane keeps running.');
    });
  }

  private endSession(link: SessionTmuxLinkView, shown: TmuxWorkerSummary) {
    const { nodeId, session } = shown.ref;
    if (
      !window.confirm(
        `End tmux session "${session}" on ${nodeId}?\n\nEvery pane and any programs running in this session will stop.`,
      )
    )
      return;
    return this.act('end', async (current) => {
      const worker = linkedPane(link, (await this.inventoryOf(link).requireFresh()).workers);
      if (!worker?.canEndSession || !worker.pid || worker.pid !== shown.pid)
        throw new Error('The session changed. Check the current pane before ending it.');
      await gateway.request(Methods.TMUX_WORKER_END_SESSION, {
        worker: worker.ref,
        expectedPid: worker.pid,
      });
      if (!current()) return;
      this.activeKey = '';
      await this.removeLink(link);
    });
  }

  private copyTarget(ref: TmuxWorkerRef) {
    return this.act('copy', async () => {
      await copyTextToClipboard(tmuxCommandTarget(ref));
      this.showNotice('Copied tmux target');
    });
  }

  private sendTarget(ref: TmuxWorkerRef) {
    const { sessionId, executionNodeId } = this;
    return this.act('send', async (current) => {
      await gateway.request(Methods.NATIVE_SESSION_SEND, {
        sessionId,
        executionNodeId,
        commandId: crypto.randomUUID(),
        text: tmuxPaneChatMessage(ref),
      });
      if (current()) this.showNotice('Sent to chat');
    });
  }

  private renderToolbar(active: SessionTmuxLinkView | undefined, readOnly: boolean) {
    const full = this.links.length >= SESSION_TMUX_LINK_CAP;
    const blocked = readOnly || full || Boolean(this.busy) || !this.detail.actable || !this.nodeId;
    const why = full ? `A chat links at most ${SESSION_TMUX_LINK_CAP} panes; unlink one first` : '';
    return html`<div class="bar">
      ${this.links.map((link) => {
        const key = sessionTmuxLinkKey(link);
        const name = link.label ?? link.tmuxSession;
        return html`<button
          type="button"
          class="link"
          data-testid="workspace-terminal-link"
          aria-pressed=${link === active}
          title=${`${name} on ${link.executionNodeId} (${link.liveness})`}
          @click=${() => this.show(key)}
        >
          ${name}
        </button>`;
      })}
      <button
        type="button"
        data-testid="workspace-terminal-start"
        title=${why || `Start a terminal in ${this.sessionCwd || 'the home folder'}`}
        ?disabled=${blocked}
        @click=${() => void this.start()}
      >
        ${this.busy === 'start' ? 'Starting…' : 'Start terminal'}
      </button>
      <button
        type="button"
        data-testid="workspace-terminal-pick"
        title=${why || `Attach a tmux pane already running on ${this.nodeId}`}
        aria-expanded=${this.picking}
        ?disabled=${blocked && !this.picking}
        @click=${() => (this.picking = !this.picking)}
      >
        Attach existing
      </button>
    </div>`;
  }

  private renderPicker() {
    const { nodeId, sessionCwd: cwd, filter } = this;
    return renderTmuxPanePicker({
      nodeId,
      filter,
      panes: attachablePanes(this.workers, this.links, { nodeId, cwd, filter }),
      busy: Boolean(this.busy),
      read: this.inventory.state,
      onFilter: (value) => (this.filter = value),
      onAttach: (worker) => void this.attach(worker),
    });
  }

  private renderActive(link: SessionTmuxLinkView, readOnly: boolean) {
    const ref = this.paneFor(link);
    const worker = linkedPane(link, this.workers);
    const locked = readOnly || Boolean(this.busy);
    return html`<div class="bar">
        <code class="target" data-testid="workspace-terminal-target"
          >${ref ? tmuxPaneTarget(ref) : (link.label ?? link.tmuxSession)}</code
        >
        ${ref
          ? html`<button
                type="button"
                data-testid="workspace-terminal-copy"
                title=${`Copy ${tmuxCommandTarget(ref)}, the target tmux commands take after -t`}
                @click=${() => void this.copyTarget(ref)}
              >
                Copy target
              </button>
              <button
                type="button"
                data-testid="workspace-terminal-send"
                title="Tell this chat's agent to run its commands in this pane"
                ?disabled=${locked}
                @click=${() => void this.sendTarget(ref)}
              >
                Send to chat
              </button>`
          : nothing}
        <button
          type="button"
          data-testid="workspace-terminal-unlink"
          title="Remove from this chat; the tmux pane keeps running"
          ?disabled=${locked}
          @click=${() => void this.unlink(link)}
        >
          Unlink
        </button>
        ${worker?.canEndSession
          ? html`<button
              type="button"
              class="danger"
              data-testid="workspace-terminal-end"
              title="Stop this tmux session and its programs"
              ?disabled=${locked}
              @click=${() => void this.endSession(link, worker)}
            >
              End tmux
            </button>`
          : nothing}
      </div>
      ${worker
        ? html`<terminal-view
            quiet-chrome
            .workerRefJson=${encodeWorkerTerminalRef(worker.ref)}
            @terminal-close=${() => void this.unlink(link)}
          ></terminal-view>`
        : html`<p class="empty" role="status">${this.absence(ref)}</p>`}`;
  }

  /** Why no terminal shows. The gateway attaches only panes its inventory lists. */
  private absence(started: TmuxWorkerRef | undefined): string {
    const { state: read } = this.activeLink ? this.inventoryOf(this.activeLink) : this.inventory;
    if (started) return 'Opening the new terminal…';
    if (!read.data) return read.error?.message ?? 'Reading tmux panes…';
    // The farm read leaves out a machine that is not connected; its panes may well still run.
    const machine = this.activeLink?.executionNodeId;
    const node = read.data.nodes.find(({ nodeId }) => nodeId === machine);
    if (read.error || !node?.ok)
      return read.error?.message ?? node?.error ?? `${machine} is not reporting its tmux panes.`;
    return 'This pane is not running. Unlink it, or start a new terminal.';
  }

  private renderEmpty() {
    const { data, error } = this.detail.state;
    if (!data)
      return html`<p class="empty">
        ${error?.message ?? 'Reading linked panes…'}
        ${error
          ? html`<button type="button" @click=${() => void this.detail.retry()}>Retry</button>`
          : nothing}
      </p>`;
    if (!this.nodeId && getState().fleet)
      return html`<p class="empty">
        This chat runs on the gateway's own machine, which has no farm slot. Its tmux panes are only
        listed once it has one.
      </p>`;
    return html`<p class="empty" data-testid="workspace-terminal-empty">
      No tmux pane is linked to this chat. Start a terminal in its folder, or attach a running pane
      to follow it here while you chat.
    </p>`;
  }

  render() {
    if (gateway.connectionState === 'connected' && !gateway.isGlobalAdmin)
      return html`<p class="empty">Live terminals need a farm admin sign-in.</p>`;
    const readOnly = !gateway.isGlobalAdmin;
    const active = this.activeLink;
    return html`${this.renderToolbar(active, readOnly)}
    ${this.error ? html`<div class="bar" role="alert">${this.error}</div>` : nothing}
    ${this.notice ? html`<div class="bar meta" role="status">${this.notice}</div>` : nothing}
    ${this.picking ? this.renderPicker() : nothing}
    ${active ? this.renderActive(active, readOnly) : this.renderEmpty()}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'workspace-terminal': WorkspaceTerminal;
  }
}
