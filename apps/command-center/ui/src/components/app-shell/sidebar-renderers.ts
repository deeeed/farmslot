import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { COMMAND_CENTER_APP_VERSION } from '../../build-info.js';
import { colors } from '../../styles/theme-tokens.js';
import { isLocalhostOrigin } from '../../utils/app-shell-routing.js';
import {
  navItemTitle,
  type ShellNavItem,
  visibleShellNavSections,
} from '../app-shell-nav-model.js';
import { renderFarmslotBrandLockup, renderFarmslotMarkSvg } from '../shared/brand-mark.js';

import { renderAccountControl, renderDraftNotice } from './account-renderers.js';
import { openVersionDetails } from './modals-controller.js';
import { renderPinnedSlotsNav } from './pinned-slots-renderers.js';
import { ALPHA_COPY, type AppShellHost } from './types.js';

function renderVersionFooter(host: AppShellHost) {
  const version = COMMAND_CENTER_APP_VERSION;
  const sha = host.updateStatus?.localSha;
  const branch = host.updateStatus?.branch;
  const identity = sha ? `${sha}${branch ? ` · ${branch}` : ''}` : '…';
  const title = `Command Center v${version}${sha ? ` · ${identity}` : ''}. Open version details.`;
  const line = host._sidebarExpanded ? `v${version} · ${identity}` : `v${version}`;

  return html`
    <button
      class="fa-version-footer ${host._sidebarExpanded ? '' : 'fa-version-footer--compact'}"
      title=${title}
      @click=${() => openVersionDetails(host)}
    >
      ${line}
    </button>
  `;
}

type WaitingSidebarMod = typeof import('../decisions/waiting-native-sessions.js');
let waitingMod: WaitingSidebarMod | undefined;
let waitingLoad: Promise<WaitingSidebarMod> | undefined;

export function loadSidebarWaitingModule(host?: Pick<AppShellHost, 'requestUpdate'>) {
  waitingLoad ??= import('../decisions/waiting-native-sessions.js').then((m) => (waitingMod = m));
  if (host && !waitingMod) void waitingLoad.then(() => host.requestUpdate());
  return waitingLoad;
}

function renderNavItemBadge(
  host: AppShellHost,
  route: ShellNavItem['route'],
  activeRunCount: number,
) {
  if (route === 'terminal' && waitingMod) {
    return waitingMod.renderSidebarWaitingBadge(host, route);
  }
  if (route === 'decisions' && host.decisionCount > 0) {
    return html`<span class="fa-badge-count">${host.decisionCount}</span>`;
  }
  if (route === 'intelligence' && host.violationCount > 0) {
    return html`<span class="fa-badge-count">${host.violationCount}</span>`;
  }
  if (route === 'runs' && activeRunCount > 0) {
    return html`<span class="fa-badge-count">${activeRunCount}</span>`;
  }
  return '';
}

function renderSidebarNavItem(host: AppShellHost, item: ShellNavItem, activeRunCount: number) {
  return html`
    <a
      class="fa-nav-btn ${host.route === item.route ? 'active' : ''} ${item.maturity === 'alpha'
        ? 'fa-nav-btn--alpha'
        : ''} ${item.section === 'secondary' ? 'fa-nav-btn--secondary' : ''}"
      href="#${item.route}"
      data-sidebar-section=${item.route}
      data-sidebar-group=${item.section}
      title="${navItemTitle(item)}"
    >
      <span class="fa-nav-icon">${item.icon}</span>${host._sidebarExpanded
        ? html`<span class="fa-nav-label"
            >${item.route === 'copilot'
              ? copilotDisplayName(host.pinnedCopilotSession)
              : item.label}</span
          >`
        : ''}
      ${item.shortcut && host._sidebarExpanded
        ? html`<span class="fa-nav-shortcut">${item.shortcut}</span>`
        : nothing}
      ${item.maturity === 'alpha' && host._sidebarExpanded
        ? html`<span class="fa-alpha-badge" title=${ALPHA_COPY}>ALPHA</span>`
        : nothing}
      ${renderNavItemBadge(host, item.route, activeRunCount)}
    </a>
    ${item.route === 'runs'
      ? html`${renderPinnedSlotsNav(host)}${waitingMod?.renderUnpinnedWaitingNav(host) ?? nothing}`
      : nothing}
  `;
}

