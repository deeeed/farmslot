import { html, nothing, type TemplateResult } from 'lit';

import type { PoolConfig, ProjectConfig } from '@farmslot/protocol';

import type { ConfigPanelSelection } from './config-panel-url-state.js';
import {
  CONFIG_SIDEBAR_POLICIES,
  type ConfigSidebarPolicy,
  type ConfigSidebarPolicyId,
  filterConfigSidebar,
} from './config-search-model.js';
import { renderConfigTip, tipIdPart } from './config-tooltip.js';

export interface ConfigSidebarProps {
  query: string;
  pools: readonly PoolConfig[];
  projects: readonly ProjectConfig[];
  selection: ConfigPanelSelection | null;
  onQuery(query: string): void;
  onSelectPool(machine: string): void;
  onSelectProject(name: string): void;
  onSelectPage(kind: ConfigSidebarPolicyId): void;
}

interface SidebarItem {
  id: string;
  icon: string;
  label: string;
  badge?: number;
  tip: string;
  active: boolean;
  testId?: string;
  onSelect(): void;
}

/**
 * Settings navigation grouped by what the operator came to do: personal preferences first, then
 * the farm's machines, then per-project setup, then read-only reference pages.
 */
export function renderConfigSidebar(props: ConfigSidebarProps) {
  const { selection } = props;
  const search = filterConfigSidebar({
    query: props.query,
    pools: props.pools,
    projects: props.projects,
    policies: CONFIG_SIDEBAR_POLICIES,
  });
  const policy = (id: ConfigSidebarPolicyId): SidebarItem[] =>
    search.policies
      .filter((p): p is ConfigSidebarPolicy => p.id === id)
      .map((p) => ({
        id: `page-${p.id}`,
        icon: p.icon,
        label: p.label,
        tip: p.tip,
        badge: p.id === 'maturity' ? props.projects.length : undefined,
        active: selection?.kind === p.id,
        testId: p.id === 'maturity' ? 'config-sidebar-maturity' : `config-sidebar-${p.id}`,
        onSelect: () => props.onSelectPage(p.id),
      }));
  const pools = search.pools.map(
    (pool, index): SidebarItem => ({
      id: `pool-${index}-${tipIdPart(pool.machine)}`,
      icon: '#',
      label: pool.machine,
      badge: pool.slots.length,
      tip: `${pool.machine}: ${pool.slots.length} slot${pool.slots.length === 1 ? '' : 's'}. Host, runner accounts, slot overrides and pool JSON.`,
      active: selection?.kind === 'pool' && selection.machine === pool.machine,
      onSelect: () => props.onSelectPool(pool.machine),
    }),
  );
  const projects = search.projects.map(
    (project, index): SidebarItem => ({
      id: `project-${index}-${tipIdPart(project.name)}`,
      icon: '@',
      label: project.name,
      tip: `${project.name}: repo, hooks, auto-recovery policy, templates and learnings.`,
      active: selection?.kind === 'project' && selection.name === project.name,
      onSelect: () => props.onSelectProject(project.name),
    }),
  );
  const groups: Array<[string, SidebarItem[]]> = [
    ['Preferences', policy('settings')],
    ['Farm machines', pools],
    ['Projects', [...policy('maturity'), ...projects]],
    ['Reference', [...policy('flows'), ...policy('llm')]],
  ];

  return html`
    <nav class="cp-sidebar" aria-label="Settings sections">
      ${renderSearch(props, search.hasQuery, search.totalMatches)}
      ${search.hasQuery && search.totalMatches === 0
        ? html`<div class="cp-sidebar-empty" data-testid="config-sidebar-empty">
            <p>No machine, slot, project or page matches "${props.query}".</p>
            <button type="button" class="cp-btn-sm" @click=${() => props.onQuery('')}>
              Clear filter
            </button>
          </div>`
        : groups.map(([title, items]) => (items.length ? renderGroup(title, items) : nothing))}
    </nav>
  `;
}

function renderSearch(props: ConfigSidebarProps, hasQuery: boolean, totalMatches: number) {
  return html`<div class="cp-sidebar-search">
    <input
      type="text"
      class="cp-sidebar-search-input"
      data-testid="config-sidebar-search"
      aria-label="Filter machines, slots, projects and pages"
      placeholder="Filter machines, slots, projects…"
      .value=${props.query}
      @input=${(event: Event) => {
        if (event.currentTarget instanceof HTMLInputElement)
          props.onQuery(event.currentTarget.value);
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape' && props.query) {
          event.preventDefault();
          props.onQuery('');
        }
      }}
    />
    ${hasQuery
      ? html`
          <span class="cp-sidebar-search-count" data-testid="config-sidebar-search-count">
            ${totalMatches}
          </span>
          <button
            type="button"
            class="cp-sidebar-search-clear"
            data-testid="config-sidebar-search-clear"
            aria-label="Clear filter"
            title="Clear filter"
            @click=${() => props.onQuery('')}
          >
            ×
          </button>
        `
      : nothing}
  </div>`;
}

function renderGroup(title: string, items: SidebarItem[]): TemplateResult {
  const titleId = `cp-nav-group-${tipIdPart(title)}`;
  return html`<div class="cp-sidebar-section" role="group" aria-labelledby=${titleId}>
    <div class="cp-sidebar-title" id=${titleId}>${title}</div>
    ${title === 'Projects'
      ? html`<a class="cp-sidebar-item" data-testid="config-import-project" href="#import">
          <span class="cp-item-icon" aria-hidden="true">+</span>
          <span class="cp-item-label">Import or adopt</span>
        </a>`
      : nothing}
    ${items.map((item) => {
      const tipId = `cp-tip-nav-${item.id}`;
      return renderConfigTip(
        tipId,
        html`<button
          type="button"
          class="cp-sidebar-item ${item.active ? 'active' : ''}"
          data-testid=${item.testId ?? nothing}
          aria-current=${item.active ? 'page' : nothing}
          aria-describedby=${tipId}
          @click=${item.onSelect}
        >
          <span class="cp-item-icon" aria-hidden="true">${item.icon}</span>
          <span class="cp-item-label">${item.label}</span>
          ${item.badge === undefined
            ? nothing
            : html`<span class="cp-item-badge">${item.badge}</span>`}
        </button>`,
        item.tip,
      );
    })}
  </div>`;
}
