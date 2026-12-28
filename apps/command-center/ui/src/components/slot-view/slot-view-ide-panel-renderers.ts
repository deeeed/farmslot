import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import type { SlotView } from './slot-view.js';
import { renderIdeDivider } from './slot-view-ide-divider.js';
import {
  isSidebarTool,
  PANEL_DOCKS,
  type PanelDock,
  type PanelTool,
  type SidebarTool,
  slotTabArea,
} from './slot-view-ide-model.js';
import {
  renderGateCard,
  renderRunPanel,
  renderSession,
  type ToolButton,
  toolButtons,
} from './slot-view-main-renderers.js';
import { slotViewSession } from './slot-view-session-model.js';
import { slotTool } from './slot-view-tabs.js';
import { isKeptSlotTab, slotTabLabel, slotViewGate } from './slot-view-workbench.js';
import { renderSlotViewTab } from './slot-view-workbench-renderers.js';

/** Tools that are open, or were and hold what the operator did in them. */
export function mountedTools<Tool extends PanelTool | SidebarTool>(
  view: SlotView,
  active: Tool,
  shown: boolean,
  here: (tool: string) => tool is Tool,
): Tool[] {
  const { opened } = view._workbench;
  if (shown) opened.add(active);
  return [...opened]
    .filter(here)
    .filter((tool) => (shown && tool === active) || isKeptSlotTab({ kind: tool }))
    .sort();
}

/** What a hidden tool holds belongs to one slot or run. */
export const ownerOf = (view: SlotView) => `${view.slotId} ${view._workbenchRunId}`;

/** The tabs of the panel, which the styles keep this high with its border. */
const PANEL_BAR_HEIGHT = 31;

type PanelTab = Omit<ToolButton, 'tool'> & { tool: PanelTool; label: string };

/** The slot's own conversation. A worker without one has its terminal there. */
function sessionLabel(view: SlotView): string {
  if (slotViewSession(view).chat) return 'Chat';
  return toolButtons(view).some(({ tool }) => tool === 'host-terminal') ? 'Worker' : 'Terminal';
}

function panelTabs(view: SlotView): PanelTab[] {
  const { panelTool } = view._workbench.tools;
  const tools = toolButtons(view).flatMap(({ tool, count }) =>
    isSidebarTool(tool) ? [] : [{ tool, count, label: slotTabLabel(view, slotTool(tool)) }],
  );
  const at = (tool: PanelTool) => tools.filter((tab) => tab.tool === tool);
  const terminal = at('host-terminal');
  const gate = slotViewGate(view);
  const listed: PanelTool[] = ['host-terminal', 'gate'];
  return [
    ...(view._workbench.detached
      ? []
      : [{ tool: 'session' as const, count: 0, label: sessionLabel(view) }]),
    ...terminal,
    ...(gate || panelTool === 'gate'
      ? [{ tool: 'gate' as const, count: gate ? 1 : 0, label: gate ? gate.label : 'Gate' }]
      : []),
    ...tools.filter(({ tool }) => !listed.includes(tool)),
    // An address can name a tool this slot does not offer now.
    ...(panelTool === 'session' || panelTool === 'gate' || at(panelTool).length
      ? []
      : [{ tool: panelTool, count: 0, label: slotTabLabel(view, slotTool(panelTool)) }]),
  ];
}

const isPanelTool = (tool: string): tool is Exclude<PanelTool, 'session'> =>
  tool !== 'session' && slotTabArea({ kind: tool }) === 'panel';

function moveInPanelTabs(
  view: SlotView,
  tabs: readonly PanelTab[],
  active: PanelTool,
  event: KeyboardEvent,
): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const at = tabs.findIndex(({ tool }) => tool === active);
  const to = {
    ArrowLeft: tabs.at(at - 1),
    ArrowRight: tabs[(at + 1) % tabs.length],
    Home: tabs[0],
    End: tabs.at(-1),
  }[event.key];
  if (!to) return;
  event.preventDefault();
  view._workbench.choosePanelTool(to.tool);
  void view.updateComplete.then(() =>
    view.querySelector<HTMLElement>('.sv-panel-tab[aria-selected="true"]')?.focus(),
  );
}

const DOCKS: Record<PanelDock, { label: string; title: string }> = {
  left: { label: 'Left', title: 'Dock the chat left of the files' },
  right: { label: 'Right', title: 'Dock the chat right of the editor' },
  bottom: { label: 'Bottom', title: 'Dock the chat in the panel below the editor' },
};

export const gateBadge = (tool: PanelTool, count: number) =>
  tool === 'gate' && count
    ? html`<span
        class="sv-review-badge"
        data-testid="slot-gate-badge"
        aria-label="1 gate waiting for you"
        >1</span
      >`
    : count
      ? html`<span class="sv-tool-count">${count}</span>`
      : nothing;

