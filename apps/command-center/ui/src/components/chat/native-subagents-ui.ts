import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  formatAnalyticsDuration,
  formatAnalyticsUsd,
  type NativeSessionInfo,
  type NativeSessionSubagentMetric,
} from '@farmslot/protocol';
import { formatContextTokens } from '@farmslot/protocol/client-cache';

export { nativeSubagentsStyles } from './native-subagents-styles.js';

export const NATIVE_SUBAGENTS_TICK_MS = 1_000;

export function isSessionActiveForSubagents(state?: NativeSessionInfo['state']): boolean {
  return state === 'running' || state === 'waiting' || state === 'starting';
}

export function activeRunningSubagents(
  subagents: readonly NativeSessionSubagentMetric[] | undefined,
  sessionState?: NativeSessionInfo['state'],
): NativeSessionSubagentMetric[] {
  if (!subagents?.length || !isSessionActiveForSubagents(sessionState)) return [];
  return subagents.filter((item) => item.status === 'running');
}

export function formatSubagentElapsed(
  child: NativeSessionSubagentMetric,
  nowMs = Date.now(),
  sessionActive = true,
): string {
  if (child.status === 'running' && sessionActive && child.startedAt) {
    const startMs = Date.parse(child.startedAt);
    if (Number.isFinite(startMs)) {
      return formatAnalyticsDuration(Math.max(0, nowMs - startMs));
    }
  }
  if (child.elapsedMs !== undefined) {
    return formatAnalyticsDuration(child.elapsedMs);
  }
  return '';
}

function formatSubagentStatusBadge(
  child: NativeSessionSubagentMetric,
  nowMs: number,
  sessionActive: boolean,
): { tone: 'running' | 'completed' | 'failed'; text: string } {
  const effectiveStatus = child.status === 'running' && !sessionActive ? 'completed' : child.status;
  const elapsed = formatSubagentElapsed(child, nowMs, sessionActive);
  const label =
    effectiveStatus === 'running' ? 'Running' : effectiveStatus === 'failed' ? 'Failed' : 'Done';
  return {
    tone: effectiveStatus,
    text: elapsed ? `${label} · ${elapsed}` : label,
  };
}

export function renderSubagentsPill(options: {
  subagents: readonly NativeSessionSubagentMetric[] | undefined;
  sessionState?: NativeSessionInfo['state'];
  open: boolean;
  onToggle: () => void;
}): TemplateResult | typeof nothing {
  const list = options.subagents ?? [];
  if (list.length === 0) return nothing;
  const runningCount = activeRunningSubagents(list, options.sessionState).length;
  const label =
    runningCount > 0
      ? `${runningCount} ${runningCount === 1 ? 'subagent' : 'subagents'} running`
      : `${list.length} ${list.length === 1 ? 'subagent' : 'subagents'}`;
  return html`<button
    type="button"
    class="subagents-pill"
    data-state=${runningCount > 0 ? 'running' : 'idle'}
    data-testid="native-subagents-pill"
    aria-expanded=${options.open ? 'true' : 'false'}
    aria-haspopup="dialog"
    aria-label=${`${label}. Click to inspect subagents.`}
    title=${label}
    @click=${options.onToggle}
  >
    ${runningCount > 0
      ? html`<span class="subagent-pulse-dot" aria-hidden="true"></span>`
      : nothing}
    <span>${label}</span>
  </button>`;
}

export function renderActiveSubagentsStripContent(options: {
  running: readonly NativeSessionSubagentMetric[];
  nowMs: number;
  onInspect?: () => void;
}): TemplateResult | typeof nothing {
  if (options.running.length === 0) return nothing;
  return html`<div
    class="active-subagents-strip"
    data-testid="native-active-subagents-strip"
    role="status"
    aria-live="polite"
  >
    <span class="active-subagents-heading">Subagents</span>
    <div class="active-subagents-chips">
      ${options.running.map((child) => {
        const elapsed = formatSubagentElapsed(child, options.nowMs, true);
        return html`<button
          type="button"
          class="active-subagent-chip"
          data-testid="native-active-subagent-chip"
          title=${child.description ? `${child.label}: ${child.description}` : child.label}
          @click=${() => options.onInspect?.()}
        >
          <span class="subagent-pulse-dot" aria-hidden="true"></span>
          <span class="active-subagent-label">${child.label}</span>
          ${elapsed ? html`<span class="active-subagent-elapsed">· ${elapsed}</span>` : nothing}
        </button>`;
      })}
    </div>
  </div>`;
}

