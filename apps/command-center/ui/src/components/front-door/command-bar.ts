import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import type { ConfigProjectsResult } from '@farmslot/protocol';

import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { projectsQuery } from '../../state.js';
import { shortcutHint, subscribeShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';
import { navigateHash } from '../../utils/url-state.js';
import { openFrontDoor } from '../app-shell/front-door.js';
import type { AppShellHost } from '../app-shell/types.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { nativeSessionHref } from '../terminal/split-view-model.js';

import {
  type CommandIntent,
  commandIntent,
  projectForRef,
  type TicketRef,
  withoutTicket,
} from './command-bar-model.js';
import { commandBarStyles } from './command-bar-styles.js';
import { CommandJumps } from './command-jumps.js';
import { captureIdea } from './ideas-actions.js';
import { sendToLead } from './lead-delivery.js';
import { LeadModeController } from './lead-mode-controller.js';
import { findLead, type LeadSessions } from './lead-mode-model.js';

export type CommandBarMode = 'chat' | 'idea';

/** Text not sent yet, shared by Home's bar and the one over other pages. Never for another farm. */
let draft = { farm: '', text: '' };

/**
 * The Command Bar. Plain words go to the lead, tickets become a dispatch card, `/idea` saves an
 * Idea and `>` opens a shell. Fires `done` when what it started took over the screen.
 */
@customElement('command-bar')
export class CommandBar extends LitElement {
  @property({ attribute: false }) shell?: AppShellHost;
  @property({ attribute: false }) sessions: LeadSessions = new Map();
  @state() private text = '';
  @state() private mode: CommandBarMode = 'chat';
  @state() private busy = false;
  @state() private error = '';
  @state() private notice?: { text: string; href: string; link: string };
  /** Tickets picked out of a message, or a pasted list the operator chose to send as words. */
  @state() private picked?: readonly TicketRef[];
  @state() private asMessage = false;
  @state() private allDispatched = false;
  @state() private cardReady = false;
  private intent: CommandIntent = { kind: 'empty' };
  private stopHints?: () => void;
  private readonly lead = new LeadModeController(this);
  private readonly projects = new ResourceQueryController<ConfigProjectsResult>(this);
  private readonly jumps = new CommandJumps(this);
  @query('textarea') private field!: HTMLTextAreaElement;

  static styles = commandBarStyles;

  override connectedCallback(): void {
    super.connectedCallback();
    if (draft.farm === getResourceWorkspaceKey()) this.text = draft.text;
    this.stopHints = subscribeShortcutBindings(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopHints?.();
  }

  get currentMode(): CommandBarMode {
    return this.mode;
  }

  async focusBar(mode: CommandBarMode): Promise<void> {
    this.mode = mode;
    await this.updateComplete;
    this.field.focus();
  }

  private get cardRefs(): readonly TicketRef[] | undefined {
    if (this.mode === 'idea') return undefined;
    if (this.picked) return this.picked;
    return this.intent.kind === 'dispatch' && !this.asMessage ? this.intent.refs : undefined;
  }

  protected override willUpdate(changed: PropertyValues): void {
    if (changed.has('text')) {
      this.intent = commandIntent(this.text);
      draft = { farm: getResourceWorkspaceKey() ?? '', text: this.text };
      if (this.intent.kind !== 'empty') this.projects.setQuery(projectsQuery);
    }
    if (!this.cardReady && this.cardRefs) void this.load('card');
    if (this.lead.lead.mode === 'off') void this.load('launcher');
  }

  protected override updated(changed: PropertyValues): void {
    if (!changed.has('text')) return;
    this.field.style.height = 'auto';
    this.field.style.height = `${this.field.scrollHeight}px`;
  }

  private async load(part: 'card' | 'launcher'): Promise<void> {
    try {
      if (part === 'launcher') await import('./new-chat-launcher.js');
      else {
        await import('./dispatch-card.js');
        this.cardReady = true;
      }
    } catch (error) {
      this.error = `This part did not load: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private type(text: string): void {
    this.text = text;
    this.error = '';
    this.notice = undefined;
    this.picked = undefined;
    this.allDispatched = false;
    if (!text.trim()) this.asMessage = false;
  }

  private done(): void {
    this.dispatchEvent(new CustomEvent('done'));
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const text = this.text.trim();
    if (this.allDispatched) {
      this.type('');
      return;
    }
    if (this.cardRefs) {
      await this.renderRoot.querySelector('dispatch-card')?.dispatch();
      return;
    }
    const intent: CommandIntent = this.mode === 'idea' ? { kind: 'idea', text } : this.intent;
    if (intent.kind === 'empty') return;
    if (intent.kind === 'shell') {
      this.type('');
      openFrontDoor('shell', intent.node);
      return;
    }
    if (intent.kind === 'idea' && !intent.text) {
      this.type('');
      this.mode = 'idea';
      return;
    }
    this.busy = true;
    this.error = '';
    this.notice = undefined;
    try {
      if (intent.kind === 'idea') await this.capture(intent.text);
      else await this.send(text);
    } catch (error) {
      // The words stay in the bar for another try.
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private async capture(text: string): Promise<void> {
    const item = await captureIdea(text);
    this.type('');
    this.mode = 'chat';
    this.notice = {
      text: `Captured “${item.title}”.`,
      href: `#plan?tab=ideas&item=${encodeURIComponent(item.id)}`,
      link: 'Open idea',
    };
  }

  private async send(text: string): Promise<void> {
    const { shell } = this;
    const { lead } = this.lead;
    if (!shell) return;
    if (lead.mode === 'off') {
      const launcher = this.renderRoot.querySelector('new-chat-launcher');
      if (!launcher) throw new Error('New Chat is still loading. Try again.');
      const { session, unsent } = await launcher.start(text);
      const href = nativeSessionHref(session);
      if (unsent !== undefined) {
        this.notice = { text: 'The chat started.', href, link: 'Open chat' };
        throw new Error(`Your message was not sent: ${unsent}`);
      }
      this.type('');
      this.done();
      navigateHash(href);
      return;
    }
    await sendToLead(shell, lead, this.sessions, text);
    this.type('');
    if (lead.mode === 'copilot') {
      this.done();
      return;
    }
    const session = findLead(lead, this.sessions);
    this.notice = {
      text: `Sent to ${this.lead.view(this.sessions).tag}.`,
      href: nativeSessionHref(session ?? { ...lead, id: lead.sessionId }),
      link: 'Open chat',
    };
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      void this.submit();
    } else if (event.key === 'Backspace' && this.mode === 'idea' && !this.text) {
      this.mode = 'chat';
    } else if (event.key === 'ArrowDown' && this.field.selectionStart === this.text.length) {
      const first = this.renderRoot.querySelector<HTMLElement>('.jump');
      if (!first) return;
      event.preventDefault();
      first.focus();
    }
  }

  private toggleIdea(): void {
    void this.focusBar(this.mode === 'idea' ? 'chat' : 'idea');
  }

  private renderChips() {
    const idea = this.mode === 'idea';
    const chip = (label: string, id: string, pressed: boolean | undefined, act: () => void) =>
      html`<button
        type="button"
        class="btn quiet chip"
        data-testid=${`command-bar-${label.toLowerCase()}`}
        aria-pressed=${pressed === undefined ? nothing : String(pressed)}
        @click=${act}
      >
        ${label} <kbd>${shortcutHint(id)}</kbd>
      </button>`;
    return html`${chip('Chat', 'global.commandBar', !idea, () => void this.focusBar('chat'))}
    ${chip('Idea', 'global.captureIdea', idea, () => this.toggleIdea())}
    ${chip('Shell', 'global.quickShell', undefined, () => openFrontDoor('shell'))}
    ${chip('Fleet', 'global.fleetHealth', undefined, () => openFrontDoor('fleet'))}`;
  }

  private renderCard(refs: readonly TicketRef[]) {
    if (!this.cardReady) return html`<p class="panel muted">Loading the dispatch card…</p>`;
    return html`<dispatch-card
      class="panel"
      data-testid="dispatch-card"
      .refs=${refs}
      @dispatched=${() => {
        this.allDispatched = true;
        draft = { farm: '', text: '' };
      }}
      @remove-ref=${({ detail }: CustomEvent<string>) => {
        const left = refs.filter((ref) => ref.id !== detail);
        if (this.picked) this.picked = left.length ? left : undefined;
        else this.type(withoutTicket(this.intent, detail));
      }}
      @as-message=${() => {
        if (this.allDispatched) this.type('');
        else {
          this.picked = undefined;
          this.asMessage = true;
        }
        this.field.focus();
      }}
    ></dispatch-card>`;
  }

  /** Tickets named in a message, offered only when a project here owns them. */
  private renderOffer() {
    const { intent } = this;
    if (intent.kind !== 'chat' && intent.kind !== 'dispatch') return nothing;
    const { data } = this.projects.state;
    const refs = intent.refs.filter(
      (ref) => ref.kind === 'pr' || projectForRef(ref, data?.projects ?? []),
    );
    if (!refs.length) return nothing;
    return html`<button
      type="button"
      class="btn"
      data-testid="command-bar-offer-dispatch"
      @click=${() => {
        this.picked = refs;
      }}
    >
      Dispatch ${refs.length === 1 ? refs[0]?.id : `${refs.length} tickets`}
    </button>`;
  }

  private renderJumps() {
    const { shell } = this;
    if (!shell || this.mode === 'idea' || this.intent.kind !== 'chat') return nothing;
    return this.jumps.render(shell, this.text, {
      picked: () => {
        this.type('');
        this.done();
      },
      left: () => this.field.focus(),
    });
  }

  private hint(): string {
    if (this.mode === 'idea' || this.intent.kind === 'idea')
      return 'Saved as Captured. No session starts.';
    if (this.cardRefs) return 'Each ticket gets its own run.';
    if (this.intent.kind === 'shell') return 'Opens a tmux shell on a node.';
    return this.lead.view(this.sessions).route;
  }

  private submitLabel(): string {
    if (this.busy) return 'Working…';
    if (this.mode === 'idea' || this.intent.kind === 'idea') return 'Capture';
    return this.intent.kind === 'shell' ? 'Open shell' : this.lead.view(this.sessions).submit;
  }

  override render() {
    const { mode, cardRefs, notice } = this;
    const { tag, placeholder } = this.lead.view(this.sessions);
    const idea = mode === 'idea';
    return html`<div class="bar" data-testid="command-bar" data-mode=${mode}>
      <div class="entry">
        <span class="tag accent">${idea ? 'Idea' : tag}</span>
        <textarea
          rows="1"
          data-overlay-field
          data-testid="command-bar-input"
          aria-label=${idea ? 'Idea' : 'Command Bar'}
          placeholder=${idea ? 'Describe the idea. The first line is its title.' : placeholder}
          .value=${this.text}
          ?readonly=${this.busy}
          @focus=${() => this.jumps.load()}
          @input=${() => this.type(this.field.value)}
          @keydown=${(event: KeyboardEvent) => this.onKeyDown(event)}
        ></textarea>
        ${cardRefs
          ? nothing
          : html`<button
              type="button"
              class="btn primary"
              data-testid="command-bar-submit"
              ?disabled=${this.busy || !this.text.trim()}
              @click=${() => void this.submit()}
            >
              ${this.submitLabel()}
            </button>`}
      </div>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${notice
        ? html`<p class="notice" role="status" data-testid="command-bar-notice">
            ${notice.text} <a href=${notice.href} @click=${() => this.done()}>${notice.link}</a>
          </p>`
        : nothing}
      ${cardRefs ? this.renderCard(cardRefs) : this.renderJumps()}
      ${!cardRefs && !idea && this.lead.lead.mode === 'off'
        ? html`<new-chat-launcher class="panel" ?disabled=${this.busy}></new-chat-launcher>`
        : nothing}
      <div class="row">
        ${this.renderChips()} ${cardRefs || idea ? nothing : this.renderOffer()}
        <span class="muted grow">${this.hint()}</span>
      </div>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'command-bar': CommandBar;
  }
}
