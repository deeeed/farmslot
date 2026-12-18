import { html, nothing } from 'lit';

import { splitFilePath } from './workspace-tree.js';

export const MAX_OPEN_WORKSPACE_TABS = 6;

export interface OpenWorkspaceTab {
  path: string;
  display: 'source' | 'diff';
  external?: boolean;
  lastUsedAt: number;
}

/**
 * Adds or updates a file in the bounded open-file tab strip. Existing tabs keep their visual slot
 * while refreshing `display` and recency; when exceeding `MAX_OPEN_WORKSPACE_TABS`, the least
 * recently used tab is evicted.
 */
export function recordOpenWorkspaceTab(
  tabs: readonly OpenWorkspaceTab[],
  incoming: Omit<OpenWorkspaceTab, 'lastUsedAt'>,
  now = Date.now(),
): OpenWorkspaceTab[] {
  if (!incoming.path) return [...tabs];
  const existingIndex = tabs.findIndex((tab) => tab.path === incoming.path);
  if (existingIndex >= 0) {
    return tabs.map((tab, index) =>
      index === existingIndex ? { ...tab, ...incoming, lastUsedAt: now } : tab,
    );
  }
  const next: OpenWorkspaceTab[] = [...tabs, { ...incoming, lastUsedAt: now }];
  if (next.length <= MAX_OPEN_WORKSPACE_TABS) return next;
  let oldestIndex = 0;
  for (let i = 1; i < next.length - 1; i++) {
    if (next[i].lastUsedAt < next[oldestIndex].lastUsedAt) {
      oldestIndex = i;
    }
  }
  next.splice(oldestIndex, 1);
  return next;
}

export function closeOpenWorkspaceTab(
  tabs: readonly OpenWorkspaceTab[],
  pathToClose: string,
  activePath: string,
): { tabs: OpenWorkspaceTab[]; nextActive?: OpenWorkspaceTab } {
  const index = tabs.findIndex((tab) => tab.path === pathToClose);
  if (index < 0) return { tabs: [...tabs] };
  const next = tabs.filter((_, idx) => idx !== index);
  if (activePath !== pathToClose) {
    return { tabs: next };
  }
  const nextActive = next[index] ?? next[index - 1];
  return { tabs: next, nextActive };
}

function tabDisplayLabel(tab: OpenWorkspaceTab, duplicateBasenames: ReadonlySet<string>): string {
  const { dir, base } = splitFilePath(tab.path);
  if (!duplicateBasenames.has(base) || !dir) return base || tab.path;
  const parent = dir.replace(/\/$/, '').split('/').at(-1);
  return parent ? `${parent}/${base}` : base;
}

export interface OpenTabsStripContext {
  tabs: readonly OpenWorkspaceTab[];
  activePath: string;
  onSelect: (tab: OpenWorkspaceTab) => void;
  onClose: (path: string) => void;
}

export function renderOpenFileTabs(ctx: OpenTabsStripContext) {
  if (ctx.tabs.length === 0) return nothing;
  const baseCounts = new Map<string, number>();
  for (const tab of ctx.tabs) {
    const { base } = splitFilePath(tab.path);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [base, count] of baseCounts) {
    if (count > 1) duplicates.add(base);
  }
  return html`<div
    class="ws-open-tabs"
    role="tablist"
    aria-label="Open files"
    data-testid="workspace-open-tabs"
  >
    ${ctx.tabs.map((tab) => {
      const active = tab.path === ctx.activePath;
      const label = tabDisplayLabel(tab, duplicates);
      return html`<div
        class="ws-open-tab ${active ? 'active' : ''}"
        data-testid="workspace-open-tab"
        data-path=${tab.path}
        @auxclick=${(event: MouseEvent) => {
          if (event.button === 1) {
            event.preventDefault();
            ctx.onClose(tab.path);
          }
        }}
      >
        <button
          type="button"
          class="ws-open-tab-btn"
          role="tab"
          aria-selected=${active}
          title=${tab.path}
          @click=${() => ctx.onSelect(tab)}
        >
          <span class="ws-open-tab-label">${label}</span>
        </button>
        <button
          type="button"
          class="ws-open-tab-close"
          data-testid="workspace-tab-close"
          aria-label=${`Close ${label}`}
          title=${`Close ${tab.path}`}
          @click=${(event: MouseEvent) => {
            event.stopPropagation();
            ctx.onClose(tab.path);
          }}
        >
          ×
        </button>
      </div>`;
    })}
  </div>`;
}
