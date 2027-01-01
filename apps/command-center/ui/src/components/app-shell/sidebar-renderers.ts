import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { COMMAND_CENTER_APP_VERSION } from '../../build-info.js';
import { colors, layout } from '../../styles/theme-tokens.js';
import { isLocalhostOrigin } from '../../utils/app-shell-routing.js';
import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { NUMBERED_ROUTES, numberedRouteActionId } from '../../utils/keyboard-shortcuts-registry.js';
import { readCurrentUiDensity } from '../../utils/ui-density.js';
import {
  navItemTitle,
  type ShellNavItem,
  visibleShellNavSections,
} from '../app-shell-nav-model.js';
import { renderFarmslotBrandLockup, renderFarmslotMarkSvg } from '../shared/brand-mark.js';

import { renderAccountControl, renderDraftNotice } from './account-renderers.js';
import { openVersionDetails } from './modals-controller.js';
import { renderNavIcon } from './nav-icons.js';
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

/** Live counts beside primary routes, computed once by the shell per render. */
interface SidebarCounts {
  activeCount: number;
  failedCount: number;
  /** Chats, decisions and gated runs waiting on a person; background reviews are not counted. */
  needsYou: number;
}

function renderNavItemBadge(
  host: AppShellHost,
  route: ShellNavItem['route'],
  counts: SidebarCounts,
) {
  if (route === 'terminal' && waitingMod) {
    return waitingMod.renderSidebarWaitingBadge(host, route);
  }
  if (route === 'decisions' && counts.needsYou > 0) {
    return html`<span
      class="fa-badge-count"
      data-testid="sidebar-needs-you-badge"
      title=${`${counts.needsYou} waiting for you`}
      >${counts.needsYou}</span
    >`;
  }
  if (route === 'intelligence' && host.violationCount > 0) {
    return html`<span class="fa-badge-count">${host.violationCount}</span>`;
  }
  if (route === 'runs' && (counts.activeCount || counts.failedCount)) {
    const label = `${counts.activeCount} running, ${counts.failedCount} failed`;
    return html`<span class="fa-badge-count fa-run-counts" title=${label} aria-label=${label}>
      <span data-testid="sidebar-running">${counts.activeCount}</span>
      ${counts.failedCount
        ? html`<span data-testid="sidebar-failed">${counts.failedCount}</span>`
        : nothing}
    </span>`;
  }
  return '';
}

/** Action id of the shortcut that opens a route, for the numbered ones. */
function jumpActionId(route: ShellNavItem['route']): string | undefined {
  const index = NUMBERED_ROUTES.findIndex((numbered) => numbered.route === route);
  return index < 0 ? undefined : numberedRouteActionId(index);
}

type CollapsedNavMod = typeof import('./collapsed-nav.js');
let collapsedMod: CollapsedNavMod | undefined;
let collapsedLoad: Promise<void> | undefined;

/** Tooltips and jump digits of the collapsed sidebar, loaded the first time it is shown. */
function collapsedNav(host: Pick<AppShellHost, 'requestUpdate'>): CollapsedNavMod | undefined {
  collapsedLoad ??= import('./collapsed-nav.js').then((mod) => {
    collapsedMod = mod;
    host.requestUpdate();
  });
  return collapsedMod;
}

type FarmNavMod = typeof import('./farm-setup-nav.js');
let farmNavMod: FarmNavMod | undefined;
let farmNavLoad: Promise<void> | undefined;

/** The farm routes behind one button, loaded only by a farm without projects. */
function farmNav(host: Pick<AppShellHost, 'requestUpdate'>): FarmNavMod | undefined {
  farmNavLoad ??= import('./farm-setup-nav.js').then((mod) => {
    farmNavMod = mod;
    host.requestUpdate();
  });
  return farmNavMod;
}

