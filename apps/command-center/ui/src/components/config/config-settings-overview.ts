import { html, nothing } from 'lit';

import { type SettingsSectionId, settingsTargetHash, subscriptionsHash } from '@farmslot/protocol';

import { requestCompanionPairing } from '../app-shell/companion-pairing-event.js';

import { renderConfigTip } from './config-tooltip.js';

interface SettingsJumpLink {
  section: SettingsSectionId;
  label: string;
  tip: string;
  adminOnly?: boolean;
}

/** Page order of the General Settings sections; `interface` opens its own tab. */
const SETTINGS_JUMP_LINKS: readonly SettingsJumpLink[] = [
  {
    section: 'dispatch',
    label: 'Dispatch',
    tip: 'Which interface new sessions open in, and when the account profile picker shows.',
  },
  {
    section: 'chat-composer',
    label: 'Chat composer',
    tip: 'Send shortcut, queue or steer while a turn runs, and chapter titles.',
  },
  {
    section: 'external-files',
    label: 'External files',
    tip: 'Folders admins can preview from a session node.',
    adminOnly: true,
  },
  {
    section: 'notifications',
    label: 'Notifications',
    tip: 'Master switch, sound, OS banners, watchlist focus and alert categories.',
  },
  {
    section: 'features',
    label: 'Features',
    tip: 'Turn optional and experimental Command Center features on or off.',
  },
  {
    section: 'quick-asks',
    label: 'Quick asks',
    tip: 'One-click prompts for Co-Pilot, sessions, terminals, runs and other views.',
  },
  {
    section: 'interface',
    label: 'Interface & Toolbar',
    tip: 'Opens the Interface & Toolbar tab: density and toolbar controls.',
  },
];

/** Settings page header: what lives here and a jump link to every section. */
export function renderSettingsOverview(isAdmin: boolean) {
  return html`<header class="cp-settings-overview" data-testid="cc-settings-overview">
    <h2 class="cp-settings-heading">Settings</h2>
    <p class="cp-settings-intro">
      Toggles and choices save as soon as you change them. Forms with a Save button keep your draft
      until you save. Jump to a section:
    </p>
    <nav class="cp-jump-nav" aria-label="Settings sections on this page">
      ${SETTINGS_JUMP_LINKS.map((link) => {
        if (link.adminOnly && !isAdmin) return nothing;
        const tipId = `cp-tip-jump-${link.section}`;
        return renderConfigTip(
          tipId,
          html`<a
            class="cp-jump-link"
            href=${settingsTargetHash({ section: link.section })}
            aria-describedby=${tipId}
            data-testid=${`cc-settings-jump-${link.section}`}
            >${link.label}</a
          >`,
          link.tip,
        );
      })}
      ${isAdmin
        ? renderConfigTip(
            'cp-tip-jump-subscriptions',
            html`<a
              class="cp-jump-link"
              href=${subscriptionsHash()}
              aria-describedby="cp-tip-jump-subscriptions"
              data-testid="cc-settings-jump-subscriptions"
              >Subscriptions</a
            >`,
            'Opens the Subscriptions tab: quota, pace, login health and usage of every account.',
          )
        : nothing}
    </nav>
    ${isAdmin
      ? html`<div
          class="cp-auto-card-head cp-feature-row"
          style="margin-top:12px"
          data-testid="cc-settings-companion"
        >
          <div>
            <div class="cp-auto-title">Companion</div>
            <div class="cp-auto-subtitle">
              Use this gateway from your phone. Shows a QR code that Companion scans once.
            </div>
          </div>
          <button
            type="button"
            class="cp-btn-sm"
            data-testid="cc-settings-pair-companion"
            @click=${requestCompanionPairing}
          >
            Pair Companion
          </button>
        </div>`
      : nothing}
  </header>`;
}
