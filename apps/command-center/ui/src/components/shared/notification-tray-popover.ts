import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import {
  NOTIFICATION_SNOOZE_PRESETS,
  type NotificationCategory,
  sourceObservationAge,
} from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { notificationTray } from '../../utils/notification-tray.js';
import type { ActivityItem, TrayItem } from '../../utils/notification-tray-model.js';
import { clearNotificationSnooze, snoozeNotifications } from '../../utils/notifications.js';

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

function formatRelativeAge(createdAt: number, now = Date.now()): string {
  const deltaSec = Math.max(0, Math.floor((now - createdAt) / 1000));
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin}m ago`;
  const deltaHr = Math.floor(deltaMin / 60);
  if (deltaHr < 24) return `${deltaHr}h ago`;
  return `${Math.floor(deltaHr / 24)}d ago`;
}

function categoryTone(category: NotificationCategory): string {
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

@customElement('farm-notification-tray-popover')
export class NotificationTrayPopover extends LitElement {
  @property({ attribute: false }) items: TrayItem[] = [];
  @property({ attribute: false }) activity: readonly ActivityItem[] = [];
  @property({ type: Number }) unreadCount = 0;
  @property({ type: Boolean }) snoozed = false;
  @property({ attribute: false }) snoozedUntilMs: number | null = null;
  @property({ type: Boolean }) updateOpen = false;
  @property({ type: Number }) now = Date.now();
  @property({ attribute: false }) onClose: (focus?: boolean) => void = () => undefined;
  @property({ attribute: false }) onRefresh: () => void = () => undefined;
  @property({ attribute: false }) onOpenItem: (event: MouseEvent, item: TrayItem) => void = () =>
    undefined;
  @property({ attribute: false }) onOpenActivity: (event: MouseEvent, item: ActivityItem) => void =
    () => undefined;

  focusCloseButton(): void {
    this.renderRoot.querySelector<HTMLButtonElement>('.close')?.focus();
  }

  static styles = css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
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

  private renderSnoozeBar() {
    return html`
      <div class="snooze-bar" data-testid="notification-tray-snooze">
        ${this.snoozed && this.snoozedUntilMs !== null
          ? html`
              <span>Snoozed until ${formatSnoozeUntil(this.snoozedUntilMs)}</span>
              <button
                type="button"
                class="pill-btn accent"
                data-testid="notification-tray-resume"
                @click=${() => {
                  clearNotificationSnooze();
                  this.onRefresh();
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
                        this.onRefresh();
                      }}
                    >
                      ${preset.label}
                    </button>
                  `,
                )}
              </div>
            `}
      </div>
    `;
  }

  private renderNeedsAction() {
    return html`
      <div class="section-head">
        <span>Needs Action (${this.items.length})</span>
      </div>
      ${this.items.length
        ? this.items.map(
            (item) => html`
              <div class="item" data-notice-id=${item.id}>
                <a href=${item.route} @click=${(event: MouseEvent) => this.onOpenItem(event, item)}>
                  <strong>${item.title}</strong>
                  <p>
                    ${item.observedAt !== undefined
                      ? `${sourceObservationAge(item.observedAt, this.now)} · `
                      : ''}${item.body}
                  </p>
                </a>
                ${item.retry
                  ? html`<button class="retry" @click=${item.retry}>Retry</button>`
                  : nothing}
              </div>
            `,
          )
        : html`<div class="empty">No pending items</div>`}
      ${this.updateOpen ? html`<slot name="update"></slot>` : nothing}
    `;
  }

  private renderRecentActivity() {
    return html`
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
                  @click=${(event: MouseEvent) => this.onOpenActivity(event, item)}
                >
                  <div class="item-meta">
                    ${item.read ? nothing : html`<span class="unread-dot"></span>`}
                    <span class=${`cat-pill ${categoryTone(item.category)}`}
                      >${CATEGORY_LABELS[item.category]}</span
                    >
                    <span>${formatRelativeAge(item.createdAt, this.now)}</span>
                  </div>
                  <strong>${item.title}</strong>
                  ${item.body ? html`<p>${item.body}</p>` : nothing}
                </a>
              </div>
            `,
          )
        : html`<div class="empty">No recent activity yet</div>`}
    `;
  }

  render() {
    return html`
      <section
        class="panel"
        aria-label="Notifications"
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            this.onClose();
          }
        }}
      >
        <header>
          <strong>Notifications</strong>
          <button class="close" aria-label="Close notifications" @click=${() => this.onClose()}>
            ×
          </button>
        </header>
        ${this.renderSnoozeBar()} ${this.renderNeedsAction()} ${this.renderRecentActivity()}
      </section>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'farm-notification-tray-popover': NotificationTrayPopover;
  }
}