/** Where the chat is docked, and the button that hides what holds it. */
function renderDockControls(layout: SlotView['_workbench']) {
  return html`<div class="sv-panel-controls" role="group" aria-label="Chat position">
    ${PANEL_DOCKS.map(
      (choice) =>
        html`<button
          type="button"
          class="sv-panel-control sv-panel-dock"
          data-testid="slot-panel-dock-${choice}"
          aria-pressed=${layout.panelDock === choice}
          title=${DOCKS[choice].title}
          @click=${() => layout.setPanelDock(choice)}
        >
          ${DOCKS[choice].label}
        </button>`,
    )}
    ${layout.detached
      ? renderHide('slot-chat-close', 'the chat', () => layout.toggleChat())
      : renderHide('slot-panel-close', 'the panel', () => layout.toggleChat())}
  </div>`;
}

const renderHide = (id: string, what: string, hide: () => void) =>
  html`<button
    type="button"
    class="sv-panel-control"
    data-testid=${id}
    aria-label="Hide ${what}"
    title="Hide ${what}; the button at the right edge shows it again"
    @click=${hide}
  >
    ×
  </button>`;

/** The tools below the editor, with the tab of a chat that is docked there. */
export function renderPanel(view: SlotView) {
  const layout = view._workbench;
  const shown = layout.sees('panel');
  const tabs = panelTabs(view);
  const { panelTool } = layout.tools;
  // Without the chat's tab another tool stands in until one is chosen, never a gate by itself.
  const standIn = tabs.find(({ tool }) => tool !== 'gate')?.tool ?? 'task';
  const active = tabs.some(({ tool }) => tool === panelTool) ? panelTool : standIn;
  const above = layout.sees('editor') || layout.sees('streams');
  return html`${shown && above && !layout.narrow ? renderIdeDivider(layout, 'bottom', -1) : nothing}
    <section
      class="sv-panel ${active === 'session' ? 'tabs-only' : ''}"
      data-testid="slot-panel"
      aria-label=${layout.detached ? 'Tools' : 'Chat and tools'}
      style="height:${layout.size('bottom')}px"
      ?hidden=${!shown}
    >
      <div class="sv-panel-bar">
        <div
          class="sv-panel-tabs"
          role="tablist"
          aria-label=${layout.detached ? 'Tools' : 'Chat and tools'}
          @keydown=${(event: KeyboardEvent) => moveInPanelTabs(view, tabs, active, event)}
        >
          ${tabs.map(({ tool, count, label }) => {
            const selected = tool === active;
            return html`<button
              type="button"
              role="tab"
              class="sv-panel-tab"
              data-testid="slot-panel-${tool}"
              aria-selected=${selected}
              tabindex=${selected ? 0 : -1}
              @click=${() => layout.choosePanelTool(tool)}
            >
              ${label}${gateBadge(tool, count)}
            </button>`;
          })}
        </div>
        ${layout.detached
          ? html`<div class="sv-panel-controls">
              ${renderHide('slot-panel-close', 'the panel', () => layout.togglePanel())}
            </div>`
          : renderDockControls(layout)}
      </div>
      ${repeat(
        mountedTools(view, active, shown, (tool): tool is PanelTool => isPanelTool(tool)),
        (tool) => `${ownerOf(view)} ${tool}`,
        (tool) =>
          html`<div
            class="sv-ide-body"
            data-testid="slot-panel-body"
            data-tool=${tool}
            ?hidden=${tool !== active}
          >
            ${isPanelTool(tool) ? renderSlotViewTab(view, slotTool(tool)) : nothing}
          </div>`,
      )}
    </section>`;
}

/**
 * The chat or terminal. It has one place in the page and the styles put it left, right, or under the
 * tabs of the panel, so docking never mounts it again and keeps what was typed.
 */
export function renderChat(view: SlotView) {
  const layout = view._workbench;
  const { detached, panelDock: dock } = layout;
  const shown = layout.sees('chat');
  const beside = layout.sees('sidebar') || layout.sees('editor') || layout.sees('streams');
  return html`${detached && shown && beside
      ? renderIdeDivider(layout, dock, dock === 'left' ? 1 : -1)
      : nothing}
    <section
      class="sv-chat"
      data-testid="slot-chat"
      aria-label=${sessionLabel(view)}
      style=${detached
        ? `width:${layout.size(dock)}px`
        : `height:${layout.size('bottom') - PANEL_BAR_HEIGHT}px`}
      ?hidden=${!shown}
    >
      ${detached
        ? html`<div class="sv-panel-bar">
            <span class="sv-chat-title">${sessionLabel(view)}</span>
            ${renderDockControls(layout)}
          </div>`
        : nothing}
      <div class="sv-ide-body" data-tool="session">
        ${renderRunPanel(view)}${renderGateCard(view)}${renderSession(view)}
      </div>
    </section>`;
}
