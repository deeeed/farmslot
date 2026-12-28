import { html, type TemplateResult } from 'lit';

import { subscriptionsHash } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { type LazyViewLoader, renderLazyView } from '../shared/lazy-view-renderer.js';

import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

export type SettingsTab = 'general' | 'subscriptions' | 'interface' | 'shortcuts' | 'doctor';
type SettingsLazyPanelKey =
  | 'config'
  | 'doctor'
  | 'settings-interface'
  | 'settings-shortcuts'
  | 'settings-subscriptions';

/**
 * `#config/subscriptions` → Subscriptions, `#config/interface` → Interface & Toolbar, `#config/shortcuts` → Shortcuts, `#doctor` → Doctor,
 * other `#config…` → General.
 */
export function settingsTabForRoute(
  host: Pick<AppShellHost, 'route' | 'configParam'>,
): SettingsTab {
  if (host.route === 'doctor') return 'doctor';
  if (host.configParam === 'shortcuts') return 'shortcuts';
  if (host.configParam === 'subscriptions') return 'subscriptions';
  return host.configParam === 'interface' ? 'interface' : 'general';
}

const SETTINGS_TABS: readonly { tab: SettingsTab; label: string; href: string }[] = [
  { tab: 'general', label: 'General', href: '#config' },
  { tab: 'subscriptions', label: 'Subscriptions', href: subscriptionsHash() },
  { tab: 'interface', label: 'Interface & Toolbar', href: '#config/interface' },
  { tab: 'shortcuts', label: 'Shortcuts', href: '#config/shortcuts' },
  { tab: 'doctor', label: 'Doctor', href: '#doctor' },
];

const settingsStyles = html`<style>
  farm-app .fa-settings {
    display: flex;
    flex-direction: column;
    flex: 1;
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }
  /* The document reset (* { padding: 0 }) beats each tab's :host padding. */
  farm-app .fa-settings gateway-doctor,
  farm-app .fa-settings interface-toolbar-settings,
  farm-app .fa-settings keyboard-shortcuts-settings,
  farm-app .fa-settings subscriptions-panel {
    padding: 16px;
  }
  farm-app .fa-settings-tabs {
    display: flex;
    flex-shrink: 0;
    gap: 4px;
    padding: 8px 16px 0;
    overflow-x: auto;
    border-bottom: 1px solid ${colors.bgCardHover};
  }
  farm-app .fa-settings-content {
    display: flex;
    flex-direction: column;
    flex: 1 1 0%;
    min-height: 0;
    overflow: hidden;
  }
  farm-app .fa-settings-content > gateway-doctor,
  farm-app .fa-settings-content > config-panel {
    flex: 1 1 0%;
    min-height: 0;
  }
  farm-app .fa-settings-content > .fa-lazy-error {
    flex: 1 1 0%;
    min-height: 0;
    overflow: auto;
    overflow-wrap: anywhere;
    align-content: flex-start;
  }
  farm-app .fa-settings-scroll {
    flex: 1 1 0%;
    min-height: 0;
    width: 100%;
    overflow-y: auto;
  }
  farm-app .fa-settings-tabs a {
    flex-shrink: 0;
    white-space: nowrap;
    padding: 6px 12px;
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: 6px 6px 0 0;
    color: ${colors.textMuted};
    text-decoration: none;
    font-size: 12px;
  }
  farm-app .fa-settings-tabs a:hover {
    background: ${colors.bgCardHover};
    color: ${colors.textPrimary};
  }
  farm-app .fa-settings-tabs a:focus-visible {
    outline: 1.5px solid ${colors.accent};
    outline-offset: -1px;
  }
  farm-app .fa-settings-tabs a[aria-current='page'] {
    color: ${colors.textPrimary};
    background: ${colors.bgCard};
    border-color: ${colors.bgCardHover};
  }
</style>`;

function renderSettingsTabContent(
  host: Pick<AppShellHost, 'route' | 'configParam'>,
  tab: SettingsTab,
  registry: LazyViewLoader<SettingsLazyPanelKey>,
): TemplateResult {
  if (tab === 'doctor') {
    return renderLazyView(registry, 'doctor', () => html`<gateway-doctor></gateway-doctor>`);
  }
  if (tab === 'interface') {
    return renderLazyView(
      registry,
      'settings-interface',
      () =>
        html`<div class="fa-settings-scroll" data-testid="settings-interface-scroll">
          <interface-toolbar-settings></interface-toolbar-settings>
        </div>`,
    );
  }
  if (tab === 'subscriptions') {
    return renderLazyView(
      registry,
      'settings-subscriptions',
      () =>
        html`<div class="fa-settings-scroll" data-testid="settings-subscriptions-scroll">
          <subscriptions-panel></subscriptions-panel>
        </div>`,
    );
  }
  if (tab === 'shortcuts') {
    return renderLazyView(
      registry,
      'settings-shortcuts',
      () =>
        html`<div class="fa-settings-scroll" data-testid="settings-shortcuts-scroll">
          <keyboard-shortcuts-settings></keyboard-shortcuts-settings>
        </div>`,
    );
  }
  return renderLazyView(
    registry,
    'config',
    () => html`<config-panel .initialPath=${host.configParam}></config-panel>`,
  );
}

/** Settings shell: one tab strip over General (config), Subscriptions, Interface & Toolbar, Shortcuts, and Doctor. */
export function renderSettingsRoute(
  host: Pick<AppShellHost, 'route' | 'configParam'>,
  registry: LazyViewLoader<SettingsLazyPanelKey> = shellLazyPanels,
): TemplateResult {
  const active = settingsTabForRoute(host);
  return html`${settingsStyles}
    <div class="fa-settings" data-testid="settings-shell" data-settings-tab=${active}>
      <nav class="fa-settings-tabs" aria-label="Settings sections">
        ${SETTINGS_TABS.map(
          ({ tab, label, href }) =>
            html`<a
              href=${href}
              data-testid=${`settings-tab-${tab}`}
              aria-current=${tab === active ? 'page' : 'false'}
              >${label}</a
            >`,
        )}
      </nav>
      <div class="fa-settings-content" data-testid="settings-content">
        ${renderSettingsTabContent(host, active, registry)}
      </div>
    </div>`;
}