function renderSidebarNavItem(host: AppShellHost, nav: ShellNavItem, counts: SidebarCounts) {
  const jump = jumpActionId(nav.route);
  const item = jump ? { ...nav, shortcut: shortcutHint(jump) } : nav;
  const expanded = host._sidebarExpanded;
  return html`
    <a
      class="fa-nav-btn ${host.route === item.route ? 'active' : ''} ${item.maturity === 'alpha'
        ? 'fa-nav-btn--alpha'
        : ''}"
      href="#${item.route}"
      data-sidebar-section=${item.route}
      data-sidebar-group=${item.section}
      title=${expanded ? navItemTitle(item) : nothing}
      aria-label=${expanded ? nothing : item.label}
    >
      ${renderNavIcon(item.route)}${host._sidebarExpanded
        ? html`<span class="fa-nav-label"
            >${item.route === 'copilot'
              ? copilotDisplayName(host.pinnedCopilotSession)
              : item.label}</span
          >`
        : ''}
      ${item.maturity === 'alpha' && host._sidebarExpanded
        ? html`<span class="fa-alpha-badge" title=${ALPHA_COPY}>ALPHA</span>`
        : nothing}
      ${renderNavItemBadge(host, item.route, counts)}
      ${item.shortcut && expanded
        ? html`<kbd class="fa-nav-shortcut">${item.shortcut}</kbd>`
        : nothing}
      ${expanded ? nothing : collapsedNav(host)?.renderCollapsedNav(item, jump)}
    </a>
  `;
}

const runBadgeStyles = html`<style>
  farm-app .fa-run-counts {
    background: ${colors.accentDim};
    color: #fff;
    padding: 0;
    overflow: hidden;
  }
  farm-app .fa-run-counts span {
    padding: 0 4px;
  }
  farm-app .fa-run-counts span + span {
    background: ${colors.statusFail};
    color: white;
  }
</style>`;

function renderSidebarSectionStyles(sidebarExpanded: boolean) {
  return html`<style>
    farm-app .fa-nav-icon svg {
      fill: none;
      stroke: currentColor;
      stroke-width: 1.5;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    farm-app .fa-nav-btn:focus-visible {
      outline: 1.5px solid ${colors.accent};
      outline-offset: -1px;
    }
    /* Expanded: label, then the count, then the key at the right edge. */
    farm-app .fa-nav-label + .fa-badge-count {
      position: static;
      margin-left: auto;
    }
    farm-app .fa-badge-count + .fa-nav-shortcut {
      margin-left: 0;
    }
    farm-app .fa-sidebar-scroll {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      align-items: ${sidebarExpanded ? 'stretch' : 'center'};
    }
    farm-app .fa-sidebar-footer {
      display: flex;
      align-self: stretch;
      flex-direction: ${sidebarExpanded ? 'row' : 'column'};
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
      padding: ${sidebarExpanded ? '4px 8px' : '4px 0'};
      border-top: 1px solid ${colors.bgCardHover};
    }
    farm-app .fa-sidebar-footer .fa-version-footer {
      flex: ${sidebarExpanded ? '1 1 100%' : 'none'};
      max-width: 100%;
    }
    farm-app .fa-sidebar-footer .fa-version-footer--compact {
      margin: 0;
      padding: 0 0 4px;
    }
    farm-app .fa-shortcuts-btn {
      padding: 2px 8px;
      border: 1px solid ${colors.bgCardHover};
      border-radius: 4px;
      background: transparent;
      color: ${colors.textMuted};
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    farm-app .fa-shortcuts-btn:hover {
      background: ${colors.bgCardHover};
      color: ${colors.textPrimary};
    }
    farm-app .fa-brand-link {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      border-radius: 8px;
      text-decoration: none;
    }
    farm-app .fa-brand-link:hover {
      background: ${colors.bgCardHover};
    }
    farm-app .fa-shortcuts-btn:focus-visible,
    farm-app .fa-brand-link:focus-visible {
      outline: 1.5px solid ${colors.accent};
      outline-offset: -1px;
    }
    farm-app .fa-sidebar-shortcuts {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 2px;
      padding: 2px 6px;
    }
    farm-app .fa-sidebar-shortcuts .fa-nav-btn {
      width: 32px;
      height: 30px;
      justify-content: center;
    }
    /* Phones: the expanded sidebar opens over the page, and the bar stays clear of the bell. */
    @media (max-width: 720px) {
      farm-app {
        position: relative;
      }
      farm-app > nav {
        position: absolute;
        inset: 0 auto 0 0;
        z-index: 20;
        max-width: calc(100vw - ${layout.sidebarWidth});
      }
      farm-app .fa-main {
        margin-left: ${layout.sidebarWidth};
      }
      farm-app fleet-summary-bar {
        padding: 0 72px 0 8px;
      }
    }
  </style>`;
}