function renderSidebarSectionStyles(sidebarExpanded: boolean) {
  return html`<style>
    farm-app .fa-nav-divider {
      height: 1px;
      flex-shrink: 0;
      background: ${colors.bgCardHover};
      width: ${sidebarExpanded ? 'auto' : '24px'};
      margin: ${sidebarExpanded ? '4px 12px' : '4px 0'};
      opacity: 0.85;
    }
    farm-app .fa-nav-btn--secondary {
      opacity: 0.85;
    }
    farm-app .fa-nav-btn--secondary:hover,
    farm-app .fa-nav-btn--secondary.active {
      opacity: 1;
    }
  </style>`;
}

export function renderShellSidebar(host: AppShellHost, activeRunCount: number) {
  if (host.pinnedNativeSessionsByKey.size > 0 && !waitingMod) void loadSidebarWaitingModule(host);
  const { primary, secondary } = visibleShellNavSections(host.connection, host.featureFlags);
  return html`
    ${renderSidebarSectionStyles(host._sidebarExpanded)}
    <nav>
      <div
        style="display:flex;flex-direction:${host._sidebarExpanded
          ? 'row'
          : 'column'};align-items:center;justify-content:${host._sidebarExpanded
          ? 'space-between'
          : 'center'};gap:${host._sidebarExpanded ? '6px' : '4px'};padding:${host._sidebarExpanded
          ? '2px 8px 6px'
          : '2px 0 4px'};width:100%;"
      >
        <a
          href="#fleet"
          title="Farmslot Command Center"
          style="display:inline-flex;align-items:center;text-decoration:none;border-radius:8px;padding:2px;"
        >
          ${host._sidebarExpanded
            ? renderFarmslotBrandLockup(22, 'fs-sidebar')
            : renderFarmslotMarkSvg(26, 'fs-sidebar')}
        </a>
        <button
          type="button"
          class="fa-nav-toggle"
          style=${host._sidebarExpanded ? 'margin:0;padding:0 8px;' : 'margin:0;'}
          title="${host._sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}"
          @click=${() => host.toggleSidebar()}
        >
          ${host._sidebarExpanded ? '«' : '»'}
        </button>
      </div>
      <button
        type="button"
        class="fa-palette-trigger"
        data-testid="cc-command-palette-trigger"
        aria-label="Open Quick-Jump Command Palette (Cmd+K)"
        title="Quick-Jump Command Palette (⌘K)"
        @click=${() => {
          host.commandPaletteOpen = !host.commandPaletteOpen;
        }}
      >
        <span class="fa-palette-trigger-icon" aria-hidden="true">⌘</span>
        ${host._sidebarExpanded
          ? html`<span class="fa-palette-trigger-label">Quick jump…</span>
              <kbd class="fa-palette-trigger-kbd">⌘K</kbd>`
          : html`<span class="fa-palette-trigger-compact-kbd">K</span>`}
      </button>
      ${primary.map((item) => renderSidebarNavItem(host, item, activeRunCount))}
      ${primary.length > 0 && secondary.length > 0
        ? html`<div
            class="fa-nav-divider"
            role="separator"
            aria-orientation="horizontal"
            data-sidebar-divider="secondary"
          ></div>`
        : nothing}
      ${secondary.map((item) => renderSidebarNavItem(host, item, activeRunCount))}
      <div class="fa-sidebar-resize" @pointerdown=${host.onSidebarResizeStart}></div>
      <div style="flex:1"></div>
      ${renderAccountControl(host)} ${renderDraftNotice()} ${renderVersionFooter(host)}
      ${isLocalhostOrigin()
        ? html`
            <a
              class="fa-nav-btn ${host.route === 'dev' ? 'active' : ''}"
              href="#dev"
              title="Dev Harness"
            >
              ~
            </a>
          `
        : ''}
    </nav>
  `;
}
