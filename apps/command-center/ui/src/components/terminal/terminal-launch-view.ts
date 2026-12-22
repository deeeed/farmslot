import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  launchFoldersFor,
  Methods,
  type NodesListResult,
  type TmuxWorkerCreateSessionResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../chat/native-session-view.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState, subscribe } from '../../state.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { launchNodeId, readLaunchMemory, rememberLaunch } from '../../utils/launch-memory.js';
import { subscribeOperatorPrefs } from '../../utils/operator-prefs.js';
import { buildHash, hashParams, navigateHash } from '../../utils/url-state.js';
import { renderChatGlyph } from '../shared/chat-icon.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import { planningChoiceStyles } from '../shared/planning-controls.js';
import { recentFolderStyles, renderRecentFolders } from '../shared/recent-folders.js';
import { canActOn, ResourceQueryController } from '../shared/resource-query-controller.js';

import { encodeWorkerRouteParam } from './split-view-model.js';

/** The home folder of whichever machine the terminal starts on. */
const HOME = '~';

/** One entry point; native creation/conversation stays in the shipped shared launcher. */
@customElement('terminal-launch-view')
export class TerminalLaunchView extends LitElement {
  @property() selection = '';
  @state() private busy = false;
  @state() private error = '';
  /** The folder being typed; the address holds it once the field is left. */
  @state() private cwdDraft?: string;
  @state() private memory = readLaunchMemory();
  private stops: Array<() => void> = [];
  connectedCallback() {
    super.connectedCallback();
    const update = () => {
      this.memory = readLaunchMemory();
      this.requestUpdate();
    };
    update();
    this.stops = [subscribe(update), subscribeOperatorPrefs(update)];
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    this.stops.forEach((stop) => stop());
  }
  private readonly nodes = new ResourceQueryController<NodesListResult>(this);

