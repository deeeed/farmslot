import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { NativeSessionInfo, NativeSessionSubagentMetric } from '@farmslot/protocol';
import { formatContextTokens } from '@farmslot/protocol/client-cache';
import {
  formatAnalyticsDuration,
  formatAnalyticsUsd,
  formatSubagentActivitySummary,
  formatSubagentModelLabel,
  isSubagentActiveInSession,
} from '@farmslot/protocol/native-session-models/session-analytics-format';

export { nativeSubagentsStyles } from './native-subagents-styles.js';

export const NATIVE_SUBAGENTS_TICK_MS = 1_000;
const MAX_VISIBLE_ACTIVE_SUBAGENT_ROWS = 5;

export function isSessionActiveForSubagents(state?: NativeSessionInfo['state']): boolean {
  return state === 'running' || state === 'waiting' || state === 'starting';
}

export function activeRunningSubagents(
  subagents: readonly NativeSessionSubagentMetric[] | undefined,
  sessionState?: NativeSessionInfo['state'],
): NativeSessionSubagentMetric[] {
  if (!subagents?.length) return [];
  return subagents.filter((item) => isSubagentActiveInSession(item, sessionState));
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
  sessionState?: NativeSessionInfo['state'],
): { tone: 'running' | 'completed' | 'failed'; text: string } {
  const isActive = isSubagentActiveInSession(child, sessionState);
  const effectiveStatus = child.status === 'running' && !isActive ? 'completed' : child.status;
  const elapsed = formatSubagentElapsed(child, nowMs, isActive);
  const label =
    effectiveStatus === 'running'
      ? child.currentActivity || 'Running'
      : effectiveStatus === 'failed'
        ? 'Failed'
        : 'Done';
  return {
    tone: effectiveStatus,
    text: elapsed ? `${label} · ${elapsed}` : label,
  };
}

export function renderSubagentsPill(options: {
  subagents: readonly NativeSessionSubagentMetric[] | undefined;
  activeSubagentCount?: number;
  totalSubagentCount?: number;
  sessionState?: NativeSessionInfo['state'];
  open: boolean;
  onToggle: () => void;
}): TemplateResult | typeof nothing {
  const list = options.subagents ?? [];
  const totalCount = Math.max(options.totalSubagentCount ?? 0, list.length);
  if (totalCount === 0) return nothing;
  const visibleRunning = activeRunningSubagents(list, options.sessionState).length;
  const isTerminal = options.sessionState === 'closed' || options.sessionState === 'failed';
  const hasEvicted = totalCount > list.length || (options.activeSubagentCount ?? 0) > list.length;
  const runningCount =
    hasEvicted && !isTerminal
      ? Math.max(options.activeSubagentCount ?? 0, visibleRunning)
      : visibleRunning;
  const label =
    runningCount > 0
      ? `${runningCount} ${runningCount === 1 ? 'subagent' : 'subagents'} running`
      : `${totalCount} ${totalCount === 1 ? 'subagent' : 'subagents'}`;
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
  activeSubagentCount?: number;
  nowMs: number;
  onInspect?: () => void;
  onSelect?: (id: string) => void;
}): TemplateResult | typeof nothing {
  const totalActive = Math.max(options.activeSubagentCount ?? 0, options.running.length);
  if (totalActive === 0) return nothing;
  const visible = options.running.slice(0, MAX_VISIBLE_ACTIVE_SUBAGENT_ROWS);
  const overflowCount = Math.max(0, totalActive - visible.length);
  return html`<div
    class="active-subagents-strip"
    data-testid="native-active-subagents-strip"
    role="status"
    aria-live="polite"
  >
    <div class="active-subagents-rows">
      ${visible.map((child) => {
        const summary = formatSubagentActivitySummary(child, options.nowMs);
        return html`<button
          type="button"
          class="active-subagent-row"
          data-testid="native-active-subagent-chip"
          data-subagent-id=${child.id}
          title=${child.description
            ? `${summary.primaryLabel}: ${child.description}`
            : summary.primaryLabel}
          @click=${() => (options.onSelect ? options.onSelect(child.id) : options.onInspect?.())}
        >
          <span class="active-subagent-row-left">
            <span class="subagent-pulse-dot" aria-hidden="true"></span>
            <span class="active-subagent-label">${summary.primaryLabel}</span>
            ${summary.modelLabel
              ? html`<span class="active-subagent-model">· ${summary.modelLabel}</span>`
              : nothing}
          </span>
          <span class="active-subagent-row-right">
            <span class="active-subagent-activity">${summary.activityLabel}</span>
            ${summary.elapsedLabel
              ? html`<span class="active-subagent-elapsed">· ${summary.elapsedLabel}</span>`
              : nothing}
          </span>
        </button>`;
      })}
      ${overflowCount > 0
        ? html`<button
            type="button"
            class="active-subagent-overflow"
            data-testid="native-active-subagent-overflow"
            @click=${() => options.onInspect?.()}
          >
            +${overflowCount} more running
          </button>`
        : nothing}
    </div>
  </div>`;
}

export function renderSubagentsPopoverContent(options: {
  subagents: readonly NativeSessionSubagentMetric[];
  sessionState?: NativeSessionInfo['state'];
  nowMs: number;
  onClose: () => void;
  onSelect?: (id: string) => void;
}): TemplateResult | typeof nothing {
  if (options.subagents.length === 0) return nothing;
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
        const badge = formatSubagentStatusBadge(child, options.nowMs, options.sessionState);
        const modelLabel = formatSubagentModelLabel(child);
        const metaParts = [
          modelLabel,
          child.tokens !== undefined ? `${formatContextTokens(child.tokens)} tok` : undefined,
          child.costUsd !== undefined ? formatAnalyticsUsd(child.costUsd) : undefined,
        ].filter((part): part is string => Boolean(part));
        return html`<li class="subagent-popover-row" data-status=${badge.tone}>
          ${options.onSelect
            ? html`<button
                type="button"
                class="subagent-popover-open"
                data-testid="native-subagent-popover-open"
                data-subagent-id=${child.id}
                aria-label=${`Show ${child.label} conversation`}
                @click=${() => options.onSelect?.(child.id)}
              ></button>`
            : nothing}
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
  @property({ type: Number }) activeSubagentCount = 0;
  @property({ attribute: false }) sessionState?: NativeSessionInfo['state'];
  @property({ attribute: false }) onInspect?: () => void;
  @property({ attribute: false }) onSelect?: (id: string) => void;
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

  private effectiveActiveCount(running: readonly NativeSessionSubagentMetric[]): number {
    const isTerminal = this.sessionState === 'closed' || this.sessionState === 'failed';
    return Math.max(isTerminal ? 0 : this.activeSubagentCount, running.length);
  }

  private syncTimer(): void {
    const running = activeRunningSubagents(this.subagents, this.sessionState);
    if (!this.isConnected || this.effectiveActiveCount(running) === 0) {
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
    if (
      changed.has('subagents') ||
      changed.has('activeSubagentCount') ||
      changed.has('sessionState')
    ) {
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
    const running = activeRunningSubagents(this.subagents, this.sessionState);
    return renderActiveSubagentsStripContent({
      running,
      activeSubagentCount: this.effectiveActiveCount(running),
      nowMs: this.now,
      onInspect: this.onInspect,
      onSelect: this.onSelect,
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
  @property({ attribute: false }) onSelect?: (id: string) => void;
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
      onSelect: this.onSelect,
    });
  }
}
