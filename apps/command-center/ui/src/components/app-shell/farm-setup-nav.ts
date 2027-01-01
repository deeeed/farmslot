// The sidebar of a farm without projects: its farm routes behind one button. Loads on first use.
import { html, nothing, svg, type TemplateResult } from 'lit';

import { colors } from '../../styles/theme-tokens.js';
import { FARM_NAV_FIELD } from '../../utils/sidebar-view-state.js';
import { browserViewState, viewStateUpdates } from '../../utils/view-state.js';
import type { ShellNavItem } from '../app-shell-nav-model.js';

import type { AppShellHost } from './types.js';

const LABEL = 'Set up Runs and Farms';

/** In the line style of the other sidebar icons, and like none of them. */
const icon = (path: string) =>
  html`<svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    ${svg`<path d=${path}></path>`}
  </svg>`;
const SECTION_ICON = icon(
  'M2.25 2.25h4.5v4.5h-4.5zM9.25 2.25h4.5v4.5h-4.5zM2.25 9.25h4.5v4.5h-4.5zM11.5 9.25v4.5M9.25 11.5h4.5',
);
const IMPORT_ICON = icon('M8 2.75v10.5M2.75 8h10.5');

const styles = html`<style>
  farm-app .fa-farm-setup {
    border-top: 1px solid ${colors.bgCardHover};
    border-radius: 0 0 6px 6px;
  }
  farm-app .fa-farm-setup .fa-nav-label {
    white-space: nowrap;
  }
  farm-app .fa-farm-chevron {
    margin-left: auto;
  }
  farm-app .fa-farm-routes {
    flex: 0 1 auto;
    min-height: 0;
    overflow-y: auto;
  }
</style>`;

export function renderFarmSetupNav(
  host: Pick<AppShellHost, 'route' | '_sidebarExpanded'>,
  items: readonly ShellNavItem[],
  renderItem: (item: ShellNavItem) => TemplateResult,
): TemplateResult {
  const open = browserViewState.get(FARM_NAV_FIELD);
  const expanded = host._sidebarExpanded;
  // A closed section still shows that the page on screen is one of its own.
  const active = !open && items.some((item) => item.route === host.route);
  const hint = `${open ? 'Hide' : 'Show'} the farm tabs`;
  return html`${styles}<span hidden ${viewStateUpdates()}></span>
    <button
      type="button"
      class="fa-nav-btn fa-farm-setup ${active ? 'active' : ''}"
      data-testid="sidebar-farm-setup"
      aria-expanded=${String(open)}
      aria-controls="fa-farm-routes"
      aria-label=${expanded ? nothing : LABEL}
      title=${expanded ? hint : nothing}
      @click=${() => browserViewState.set(FARM_NAV_FIELD, !open, 'replace')}
    >
      ${SECTION_ICON}${expanded
        ? html`<span class="fa-nav-label">${LABEL}</span
            ><span class="fa-farm-chevron" aria-hidden="true">${open ? '▾' : '▸'}</span>`
        : html`<span class="fa-nav-tip" role="tooltip">${LABEL}</span>`}
    </button>
    <div id="fa-farm-routes" class="fa-farm-routes" ?hidden=${!open}>
      ${open
        ? html`${items.map(renderItem)}
            <a
              class="fa-nav-btn ${host.route === 'import' ? 'active' : ''}"
              href="#import"
              data-testid="sidebar-farm-import"
              aria-label=${expanded ? nothing : 'Import a farm pack'}
              >${IMPORT_ICON}${expanded
                ? html`<span class="fa-nav-label">Import a farm pack</span>`
                : html`<span class="fa-nav-tip" role="tooltip">Import a farm pack</span>`}</a
            >`
        : nothing}
    </div>`;
}
