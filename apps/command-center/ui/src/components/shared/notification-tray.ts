import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  isNotificationSnoozed,
  NOTIFICATION_SNOOZE_PRESETS,
  type NotificationCategory,
  sourceObservationAge,
} from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { notificationTray } from '../../utils/notification-tray.js';
import type { ActivityItem, TrayItem } from '../../utils/notification-tray-model.js';
import {
  ATTENTION_PREFERENCES_CHANGED,
  clearNotificationSnooze,
  getNotificationPreferences,
  NOTIFICATION_PREFERENCES_CHANGED,
  OPEN_COPILOT_OVERLAY_EVENT,
  snoozeNotifications,
} from '../../utils/notifications.js';

const CATEGORY_LABELS: Record<NotificationCategory, string> = {
  decisions: 'Decision',
  copilot: 'Co-Pilot',
  watched: 'Watched',
  runCompleted: 'Completed',
  runFailed: 'Failed',
  violations: 'Monitor',
};

function formatSnoozeUntil(untilMs: number): string {
  if (!Number.isFinite(untilMs)) return '';
  return new Date(untilMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatRelativeAge(createdAt: number): string {
  const deltaSec = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin}m ago`;
  const deltaHr = Math.floor(deltaMin / 60);
  if (deltaHr < 24) return `${deltaHr}h ago`;
  return `${Math.floor(deltaHr / 24)}d ago`;
}

@customElement('farm-notification-tray')
export class NotificationTray extends LitElement {
  @state() private items: TrayItem[] = [];
  @state() private activity: readonly ActivityItem[] = [];
  @state() private unreadCount = 0;
  @state() private open = false;
  @state() private updateOpen = false;
  private stop?: () => void;
  private ageTimer?: ReturnType<typeof setInterval>;
  private snoozeTimer?: ReturnType<typeof setTimeout>;
  private readonly refresh = () => {
    this.syncSnoozeTimer();
    this.requestUpdate();
  };
  private readonly onEscape = (event: KeyboardEvent) => {
    if (this.open && event.key === 'Escape') this.close();
  };
  private readonly outside = (event: Event) => {
    if (!event.composedPath().includes(this)) this.close(false);
  };
  connectedCallback() {
    super.connectedCallback();
    this.stop = notificationTray.subscribe(() => {
      this.syncTrayState();
    });
    this.syncTrayState();
    this.syncSnoozeTimer();
    window.addEventListener(NOTIFICATION_PREFERENCES_CHANGED, this.refresh);
    window.addEventListener(ATTENTION_PREFERENCES_CHANGED, this.refresh);
    window.addEventListener('storage', this.refresh);
    window.addEventListener('keydown', this.onEscape);
    document.addEventListener('pointerdown', this.outside);
  }
  disconnectedCallback() {
    this.stop?.();
    clearInterval(this.ageTimer);
    this.ageTimer = undefined;
    clearTimeout(this.snoozeTimer);
    this.snoozeTimer = undefined;
    window.removeEventListener(NOTIFICATION_PREFERENCES_CHANGED, this.refresh);
    window.removeEventListener(ATTENTION_PREFERENCES_CHANGED, this.refresh);
    window.removeEventListener('storage', this.refresh);
    window.removeEventListener('keydown', this.onEscape);
    document.removeEventListener('pointerdown', this.outside);
    super.disconnectedCallback();
  }
  private syncTrayState() {
    this.items = notificationTray.items;
    this.activity = notificationTray.activity;
    this.unreadCount = notificationTray.unreadCount;
    if (!this.items.some((item) => item.view === 'update')) this.updateOpen = false;
    this.syncClock();
  }
  private syncClock() {
    const needed =
      this.open &&
      (this.items.some((item) => item.observedAt !== undefined) || this.activity.length > 0);
    if (needed && !this.ageTimer) this.ageTimer = setInterval(this.refresh, 1000);
    if (!needed) {
      clearInterval(this.ageTimer);
      this.ageTimer = undefined;
    }
  }
  private syncSnoozeTimer() {
    clearTimeout(this.snoozeTimer);
    this.snoozeTimer = undefined;
    const prefs = getNotificationPreferences();
    if (!isNotificationSnoozed(prefs) || prefs.snoozedUntilMs === null) return;
    const remainingMs = Math.max(
      250,
      Math.min(prefs.snoozedUntilMs - Date.now() + 250, 60 * 60_000),
    );
    this.snoozeTimer = setTimeout(() => {
      this.syncSnoozeTimer();
      this.requestUpdate();
    }, remainingMs);
  }
  private close(focus = true) {
    this.open = false;
    this.updateOpen = false;
    this.syncClock();
    if (focus) this.renderRoot.querySelector<HTMLButtonElement>('.bell')?.focus();
  }
  private async toggle() {
    if (this.open) {
      this.close();
      return;
    }
    this.open = true;
    this.syncClock();
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLButtonElement>('.close')?.focus();
  }
  static styles = css`
    :host {
      display: block;
      flex: none;
      position: relative;
      font-family: ${unsafeCSS(fonts.mono)};
    }
    .strip {
      height: 44px;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 0 12px;
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgCard)};
    }
    .strip.empty {
      height: 0;
      padding: 0;
      border: 0;
    }
    .strip.empty .bell {
      position: absolute;
      top: 0;
      right: 8px;
      min-height: 32px;
      z-index: 2;
    }
    .attention {
      min-width: 0;
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .attention a {
      display: block;
      min-height: 44px;
      line-height: 44px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    button,
    a {
      font: inherit;
      color: inherit;
    }
    button {
      min-height: 44px;
      min-width: 44px;
      border: 0;
      background: transparent;
      cursor: pointer;
    }
    .bell {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: none;
      margin-left: auto;
      padding: 0 8px;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .bell.snoozed {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .bell-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      background: ${unsafeCSS(colors.accent)};
      color: #fff;
    }
    .bell-badge.muted {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .snooze-tag {
      font-size: 10px;
      padding: 2px 6px;
      border-radius: 999px;
      border: 1px solid ${unsafeCSS(colors.statusWarn)}55;
      color: ${unsafeCSS(colors.statusWarn)};
      background: ${unsafeCSS(colors.statusWarn)}14;
    }
    .panel {
      position: fixed;
      top: 44px;
      right: 8px;
      z-index: 300;
      box-sizing: border-box;
      width: min(440px, calc(100vw - 16px));
      max-height: min(560px, 75vh);
      overflow: auto;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 8px;
      box-shadow: 0 8px 24px #0008;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 12px;
      min-height: 44px;
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .snooze-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px 12px;
      font-size: 11px;
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .snooze-pills {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .pill-btn {
      min-height: 24px;
      min-width: auto;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 10px;
    }
    .pill-btn:hover {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pill-btn.accent {
      border-color: ${unsafeCSS(colors.statusWarn)}66;
      color: ${unsafeCSS(colors.statusWarn)};
      background: ${unsafeCSS(colors.statusWarn)}14;
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px 6px;
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: ${unsafeCSS(colors.textMuted)};
      background: ${unsafeCSS(colors.bgBase)}66;
      border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .section-head:first-of-type {
      border-top: 0;
    }
    .section-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .link-btn {
      min-height: 22px;
      min-width: auto;
      padding: 0 4px;
      font-size: 10px;
      text-transform: none;
      letter-spacing: 0;
      color: ${unsafeCSS(colors.accent)};
    }
    .link-btn:disabled {
      opacity: 0.4;
      cursor: default;
    }
    .item {
      border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .item.unread {
      background: ${unsafeCSS(colors.accent)}0d;
    }
    .item a {
      display: block;
      padding: 10px 12px;
      text-decoration: none;
      min-height: 44px;
      box-sizing: border-box;
    }
    .item a:hover,
    .item a:focus-visible {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .item-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 3px;
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .unread-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: ${unsafeCSS(colors.accent)};
      flex: none;
    }
    .cat-pill {
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 9px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .cat-pill.fail {
      background: ${unsafeCSS(colors.statusFail)}22;
      color: ${unsafeCSS(colors.statusFail)};
    }
    .cat-pill.ok {
      background: ${unsafeCSS(colors.statusOk)}22;
      color: ${unsafeCSS(colors.statusOk)};
    }
    .cat-pill.warn {
      background: ${unsafeCSS(colors.statusWarn)}22;
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .cat-pill.copilot {
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.accent)};
    }
    .retry {
      margin: 0 12px;
    }
    strong {
      display: block;
      font-size: 12px;
    }
    p {
      margin: 4px 0 0;
      overflow-wrap: anywhere;
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .empty {
      padding: 16px;
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
    }
  `;
  private openItem(event: MouseEvent, item: TrayItem) {
    if (item.view === 'update') {
      event.preventDefault();
      this.updateOpen = !this.updateOpen;
    } else this.close(false);
  }
  private openActivity(event: MouseEvent, item: ActivityItem) {
    notificationTray.markActivityRead(item.id);
    if (item.openCopilotOverlay || item.category === 'copilot') {
      event.preventDefault();
      this.close(false);
      window.dispatchEvent(new CustomEvent(OPEN_COPILOT_OVERLAY_EVENT));
      return;
    }
    this.close(false);
  }
  private categoryTone(category: NotificationCategory): string {
    switch (category) {
      case 'runFailed':
        return 'fail';
      case 'runCompleted':
        return 'ok';
      case 'decisions':
      case 'violations':
        return 'warn';
      case 'copilot':
        return 'copilot';
      case 'watched':
        return '';
    }
  }
  render() {
    const prefs = getNotificationPreferences();
    const snoozed = isNotificationSnoozed(prefs);
    const top =
      prefs.enabled && prefs.categories.decisions && !snoozed
        ? // A retained decision remains visible while its background read is stale.
          // Freshness still gates system alerts in the tray model, never this read-only link.
          this.items.find((item) => item.needsYou)
        : undefined;
    const totalCount = this.items.length + this.unreadCount;
    const hasUnreadOrNeedsAction = this.unreadCount > 0 || this.items.some((i) => i.needsYou);

    return html`
      <div class=${top ? 'strip' : 'strip empty'} data-testid="notification-strip">
        ${top
          ? html`<span class="attention" role="status"
              ><a href=${top.route} title=${top.body}>${top.title}</a></span
            >`
          : nothing}
        <button
          class=${snoozed ? 'bell snoozed' : 'bell'}
          data-testid="notification-bell"
          aria-label=${`Notifications (${totalCount}${snoozed ? ', snoozed' : ''})`}
          aria-expanded=${this.open}
          aria-controls="notification-panel"
          @click=${() => void this.toggle()}
        >
          ${snoozed
            ? html`<span class="snooze-tag" data-testid="notification-snooze-indicator"
                >Snoozed</span
              >`
            : nothing}
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
          >
            <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
          </svg>
          <span
            class=${hasUnreadOrNeedsAction ? 'bell-badge' : 'bell-badge muted'}
            data-testid="notification-badge-count"
            >${totalCount}</span
          >
        </button>
      </div>
      ${this.open
        ? html`<section
            class="panel"
            id="notification-panel"
            aria-label="Notifications"
            @keydown=${(event: KeyboardEvent) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                this.close();
              }
            }}
          >
            <header>
              <strong>Notifications</strong>
              <button class="close" aria-label="Close notifications" @click=${() => this.close()}>
                ×
              </button>
            </header>
            <div class="snooze-bar" data-testid="notification-tray-snooze">
              ${snoozed && prefs.snoozedUntilMs !== null
                ? html`
                    <span>Snoozed until ${formatSnoozeUntil(prefs.snoozedUntilMs)}</span>
                    <button
                      type="button"
                      class="pill-btn accent"
                      data-testid="notification-tray-resume"
                      @click=${() => {
                        clearNotificationSnooze();
                        this.refresh();
                      }}
                    >
                      Resume
                    </button>
                  `
                : html`
                    <span>Snooze alerts</span>
                    <div class="snooze-pills">
                      ${NOTIFICATION_SNOOZE_PRESETS.map(
                        (preset) => html`
                          <button
                            type="button"
                            class="pill-btn"
                            data-testid=${`notification-tray-snooze-${preset.id}`}
                            @click=${() => {
                              snoozeNotifications(preset.durationMs);
                              this.refresh();
                            }}
                          >
                            ${preset.label}
                          </button>
                        `,
                      )}
                    </div>
                  `}
            </div>

            <div class="section-head">
              <span>Needs Action (${this.items.length})</span>
            </div>
            ${this.items.length
              ? this.items.map(
                  (item) =>
                    html`<div class="item" data-notice-id=${item.id}>
                      <a
                        href=${item.route}
                        @click=${(event: MouseEvent) => this.openItem(event, item)}
                      >
                        <strong>${item.title}</strong>
                        <p>
                          ${item.observedAt !== undefined
                            ? `${sourceObservationAge(item.observedAt)} · `
                            : ''}${item.body}
                        </p>
                      </a>
                      ${item.retry
                        ? html`<button class="retry" @click=${item.retry}>Retry</button>`
                        : nothing}
                    </div>`,
                )
              : html`<div class="empty">No pending items</div>`}
            ${this.updateOpen ? html`<slot name="update"></slot>` : nothing}

            <div class="section-head">
              <span>Recent Activity (${this.activity.length})</span>
              <div class="section-actions">
                <button
                  type="button"
                  class="link-btn"
                  data-testid="notification-tray-mark-all-read"
                  ?disabled=${this.unreadCount === 0}
                  @click=${() => notificationTray.markAllRead()}
                >
                  Mark all read
                </button>
                <button
                  type="button"
                  class="link-btn"
                  data-testid="notification-tray-clear-activity"
                  ?disabled=${this.activity.length === 0}
                  @click=${() => notificationTray.clearActivity()}
                >
                  Clear
                </button>
              </div>
            </div>
            ${this.activity.length
              ? this.activity.map(
                  (item) => html`
                    <div class=${item.read ? 'item' : 'item unread'} data-activity-id=${item.id}>
                      <a
                        href=${item.route}
                        @click=${(event: MouseEvent) => this.openActivity(event, item)}
                      >
                        <div class="item-meta">
                          ${item.read ? nothing : html`<span class="unread-dot"></span>`}
                          <span class=${`cat-pill ${this.categoryTone(item.category)}`}
                            >${CATEGORY_LABELS[item.category]}</span
                          >
                          <span>${formatRelativeAge(item.createdAt)}</span>
                        </div>
                        <strong>${item.title}</strong>
                        ${item.body ? html`<p>${item.body}</p>` : nothing}
                      </a>
                    </div>
                  `,
                )
              : html`<div class="empty">No recent activity yet</div>`}
          </section>`
        : nothing}
    `;
  }
}
