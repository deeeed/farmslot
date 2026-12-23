import { html, LitElement, nothing } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import type { ConfigProjectsResult } from '@farmslot/protocol';

import { projectsQuery } from '../../state.js';
import { shortcutHint, subscribeShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';
import { navigateHash } from '../../utils/url-state.js';
import { openFrontDoor } from '../app-shell/front-door.js';
import type { AppShellHost } from '../app-shell/types.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { nativeSessionHref } from '../terminal/split-view-model.js';

import { type BarDraft, currentDraft, subscribeDraft, updateDraft } from './bar-draft.js';
import {
  type CommandIntent,
  commandIntent,
  mayBeTickets,
  ownedJiraKeys,
  projectForRef,
  type TicketRef,
  withoutTicket,
} from './command-bar-model.js';
import { commandBarStyles } from './command-bar-styles.js';
import { currentBatch, hasRun, keepOutcomes, subscribeBatch } from './dispatch-batch.js';
import { captureIdea } from './ideas-actions.js';
import { sendToChat, sendToLead } from './lead-delivery.js';
import { LeadModeController } from './lead-mode-controller.js';
import { findLead, leadSessionLabel, type LeadSessions } from './lead-mode-model.js';
import { requireSameFarm, sameFarm } from './same-farm.js';

export type CommandBarMode = 'chat' | 'idea';

/**
 * The Command Bar. Plain words go to the lead, tickets become a dispatch card, `/idea` saves an
 * Idea and `>` opens a shell. Fires `done` when what it started took over the screen.
 */
@customElement('command-bar')
export class CommandBar extends LitElement {
  @property({ attribute: false }) shell?: AppShellHost;
  @property({ attribute: false }) sessions: LeadSessions = new Map();
  @state() private mode: CommandBarMode = 'chat';
  @state() private loadError = '';
  @state() private cardReady = false;
  private intent: CommandIntent = { kind: 'empty' };
  /** The text the field's height was last set for. */
  private sized = '';
  private stops: Array<() => void> = [];
  private readonly lead = new LeadModeController(this);
  private readonly projects = new ResourceQueryController<ConfigProjectsResult>(this);
  @query('textarea') private field!: HTMLTextAreaElement;

  static styles = commandBarStyles;

  override connectedCallback(): void {
    super.connectedCallback();
    this.projects.setQuery(projectsQuery);
    this.stops = [
      subscribeShortcutBindings(() => this.requestUpdate()),
      subscribeBatch(() => this.requestUpdate()),
      subscribeDraft(() => this.requestUpdate()),
    ];
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stops.forEach((stop) => stop());
    // A finished card is done with once it is closed; one still starting is shown again.
    if (this.allDispatched) this.type('');
    updateDraft(currentDraft(), { notice: undefined });
  }

  private get text(): string {
    return currentDraft().text;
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
    const { picked, asMessage } = currentDraft();
    if (picked) return picked;
    return this.intent.kind === 'dispatch' && !asMessage ? this.intent.refs : undefined;
  }

  /** Every ticket on the card has its run. */
  private get allDispatched(): boolean {
    return Boolean(this.cardRefs?.every((ref) => hasRun(ref.id))) && !currentBatch().busy;
  }

  /** A message on its way, or tickets being started. The text stays as it is until then. */
  private get working(): boolean {
    return currentDraft().busy || currentBatch().busy;
  }

  protected override willUpdate(): void {
    this.intent = this.read(this.text);
    if (!this.cardReady && this.cardRefs) void this.load('card');
    if (this.lead.lead.mode === 'off') void this.load('launcher');
  }

  protected override updated(): void {
    if (this.sized === this.text) return;
    this.sized = this.text;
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
      this.loadError = `This part did not load: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private read(text: string): CommandIntent {
    return commandIntent(text, ownedJiraKeys(this.projects.state.data?.projects ?? []));
  }

  private type(text: string): void {
    const draft = currentDraft();
    const intent = this.read(text);
    keepOutcomes('refs' in intent ? intent.refs.map((ref) => ref.id) : []);
    updateDraft(draft, {
      text,
      error: '',
      notice: undefined,
      picked: undefined,
      asMessage: draft.asMessage && text.trim() !== '',
    });
  }

  /** Opens the new chat, unless the operator closed the bar and went on with something else. */
  private leaveFor(href: string): void {
    if (!this.isConnected) return;
    this.done();
    navigateHash(href);
  }

  private done(): void {
    this.dispatchEvent(new CustomEvent('done'));
  }

  private async submit(): Promise<void> {
    if (this.working) return;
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
    const draft = currentDraft();
    updateDraft(draft, { busy: true, error: '', notice: undefined });
    try {
      if (intent.kind === 'chat' && (await this.becameTickets(text))) return;
      const notice =
        intent.kind === 'idea' ? await this.capture(intent.text) : await this.send(text, draft);
      // The next list of tickets starts anew, whatever became of this one.
      if (draft === currentDraft()) keepOutcomes([]);
      updateDraft(draft, {
        text: '',
        notice,
        picked: undefined,
        asMessage: false,
        started: undefined,
      });
    } catch (error) {
      // The words stay in the bar for another try.
      updateDraft(draft, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      updateDraft(draft, { busy: false });
    }
  }

  /** `TEAM-7` alone waits for the projects: it is a ticket when one owns it, and then not sent. */
  private async becameTickets(text: string): Promise<boolean> {
    if (currentDraft().asMessage || this.projects.state.data || !mayBeTickets(text)) return false;
    try {
      await this.projects.requireFresh();
    } catch (error) {
      throw new Error(`Whether ${text} is a ticket could not be read. Try again.`, {
        cause: error,
      });
    }
    return this.read(text).kind === 'dispatch';
  }

  private async capture(text: string): Promise<BarDraft['notice']> {
    const item = await captureIdea(text);
    this.mode = 'chat';
    return {
      text: `Captured “${item.title}”.`,
      href: `#plan?tab=ideas&item=${encodeURIComponent(item.id)}`,
      link: 'Open idea',
    };
  }

  /** Sends the text to the lead, and says where it went when this page stays in front. */
  private async send(text: string, draft: Readonly<BarDraft>): Promise<BarDraft['notice']> {
    const { shell } = this;
    if (!shell) throw new Error('Command Center is still loading. Try again.');
    const current = sameFarm();
    const lead = await this.lead.confirmed();
    requireSameFarm(current);
    if (lead.mode === 'off') {
      const launcher = this.renderRoot.querySelector('new-chat-launcher');
      if (!draft.started && !launcher) throw new Error('New Chat is still loading. Try again.');
      const session = draft.started ?? (await launcher?.start());
      if (!session) throw new Error('The chat did not start. Try again.');
      updateDraft(draft, { started: session });
      await sendToChat({ sessionId: session.id, executionNodeId: session.executionNodeId }, text);
      this.leaveFor(nativeSessionHref(session));
      return undefined;
    }
    await sendToLead(shell, lead, this.sessions, text);
    if (lead.mode === 'copilot') {
      this.done();
      return undefined;
    }
    const session = findLead(lead, this.sessions);
    return {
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
      @remove-ref=${({ detail }: CustomEvent<string>) => {
        const left = refs.filter((ref) => ref.id !== detail);
        const draft = currentDraft();
        if (draft.picked) updateDraft(draft, { picked: left.length ? left : undefined });
        else this.type(withoutTicket(this.intent, detail));
      }}
      @as-message=${() => {
        if (this.allDispatched) this.type('');
        else updateDraft(currentDraft(), { picked: undefined, asMessage: true });
        this.field.focus();
      }}
    ></dispatch-card>`;
  }

  /** Where a new chat starts, or the one that did and still waits for its opening message. */
  private renderNewChat() {
    const { started, busy } = currentDraft();
    if (!started)
      return html`<new-chat-launcher class="panel" ?disabled=${busy}></new-chat-launcher>`;
    return html`<div class="panel row" data-testid="new-chat-started">
      <span class="grow">
        <a href=${nativeSessionHref(started)} @click=${() => this.done()}
          >${leadSessionLabel(started)}</a
        >
        started (${[started.runner, started.model].filter(Boolean).join(' · ')}). Your message goes
        there.
      </span>
      <button
        type="button"
        class="btn"
        ?disabled=${busy}
        @click=${() => updateDraft(currentDraft(), { started: undefined, error: '' })}
      >
        Start another chat instead
      </button>
    </div>`;
  }

  /** Tickets named in a message, offered only when a project here owns them. */
  private renderOffer() {
    const { intent } = this;
    if (intent.kind !== 'chat' && intent.kind !== 'dispatch') return nothing;
    const { data } = this.projects.state;
    const refs = intent.refs.filter(
      (ref) => ref.kind === 'pr' || projectForRef(ref, data?.projects ?? []),
    );
    if (!refs.length) {
      if (data || currentDraft().asMessage || !mayBeTickets(this.text)) return nothing;
      return html`<button
        type="button"
        class="btn"
        @click=${() => updateDraft(currentDraft(), { asMessage: true, error: '' })}
      >
        Treat as a message
      </button>`;
    }
    return html`<button
      type="button"
      class="btn"
      data-testid="command-bar-offer-dispatch"
      @click=${() => {
        updateDraft(currentDraft(), { picked: refs });
      }}
    >
      Dispatch ${refs.length === 1 ? refs[0]?.id : `${refs.length} tickets`}
    </button>`;
  }

  private hint(): string {
    if (this.mode === 'idea' || this.intent.kind === 'idea')
      return 'Saved as Captured. No session starts.';
    if (this.cardRefs) return 'Each ticket gets its own run.';
    if (this.intent.kind === 'shell') return 'Opens a tmux shell on a node.';
    return this.lead.view(this.sessions).route;
  }

  private submitLabel(): string {
    if (currentDraft().busy) return 'Working…';
    if (this.mode === 'idea' || this.intent.kind === 'idea') return 'Capture';
    return this.intent.kind === 'shell' ? 'Open shell' : this.lead.view(this.sessions).submit;
  }

  override render() {
    const { mode, cardRefs } = this;
    const { busy, notice } = currentDraft();
    const error = currentDraft().error || this.loadError;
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
          ?readonly=${this.working}
          @input=${() => this.type(this.field.value)}
          @keydown=${(event: KeyboardEvent) => this.onKeyDown(event)}
        ></textarea>
        ${cardRefs
          ? nothing
          : html`<button
              type="button"
              class="btn primary"
              data-testid="command-bar-submit"
              ?disabled=${busy || !this.text.trim()}
              @click=${() => void this.submit()}
            >
              ${this.submitLabel()}
            </button>`}
      </div>
      ${error ? html`<p class="error" role="alert">${error}</p>` : nothing}
      ${notice
        ? html`<p class="notice" role="status" data-testid="command-bar-notice">
            ${notice.text} <a href=${notice.href} @click=${() => this.done()}>${notice.link}</a>
          </p>`
        : nothing}
      ${cardRefs ? this.renderCard(cardRefs) : nothing}
      ${!cardRefs && !idea && this.lead.lead.mode === 'off' ? this.renderNewChat() : nothing}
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