export function renderSubagentsPopoverContent(options: {
  subagents: readonly NativeSessionSubagentMetric[];
  sessionState?: NativeSessionInfo['state'];
  nowMs: number;
  onClose: () => void;
}): TemplateResult | typeof nothing {
  if (options.subagents.length === 0) return nothing;
  const sessionActive = isSessionActiveForSubagents(options.sessionState);
  const running = activeRunningSubagents(options.subagents, options.sessionState);
  const ordered = [
    ...running,
    ...[...options.subagents].reverse().filter((item) => !running.includes(item)),
  ];
  return html`<aside
    class="subagents-popover"
    role="dialog"
    aria-label="Session subagents"
    data-testid="native-subagents-popover"
  >
    <div class="subagents-popover-header">
      <div class="subagents-popover-title-row">
        <strong class="subagents-popover-title">Subagents (${options.subagents.length})</strong>
        ${running.length > 0
          ? html`<span class="subagent-status-badge" data-tone="running"
              >${running.length} running</span
            >`
          : nothing}
      </div>
      <button
        type="button"
        class="context-popover-close"
        data-testid="native-subagents-close"
        @click=${options.onClose}
      >
        Close
      </button>
    </div>
    <ul class="subagents-popover-list">
      ${ordered.map((child) => {
        const badge = formatSubagentStatusBadge(child, options.nowMs, sessionActive);
        const metaParts = [
          child.model,
          child.tokens !== undefined ? `${formatContextTokens(child.tokens)} tok` : undefined,
          child.costUsd !== undefined ? formatAnalyticsUsd(child.costUsd) : undefined,
        ].filter((part): part is string => Boolean(part));
        return html`<li class="subagent-popover-row" data-status=${badge.tone}>
          <div class="subagent-popover-main">
            <span class="subagent-popover-name">${child.label}</span>
            <span class="subagent-status-badge" data-tone=${badge.tone}>${badge.text}</span>
          </div>
          ${metaParts.length > 0
            ? html`<div class="subagent-popover-meta">${metaParts.join(' · ')}</div>`
            : nothing}
          ${child.description
            ? html`<div class="subagent-popover-desc">${child.description}</div>`
            : nothing}
        </li>`;
      })}
    </ul>
  </aside>`;
}

/**
 * Isolated ticking strip that owns its 1s timer only while subagents are running,
 * keeping `native-session-view` free of per-second full timeline re-renders.
 */
@customElement('native-active-subagents-strip')
export class NativeActiveSubagentsStripView extends LitElement {
  @property({ attribute: false }) subagents: readonly NativeSessionSubagentMetric[] = [];
  @property({ attribute: false }) sessionState?: NativeSessionInfo['state'];
  @property({ attribute: false }) onInspect?: () => void;
  @state() private now = Date.now();
  private timer?: ReturnType<typeof setInterval>;

  protected override createRenderRoot() {
    return this;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private syncTimer(): void {
    const running = activeRunningSubagents(this.subagents, this.sessionState);
    if (!this.isConnected || running.length === 0) {
      this.clearTimer();
      return;
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      if (!this.isConnected) {
        this.clearTimer();
        return;
      }
      this.now = Date.now();
    }, NATIVE_SUBAGENTS_TICK_MS);
  }

  protected override willUpdate(changed: PropertyValues): void {
    if (changed.has('subagents') || changed.has('sessionState')) this.now = Date.now();
  }

  protected override updated(): void {
    this.syncTimer();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.now = Date.now();
    this.syncTimer();
  }

  override disconnectedCallback(): void {
    this.clearTimer();
    super.disconnectedCallback();
  }

  override render() {
    const running = activeRunningSubagents(this.subagents, this.sessionState);
    return renderActiveSubagentsStripContent({
      running,
      nowMs: this.now,
      onInspect: this.onInspect,
    });
  }
}

/** Isolated popover that ticks at 1s only while open and at least one subagent is running. */
@customElement('native-subagents-popover')
export class NativeSubagentsPopoverView extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ attribute: false }) subagents: readonly NativeSessionSubagentMetric[] = [];
  @property({ attribute: false }) sessionState?: NativeSessionInfo['state'];
  @property({ attribute: false }) onClose: () => void = () => {};
  @state() private now = Date.now();
  private timer?: ReturnType<typeof setInterval>;

  protected override createRenderRoot() {
    return this;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private syncTimer(): void {
    const running = activeRunningSubagents(this.subagents, this.sessionState);
    if (!this.isConnected || !this.open || running.length === 0) {
      this.clearTimer();
      return;
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      if (!this.isConnected) {
        this.clearTimer();
        return;
      }
      this.now = Date.now();
    }, NATIVE_SUBAGENTS_TICK_MS);
  }

  protected override willUpdate(changed: PropertyValues): void {
    if (changed.has('open') || changed.has('subagents') || changed.has('sessionState')) {
      this.now = Date.now();
    }
  }

  protected override updated(): void {
    this.syncTimer();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.now = Date.now();
    this.syncTimer();
  }

  override disconnectedCallback(): void {
    this.clearTimer();
    super.disconnectedCallback();
  }

  override render() {
    if (!this.open || !this.subagents.length) return nothing;
    return renderSubagentsPopoverContent({
      subagents: this.subagents,
      sessionState: this.sessionState,
      nowMs: this.now,
      onClose: this.onClose,
    });
  }
}
