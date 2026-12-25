import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type { NativeSessionActiveSubagent, NativeSessionInfo } from '@farmslot/protocol';
import { formatAnalyticsDuration } from '@farmslot/protocol/native-session-models/session-analytics-format';

import {
  controlDeclarations,
  controlFocusDeclarations,
  controlHoverDeclarations,
} from '../../styles/control-styles.js';
import { colors } from '../../styles/theme-tokens.js';
import { nativeSubagentHref } from '../chat/native-session-view/native-session-view-subagent-url.js';

type SubagentSession = Pick<
  NativeSessionInfo,
  'id' | 'executionNodeId' | 'activeSubagents' | 'activeSubagentCount'
>;

const TICK_MS = 1_000;
/** Unfolded lists, kept while a row moves between layouts; a reload starts folded. */
const unfolded = new Set<string>();
const mounted = new Set<LiveSubagents>();

/** Whole seconds since `startedAt`, never negative when the host's clock runs ahead. */
export function subagentElapsed(startedAt: string | undefined, now: number): string {
  const start = Date.parse(startedAt ?? '');
  if (!Number.isFinite(start)) return '';
  const seconds = Math.max(0, Math.floor((now - start) / 1_000));
  return seconds ? formatAnalyticsDuration(seconds * 1_000) : '0s';
}

/** A session's running subagents: a count pill that unfolds one link per subagent. */
@customElement('live-subagents')
export class LiveSubagents extends LitElement {
  @property({ attribute: false }) session?: SubagentSession;
  /** Which list shows the row: each keeps its own fold. */
  @property() surface = '';
  private timer?: ReturnType<typeof setInterval>;

  static styles = css`
    :host {
      display: block;
      min-width: 0;
      box-sizing: border-box;
      font-size: 11px;
      line-height: 16px;
    }
    button {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 8px;
      border-radius: 999px;
      ${unsafeCSS(controlDeclarations)}
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover {
      ${unsafeCSS(controlHoverDeclarations)}
    }
    button:focus-visible,
    a:focus-visible {
      ${unsafeCSS(controlFocusDeclarations)}
    }
    .dot {
      flex: none;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: ${unsafeCSS(colors.statusOk)};
    }
    .list {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 1px;
      margin-top: 3px;
      padding-left: 6px;
      border-left: 1px solid ${unsafeCSS(colors.borderControl)};
    }
    a {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      padding: 3px 6px;
      border-radius: 5px;
      color: ${unsafeCSS(colors.textPrimary)};
      text-decoration: none;
    }
    a:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .label {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .elapsed,
    .more {
      flex: none;
      color: ${unsafeCSS(colors.textSecondary)};
      font-variant-numeric: tabular-nums;
    }
    .more {
      padding: 2px 6px;
    }
  `;

  private get foldKey(): string {
    return `${this.surface}:${this.session?.executionNodeId}:${this.session?.id}`;
  }

  /** The clock runs only while a list with something to time is unfolded and on the page. */
  private syncTimer(): void {
    const run =
      this.isConnected && unfolded.has(this.foldKey) && !!this.session?.activeSubagents?.length;
    if (run) this.timer ??= setInterval(() => this.requestUpdate(), TICK_MS);
    else {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  override connectedCallback(): void {
    super.connectedCallback();
    mounted.add(this);
    this.requestUpdate();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    mounted.delete(this);
    this.syncTimer();
  }

  protected override updated(): void {
    this.syncTimer();
  }

  private readonly toggle = (): void => {
    const key = this.foldKey;
    if (!unfolded.delete(key)) unfolded.add(key);
    for (const instance of mounted) if (instance.foldKey === key) instance.requestUpdate();
  };

  private renderRow(session: SubagentSession, child: NativeSessionActiveSubagent, now: number) {
    return html`<a
      data-testid="live-subagent"
      data-subagent-id=${child.id}
      draggable="false"
      href=${nativeSubagentHref(session, child.id)}
      title=${`Open ${child.label}`}
      ><span class="dot" aria-hidden="true"></span><span class="label">${child.label}</span
      ><span class="elapsed">${subagentElapsed(child.startedAt, now)}</span></a
    >`;
  }

  override render() {
    const { session } = this;
    const count = session?.activeSubagentCount ?? 0;
    if (!session || !count) return nothing;
    const open = unfolded.has(this.foldKey);
    const rows = session.activeSubagents ?? [];
    const now = Date.now();
    return html`<button
        type="button"
        data-testid="live-subagents-pill"
        aria-expanded=${open ? 'true' : 'false'}
        title=${open ? 'Hide running subagents' : 'Show running subagents'}
        @click=${this.toggle}
      >
        <span class="dot" aria-hidden="true"></span>${count}
        ${count === 1 ? 'subagent' : 'subagents'}<span aria-hidden="true">${open ? '▾' : '▸'}</span>
      </button>
      ${open
        ? html`<div class="list" data-testid="live-subagents-list">
            ${repeat(
              rows,
              (child) => child.id,
              (child) => this.renderRow(session, child, now),
            )}
            ${count > rows.length
              ? html`<span class="more">+${count - rows.length} more running</span>`
              : nothing}
          </div>`
        : nothing}`;
  }
}

/** The pill and its list, or nothing at all for a session that runs no subagents. */
export function renderLiveSubagents(session: SubagentSession, surface: 'sessions' | 'pinned') {
  return session.activeSubagentCount
    ? html`<live-subagents .session=${session} .surface=${surface}></live-subagents>`
    : nothing;
}

declare global {
  interface HTMLElementTagNameMap {
    'live-subagents': LiveSubagents;
  }
}
