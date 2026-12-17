import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { NativeSessionInfo, NativeSessionSubagentMetric } from '@farmslot/protocol';
import {
  formatSubagentModelLabel,
  isSubagentActiveInSession,
} from '@farmslot/protocol/native-session-models/session-analytics-format';

import { formatSubagentElapsed, NATIVE_SUBAGENTS_TICK_MS } from './native-subagents-ui.js';

/** Subagent chips the bar shows; the popover lists the rest. */
const MAX_SWITCHER_CHIPS = 8;

/** Parent first, then running subagents, then the most recent finished ones. */
export function orderSwitcherSubagents(
  subagents: readonly NativeSessionSubagentMetric[] | undefined,
  sessionState?: NativeSessionInfo['state'],
): NativeSessionSubagentMetric[] {
  const list = subagents ?? [];
  const running = list.filter((item) => isSubagentActiveInSession(item, sessionState));
  return [...running, ...[...list].reverse().filter((item) => !running.includes(item))];
}

/**
 * Parent / subagent switcher with a status pulse and elapsed time per chip. It owns its 1s tick
 * only while a subagent runs, so the session view does not re-render every second.
 */
@customElement('native-subagent-switcher')
export class NativeSubagentSwitcherView extends LitElement {
  @property({ attribute: false }) subagents: readonly NativeSessionSubagentMetric[] = [];
  @property({ attribute: false }) sessionState?: NativeSessionInfo['state'];
  @property() selectedId = '';
  @property({ attribute: false }) onSelect: (id: string | undefined) => void = () => {};
  @state() private now = Date.now();
  private timer?: ReturnType<typeof setInterval>;

  protected override createRenderRoot() {
    return this;
  }

  private syncTimer(): void {
    const running = this.subagents.some((item) =>
      isSubagentActiveInSession(item, this.sessionState),
    );
    if (!this.isConnected || !running) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    this.timer ??= setInterval(() => {
      this.now = Date.now();
    }, NATIVE_SUBAGENTS_TICK_MS);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('subagents') || changed.has('sessionState')) this.now = Date.now();
  }

  protected override updated(): void {
    this.syncTimer();
  }

  override disconnectedCallback(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    super.disconnectedCallback();
  }

  override render() {
    const ordered = orderSwitcherSubagents(this.subagents, this.sessionState);
    if (!ordered.length) return nothing;
    const selected = this.subagents.find((item) => item.id === this.selectedId);
    const chips = ordered.slice(0, MAX_SWITCHER_CHIPS);
    if (selected && !chips.includes(selected)) chips.push(selected);
    const running = this.subagents.filter((item) =>
      isSubagentActiveInSession(item, this.sessionState),
    ).length;
    return html`<nav
      class="subagent-switcher"
      aria-label="Conversation agent"
      data-testid="native-subagent-switcher"
    >
      ${this.selectedId
        ? html`<button
            type="button"
            class="subagent-back"
            data-testid="native-subagent-back"
            title="Back to Parent (Alt+[ / Alt+])"
            @click=${() => this.onSelect(undefined)}
          >
            Back to Parent
          </button>`
        : nothing}
      <span
        class="subagent-switcher-count"
        data-testid="native-subagent-switcher-count"
        data-running=${running ? 'true' : 'false'}
        role="status"
      >
        ${running ? html`<span class="subagent-pulse-dot" aria-hidden="true"></span>` : nothing}
        ${running ? `${running} running` : 'None running'}
      </span>
      <div class="subagent-switcher-chips" role="tablist">
        <button
          type="button"
          role="tab"
          class="subagent-switch-chip"
          data-testid="native-subagent-switch-parent"
          aria-selected=${this.selectedId ? 'false' : 'true'}
          @click=${() => this.onSelect(undefined)}
        >
          Parent
        </button>
        ${chips.map((child) => {
          const active = isSubagentActiveInSession(child, this.sessionState);
          const elapsed = formatSubagentElapsed(child, this.now, active);
          const status = active ? 'running' : child.status === 'failed' ? 'failed' : 'completed';
          const model = formatSubagentModelLabel(child);
          return html`<button
            type="button"
            role="tab"
            class="subagent-switch-chip"
            data-testid="native-subagent-switch-chip"
            data-subagent-id=${child.id}
            data-status=${status}
            aria-selected=${child.id === this.selectedId ? 'true' : 'false'}
            title=${[child.label, status, model, child.description].filter(Boolean).join(' · ')}
            @click=${() => this.onSelect(child.id)}
          >
            ${active ? html`<span class="subagent-pulse-dot" aria-hidden="true"></span>` : nothing}
            <span class="subagent-switch-label">${child.label}</span>
            ${elapsed ? html`<span class="subagent-switch-elapsed">${elapsed}</span>` : nothing}
          </button>`;
        })}
      </div>
    </nav>`;
  }
}