  static styles = [
    planningChoiceStyles,
    recentFolderStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
        color: ${unsafeCSS(colors.textPrimary)};
        font-family: ${unsafeCSS(fonts.mono)};
      }
      .toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 16px;
        padding: 12px 16px;
        border-bottom: 1px solid #2a2a44;
        flex-shrink: 0;
      }
      a {
        color: ${unsafeCSS(colors.accent)};
        font-size: 12px;
      }
      native-session-view {
        flex: 1;
        min-height: 0;
      }
      .terminal-form {
        padding: 24px;
        max-width: 520px;
      }
      .field {
        display: grid;
        gap: 8px;
        margin-bottom: 16px;
        font-size: 12px;
      }
      .terminal-form .choice-button {
        max-width: 100%;
        padding: 6px 12px;
        overflow-wrap: anywhere;
      }
      .folder-entry {
        display: flex;
        gap: 6px;
      }
      .machine-meta {
        margin-bottom: 12px;
        font-size: 12px;
        color: ${unsafeCSS(colors.textSecondary)};
      }
      .machine-meta span {
        color: ${unsafeCSS(colors.textPrimary)};
      }
      input {
        flex: 1;
        min-width: 0;
        font: inherit;
        color: inherit;
        padding: 8px;
        border: 1px solid #2a2a44;
        border-radius: 5px;
        background: ${unsafeCSS(colors.bgSurface)};
      }
      input:focus-visible {
        outline: 2px solid ${unsafeCSS(colors.accent)};
      }
      button {
        font: inherit;
        color: inherit;
        padding: 8px 12px;
        border: 1px solid #2a2a44;
        border-radius: 5px;
        background: ${unsafeCSS(colors.bgSurface)};
        cursor: pointer;
      }
      button:focus-visible {
        outline: 2px solid ${unsafeCSS(colors.accent)};
        outline-offset: 1px;
      }
      button:disabled {
        opacity: 0.5;
        cursor: default;
      }
      .notice {
        min-height: 36px;
        font-size: 12px;
        color: ${unsafeCSS(colors.statusWarn)};
      }
    `,
  ];

  private get params() {
    return new URLSearchParams(this.selection);
  }
  private get transport() {
    return this.params.get('transport') === 'tmux' ? 'tmux' : 'native';
  }
  private get machines() {
    const filters = getState().globalFilters.machines;
    return (this.nodes.state.data?.nodes ?? []).filter(
      (node) => !filters.length || filters.includes(node.machine),
    );
  }
  private get machine() {
    const requested = this.params.get('executionNodeId');
    if (requested) return launchNodeId(requested);
    const last = this.machines.find((node) => node.machine === this.memory.lastNodeId);
    return (last ?? this.machines[0])?.machine ?? '';
  }
  private get recentFolders() {
    return launchFoldersFor(this.memory, this.machine);
  }
  /** What the field shows: the text being typed, else the address, else the last folder used. */
  private get shownCwd() {
    return this.cwdDraft ?? this.params.get('cwd') ?? this.recentFolders[0]?.path ?? '';
  }

  private get cwd() {
    return this.shownCwd.trim();
  }

  private get unavailableReason() {
    if (this.nodes.state.status === 'loading') return 'Loading machines…';
    if (!this.machine) return 'No connected machine is available.';
    if (!this.machines.some((node) => node.machine === this.machine))
      return (this.nodes.state.data?.nodes ?? []).some((node) => node.machine === this.machine)
        ? 'Selected machine is outside the Machines filter.'
        : 'Selected machine is not connected.';
    return '';
  }

  protected willUpdate(changed: Map<string, unknown>) {
    if (changed.has('selection')) this.cwdDraft = undefined;
  }
  protected updated() {
    this.nodes.setQuery(
      this.transport === 'tmux' ? resourceQuery<NodesListResult>(Methods.NODES_LIST) : undefined,
    );
  }
  private navigate(transport: string, machine?: string) {
    // The native launcher updates the address without remounting this wrapper.
    const params = hashParams();
    // A folder goes along with its machine. Without one, Chat picks from the machines it can use.
    if (transport === 'native' && params.get('transport') === 'tmux' && params.get('cwd')) {
      this.nameMachine(params);
      // Chat takes a folder typed or picked here as a custom one: it knows only its workspaces.
      if (!params.has('custom')) params.set('custom', 'true');
    }
    params.set('view', 'new');
    params.set('transport', transport);
    params.delete('sessionId');
    if (machine && machine !== launchNodeId(params.get('executionNodeId') ?? this.machine)) {
      params.set('executionNodeId', machine);
      params.delete('cwd');
      params.delete('custom');
    } else if (machine) {
      // Clicking the machine already shown makes it chosen, so Chat keeps it too.
      this.nameMachine(params);
    }
    this.error = '';
    navigateHash(buildHash('terminal', params));
  }
  /** Puts the machine shown in the address, unless one is already named there. */
  private nameMachine(params: URLSearchParams) {
    if (this.machine && !params.get('executionNodeId')) params.set('executionNodeId', this.machine);
  }
  private recordCwd() {
    const params = hashParams();
    // An emptied field means the home folder, not the remembered one.
    const cwd = this.cwd || HOME;
    if (cwd === params.get('cwd')) return;
    params.set('cwd', cwd);
    this.nameMachine(params);
    params.delete('custom');
    navigateHash(buildHash('terminal', params));
  }
  private pickFolder(path: string) {
    this.cwdDraft = path;
    this.error = '';
    this.recordCwd();
  }
  private async createTerminal() {
    if (
      this.busy ||
      !this.nodes.belongsToWorkspace ||
      !canActOn(this.nodes.state) ||
      !this.machines.some((node) => node.machine === this.machine)
    )
      return;
    const selection = location.hash;
    const workspace = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    const { machine, cwd } = this;
    this.busy = true;
    this.error = '';
    try {
      const { worker } = await gateway.request<TmuxWorkerCreateSessionResult>(
        Methods.TMUX_WORKER_CREATE_SESSION,
        { nodeId: machine, ...(cwd ? { cwd } : {}) },
      );
      if (
        !this.isConnected ||
        location.hash !== selection ||
        workspace !== getResourceWorkspaceKey() ||
        connection !== gateway.resourceConnectionId
      )
        return;
      void rememberLaunch(machine, cwd || HOME);
      navigateHash(
        buildHash('terminal', new URLSearchParams({ worker: encodeWorkerRouteParam(worker) })),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A refused request created nothing; any other failure may have.
      const refused = error instanceof Error && 'code' in error && error.code === 'INVALID_PARAMS';
      this.error = refused
        ? message
        : `${message}. Check the session list before creating another terminal.`;
    } finally {
      this.busy = false;
    }
  }
  private renderMachine(disabled: boolean) {
    const names = this.machines.map((node) => node.machine);
    if (names.length === 1 && names[0] === this.machine)
      return html`<div class="machine-meta" data-testid="terminal-launch-machine-meta">
        Machine: <span>${this.machine}</span>
      </div>`;
    return html`<div class="field" role="group" aria-label="Machine">
      <span>Machine</span>
      ${renderChoiceButtons({
        options: names,
        value: this.machine,
        testId: 'terminal-launch-machine',
        disabled,
        onSelect: (machine) => this.navigate('tmux', machine),
      })}
    </div>`;
  }
  private renderFolder() {
    return html`<div class="field">
      <label for="terminal-launch-cwd">Working directory</label>
      <div class="folder-entry">
        <button
          type="button"
          data-testid="terminal-launch-home"
          title="Home folder"
          aria-label="Use the home folder"
          aria-pressed=${String(this.cwd === HOME)}
          ?disabled=${this.busy}
          @click=${() => this.pickFolder(HOME)}
        >
          ~
        </button>
        <input
          id="terminal-launch-cwd"
          data-testid="terminal-launch-cwd"
          spellcheck="false"
          autocapitalize="off"
          placeholder="~ (home folder)"
          .value=${this.shownCwd}
          ?disabled=${this.busy}
          @input=${(event: Event) => (this.cwdDraft = (event.target as HTMLInputElement).value)}
          @change=${() => this.recordCwd()}
        />
      </div>
      ${renderRecentFolders({
        folders: this.recentFolders.filter((folder) => folder.path !== HOME),
        nodeId: this.machine,
        selected: this.cwd,
        disabled: this.busy,
        testId: 'terminal-launch-recent',
        onPick: (path) => this.pickFolder(path),
      })}
    </div>`;
  }
  render() {
    const params = this.params;
    return html`
      <div class="toolbar">
        <a href="#terminal">← Sessions</a>
        ${renderChoiceButtons({
          options: ['native', 'tmux'],
          labels: { native: html`${renderChatGlyph(11)} Chat`, tmux: 'CLI Terminal' },
          value: this.transport,
          testId: 'terminal-launch-transport',
          disabled: this.busy,
          onSelect: (value) => this.navigate(value),
        })}
      </div>
      ${this.transport === 'native'
        ? html`<native-session-view
            navigationRoute="terminal"
            .initialSessionId=${params.get('sessionId') ?? ''}
            .initialExecutionNodeId=${params.get('executionNodeId') ?? ''}
          ></native-session-view>`
        : html` <div class="terminal-form">
            ${this.renderMachine(this.busy || !canActOn(this.nodes.state))} ${this.renderFolder()}
            <div class="notice" role="status" aria-live="polite">
              ${this.error || this.nodes.state.error?.message || this.unavailableReason}
            </div>
            <button
              data-testid="terminal-create"
              ?disabled=${this.busy ||
              !this.nodes.belongsToWorkspace ||
              !canActOn(this.nodes.state) ||
              !this.machines.some((node) => node.machine === this.machine)}
              @click=${() => this.createTerminal()}
            >
              ${this.busy ? 'Starting…' : 'Start terminal'}
            </button>
          </div>`}
    `;
  }
}