function renderSettingsFooterButton(host: AppShellHost) {
  const active = host.route === 'config' || host.route === 'doctor';
  return html`<a
    class="fa-nav-btn fa-settings-btn ${active ? 'active' : ''}"
    href="#settings"
    data-testid="sidebar-settings"
    data-sidebar-section="config"
    title=${host._sidebarExpanded ? 'Settings' : nothing}
    aria-label="Settings"
  >
    ${renderNavIcon('config')}${host._sidebarExpanded
      ? html`<span class="fa-nav-label">Settings</span>`
      : collapsedNav(host)?.renderCollapsedNav({ label: 'Settings' })}
  </a>`;
}

/** Optional icon row for secondary routes, shown only when the operator opts in. */
function renderSecondaryShortcuts(host: AppShellHost, secondary: readonly ShellNavItem[]) {
  if (!readCurrentUiDensity().controls.sidebarShortcuts) return nothing;
  const items = secondary.filter((item) => item.route !== 'config' && item.route !== 'doctor');
  if (items.length === 0) return nothing;
  return html`<div class="fa-sidebar-shortcuts" data-testid="sidebar-secondary-shortcuts">
    ${items.map(
      (item) =>
        html`<a
          class="fa-nav-btn ${host.route === item.route ? 'active' : ''}"
          href="#${item.route}"
          data-sidebar-section=${item.route}
          data-sidebar-group="secondary"
          title=${navItemTitle(item)}
          aria-label=${item.label}
          >${renderNavIcon(item.route)}</a
        >`,
    )}
  </div>`;
}

export function renderShellSidebar(host: AppShellHost, runs: Omit<SidebarCounts, 'needsYou'>) {
  const counts: SidebarCounts = { ...runs, needsYou: host.needsYouCount };
  if (host.pinnedNativeSessionsByKey.size > 0 && !waitingMod) void loadSidebarWaitingModule(host);
  const { primary, secondary, farm } = visibleShellNavSections(
    host.connection,
    host.featureFlags,
    host.projectCount,
  );
  return html`
    ${renderSidebarSectionStyles(host._sidebarExpanded)}${runBadgeStyles}
    ${host._sidebarExpanded ? nothing : collapsedNav(host)?.collapsedNavStyles}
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
        <a href="#home" title="Farmslot Command Center" class="fa-brand-link">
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
        aria-label=${`Open Quick-Jump Command Palette (${shortcutHint('global.commandPalette')})`}
        title=${`Quick-Jump Command Palette (${shortcutHint('global.commandPalette')})`}
        @click=${() => {
          host.commandPaletteOpen = !host.commandPaletteOpen;
        }}
      >
        <span class="fa-palette-trigger-icon" aria-hidden="true">⌕</span>
        ${host._sidebarExpanded
          ? html`<span class="fa-palette-trigger-label">Quick jump…</span>
              <kbd class="fa-palette-trigger-kbd">${shortcutHint('global.commandPalette')}</kbd>`
          : nothing}
      </button>
      ${primary.map((item) => renderSidebarNavItem(host, item, counts))}
      ${farm.length
        ? farmNav(host)?.renderFarmSetupNav(host, farm, (item) =>
            renderSidebarNavItem(host, item, counts),
          )
        : nothing}
      <div class="fa-sidebar-scroll" data-testid="sidebar-pinned-region">
        ${renderPinnedSlotsNav(host)}${waitingMod?.renderUnpinnedWaitingNav(host) ?? nothing}
      </div>
      <div class="fa-sidebar-resize" @pointerdown=${host.onSidebarResizeStart}></div>
      ${renderSecondaryShortcuts(host, secondary)}
      <div class="fa-sidebar-footer">
        ${renderSettingsFooterButton(host)} ${renderAccountControl(host)} ${renderDraftNotice()}
        <button
          type="button"
          class="fa-shortcuts-btn"
          data-testid="sidebar-shortcuts-help"
          title="Keyboard shortcuts (?)"
          aria-label="Keyboard shortcuts"
          @click=${() => {
            host.shortcutsOpen = true;
          }}
        >
          <kbd>?</kbd>
        </button>
        ${renderVersionFooter(host)}
      </div>
      ${isLocalhostOrigin()
        ? html`
            <a
              class="fa-nav-btn ${host.route === 'dev' ? 'active' : ''}"
              href="#dev"
              title="Dev Harness"
              aria-label="Dev Harness"
              >${renderNavIcon('dev')}</a
            >
          `
        : ''}
    </nav>
  `;
}
