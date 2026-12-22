import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { isNotificationSnoozed } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { closesAnotherLayer } from '../../utils/closing-layer.js';
import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import { notificationTray } from '../../utils/notification-tray.js';
import type { ActivityItem, TrayItem } from '../../utils/notification-tray-model.js';
import {
  ATTENTION_PREFERENCES_CHANGED,
  getNotificationPreferences,
  NOTIFICATION_PREFERENCES_CHANGED,
  OPEN_COPILOT_OVERLAY_EVENT,
} from '../../utils/notifications.js';

import { renderLazyOverlay } from './lazy-view-renderer.js';
import type { NotificationTrayPopover } from './notification-tray-popover.js';

export const notificationTrayPopoverLazy = createLazyViewRegistry({
  popover: {
    label: 'Notifications',
    tagName: 'farm-notification-tray-popover',
    load: () => import('./notification-tray-popover.js'),
  },
});

@customElement('farm-notification-tray')
export class NotificationTray extends LitElement {
  @state() private items: TrayItem[] = [];
  @state() private activity: readonly ActivityItem[] = [];
  @state() private unreadCount = 0;
  @state() private open = false;
  @state() private updateOpen = false;
  @state() private now = Date.now();
  private stop?: () => void;
  private ageTimer?: ReturnType<typeof setInterval>;
  private snoozeTimer?: ReturnType<typeof setTimeout>;
  private readonly refresh = () => {
    this.now = Date.now();
    this.syncSnoozeTimer();
    this.requestUpdate();
  };
  private readonly onEscape = (event: KeyboardEvent) => {
    if (this.open && event.key === 'Escape' && !closesAnotherLayer(event, this)) this.close();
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
  private close = (focus = true) => {
    this.open = false;
    this.updateOpen = false;
    this.syncClock();
    if (focus) this.renderRoot.querySelector<HTMLButtonElement>('.bell')?.focus();
  };
  private async focusPopoverClose(): Promise<void> {
    if (!this.open) return;
    await this.updateComplete;
    const popover = this.renderRoot.querySelector<NotificationTrayPopover>(
      'farm-notification-tray-popover',
    );
    await popover?.updateComplete;
    popover?.focusCloseButton();
  }
  private async toggle() {
    if (this.open) {
      this.close();
      return;
    }
    this.open = true;
    this.now = Date.now();
    this.syncClock();
    const loaded = await notificationTrayPopoverLazy.load('popover');
    if (!loaded || !this.open) return;
    await this.focusPopoverClose();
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
  `;
  private readonly openItem = (event: MouseEvent, item: TrayItem) => {
    if (item.view === 'update') {
      event.preventDefault();
      this.updateOpen = !this.updateOpen;
    } else this.close(false);
  };
  private readonly openActivity = (event: MouseEvent, item: ActivityItem) => {
    notificationTray.markActivityRead(item.id);
    if (item.openCopilotOverlay || item.category === 'copilot') {
      event.preventDefault();
      this.close(false);
      window.dispatchEvent(new CustomEvent(OPEN_COPILOT_OVERLAY_EVENT));
      return;
    }
    this.close(false);
  };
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
        ? renderLazyOverlay(
            notificationTrayPopoverLazy,
            'popover',
            () => html`
              <farm-notification-tray-popover
                id="notification-panel"
                .items=${this.items}
                .activity=${this.activity}
                .unreadCount=${this.unreadCount}
                .snoozed=${snoozed}
                .snoozedUntilMs=${prefs.snoozedUntilMs}
                .updateOpen=${this.updateOpen}
                .now=${this.now}
                .onClose=${this.close}
                .onRefresh=${this.refresh}
                .onOpenItem=${this.openItem}
                .onOpenActivity=${this.openActivity}
              >
                <slot name="update" slot="update"></slot>
              </farm-notification-tray-popover>
            `,
            {
              host: this,
              onClose: () => this.close(),
              onRetrySuccess: () => void this.focusPopoverClose(),
            },
          )
        : nothing}
    `;
  }
}
