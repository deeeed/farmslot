import { html, nothing, svg } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { repeat } from 'lit/directives/repeat.js';

import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { tabId, type WorkbenchTab } from '../workbench/workbench-model.js';
import type { TabInfo } from '../workspace/tab-bar.js';

import type { SlotView } from './slot-view.js';
import { renderIdeDivider } from './slot-view-ide-divider.js';
import {
  isSidebarTool,
  type PanelTool,
  type SidebarTool,
  slotTabArea,
} from './slot-view-ide-model.js';
import {
  renderFileNotice,
  renderGateCard,
  renderNewFilePrompt,
  renderRecoveryOverlay,
  renderRunPanel,
  renderSession,
  renderSlotViewChat,
  type ToolButton,
  toolButtons,
} from './slot-view-main-renderers.js';
import { slotViewSession } from './slot-view-session-model.js';
import { isFileTab, slotItem, slotTool } from './slot-view-tabs.js';
import { isKeptSlotTab, slotTabLabel, slotViewGate } from './slot-view-workbench.js';
import { renderSlotViewTab } from './slot-view-workbench-renderers.js';

/** The slot in the layout the operator chose. */
export function renderSlotViewBody(view: SlotView) {
  return view._workbench.ide ? renderSlotViewIde(view) : renderSlotViewChat(view);
}

/** Files in the middle, lists on the left, and the chat docked beside or below them. */
function renderSlotViewIde(view: SlotView) {
  const layout = view._workbench;
  return html`${layout.narrow ? renderFileNotice(view) : nothing}
    <div
      class="sv-body sv-ide ${layout.narrow ? 'narrow' : ''}"
      data-testid="slot-ide"
      data-area=${layout.narrow ? layout.area : ''}
    >
      ${renderActivityBar(view)} ${renderSidebar(view)}
      <div class="sv-ide-main" data-dock=${layout.panelDock}>
        <div class="sv-ide-center" ?hidden=${!layout.sees('editor') && !layout.sees('streams')}>
          ${renderEditors(view)} ${renderStreams(view)}
        </div>
        ${renderPanel(view)}
      </div>
      ${renderRail(view)} ${renderRecoveryOverlay(view)}
    </div>`;
}

// --- Activity bar and sidebar ---

/** 16x16 outlines in the button's own color, as in the app's own sidebar. */
const ICONS: Record<SidebarTool | 'editor' | 'chat' | 'streams', string> = {
  files: 'M5.5 1.75h4.75l3 3v6.5H5.5zM10 2v3h3M2.75 4.75v9.5h7.5',
  search: 'M10.75 6.5a4.25 4.25 0 1 1-8.5 0 4.25 4.25 0 0 1 8.5 0zM9.6 9.6l4.4 4.4',
  changes:
    'M6 3.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM6 12.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM13.5 5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM4.25 5.25v5.5M11.75 6.75c0 2.5-7.5 1.5-7.5 4',
  branch: 'M8 2v7M4.5 5.5h7M4.5 13h7',
  info: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM8 7.5V11M8 5h.01',
  editor: 'M5.5 4 1.75 8l3.75 4M10.5 4l3.75 4-3.75 4',
  chat: 'M2 2.75h12v8.5H7.5L4.5 14v-2.75H2z',
  streams: 'M4.5 1.75h7v12.5h-7zM7.25 12h1.5',
};

const icon = (name: keyof typeof ICONS) =>
  svg`<svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
  ><path d=${ICONS[name]} /></svg>`;

const ACTIVITY_LABELS: Record<SidebarTool, string> = {
  files: 'Files',
  search: 'Search',
  changes: 'Source Control',
  branch: 'Branch Changes',
  info: 'Info and actions',
};

const badge = (count: number) =>
  count ? html`<span class="sv-activity-badge">${count > 99 ? '99+' : count}</span>` : nothing;

function renderActivityBar(view: SlotView) {
  const layout = view._workbench;
  const hint = shortcutHint('slot.fileSidebar');
  return html`<div
    class="sv-activity-bar"
    role="toolbar"
    aria-label="Sidebar"
    data-testid="slot-activity-bar"
  >
    ${toolButtons(view).flatMap(({ tool, count }) =>
      isSidebarTool(tool)
        ? [
            html`<button
              type="button"
              class="sv-activity-btn"
              data-testid="slot-activity-${tool}"
              aria-label=${ACTIVITY_LABELS[tool]}
              aria-pressed=${layout.isShown(slotTool(tool))}
              title="${ACTIVITY_LABELS[tool]}${hint ? ` (${hint} shows or hides the sidebar)` : ''}"
              @click=${() => layout.toggleTab(slotTool(tool))}
            >
              ${icon(tool)}${badge(count)}
            </button>`,
          ]
        : [],
    )}
  </div>`;
}

/** Tools that are open, or were and hold what the operator did in them. */
function mountedTools<Tool extends PanelTool | SidebarTool>(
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
const ownerOf = (view: SlotView) => `${view.slotId} ${view._workbenchRunId}`;

function renderSidebar(view: SlotView) {
  const layout = view._workbench;
  const shown = layout.sees('sidebar');
  const { activity } = layout.tools;
  return html`<aside
      class="sv-sidebar"
      data-testid="slot-sidebar"
      aria-label=${ACTIVITY_LABELS[activity]}
      style="width:${layout.size('sidebar')}px"
      ?hidden=${!shown}
    >
      ${activity === 'changes'
        ? nothing // Its own heading folds the list.
        : html`<div class="sv-sidebar-title">${ACTIVITY_LABELS[activity]}</div>`}
      ${repeat(
        mountedTools(view, activity, shown, isSidebarTool),
        (tool) => `${ownerOf(view)} ${tool}`,
        (tool) =>
          html`<div class="sv-ide-body" data-tool=${tool} ?hidden=${tool !== activity}>
            ${renderSlotViewTab(view, slotTool(tool))}
          </div>`,
      )}
    </aside>
    ${shown && !layout.narrow ? renderIdeDivider(layout, 'sidebar', 1) : nothing}`;
}

// --- Editor ---

/** How the tab bar names a tab: a file by its path, anything else by its kind too. */
const tabKey = (tab: WorkbenchTab) => (isFileTab(tab) ? tab.ref : tabId(tab));

function tabInfo(view: SlotView, tab: WorkbenchTab): TabInfo {
  return {
    path: tabKey(tab),
    type: tab.kind === 'diff' ? 'diff' : 'file',
    pinned: !tab.preview,
    ...(isFileTab(tab) ? {} : { label: slotTabLabel(view, tab) }),
  };
}

function renderEditors(view: SlotView) {
  const layout = view._workbench;
  const panes = layout.editorPanes;
  return html`<div class="sv-ide-editors" ?hidden=${!layout.sees('editor')}>
    ${renderNewFilePrompt(view)}
    <div class="sv-ide-panes" data-testid="slot-editor">
      ${repeat(
        panes,
        ({ index }) => index,
        (pane, at) =>
          html`${at > 0 ? renderIdeDivider(layout, 'split', 1) : nothing}
          ${renderEditorPane(view, pane, panes.length > 1)}`,
      )}
    </div>
    ${
      // Below the files, so a short refresh moves nothing on the page.
      layout.narrow ? nothing : renderFileNotice(view)
    }
  </div>`;
}

/** A tab closed by a key can take its whole bar away: the focus goes to the tabs still there. */
function keepTabFocus(view: SlotView, { currentTarget: bar }: Event): void {
  if (!(bar instanceof HTMLElement) || !bar.shadowRoot?.activeElement) return;
  requestAnimationFrame(() => {
    const [tab] = [bar, ...view.querySelectorAll<HTMLElement>('tab-bar')]
      .filter(({ isConnected }) => isConnected)
      .flatMap(({ shadowRoot }) => [
        ...(shadowRoot?.querySelectorAll<HTMLElement>('.tab[tabindex="0"]') ?? []),
      ]);
    (tab ?? view.querySelector<HTMLElement>('[data-testid="slot-new-file-tab"]'))?.focus();
  });
}

function renderEditorPane(
  view: SlotView,
  { index, tabs, active, focused }: SlotView['_workbench']['editorPanes'][number],
  split: boolean,
) {
  const layout = view._workbench;
  const shown = tabs.find((tab) => tabId(tab) === active);
  const find = (event: CustomEvent<{ path: string }>) =>
    tabs.find((tab) => tabKey(tab) === event.detail.path);
  const act = (run: (tab: WorkbenchTab) => void) => (event: CustomEvent<{ path: string }>) => {
    const tab = find(event);
    if (tab) run(tab);
  };
  return html`<section
    class="sv-ide-pane ${split && focused ? 'focused' : ''}"
    data-testid="slot-editor-pane"
    data-pane=${index}
    aria-label=${split ? `Editor ${index + 1}` : 'Editor'}
    style=${split && index === 0 ? `flex:0 1 ${layout.size('split')}%` : ''}
    @pointerdown=${() => layout.focus(index)}
    @focusin=${() => layout.focus(index)}
  >
    <div class="sv-tab-row">
      <tab-bar
        keys
        .tabs=${tabs.map((tab) => tabInfo(view, tab))}
        .activeTab=${shown ? tabKey(shown) : ''}
        @tab-select=${act((tab) => layout.select(tabId(tab)))}
        @tab-pin=${act((tab) => layout.pin(tab))}
        @tab-close=${(event: CustomEvent<{ path: string }>) => {
          keepTabFocus(view, event);
          act((tab) => layout.close(tab))(event);
        }}
      ></tab-bar>
      <button
        type="button"
        class="sv-tab-action"
        data-testid="slot-new-file-tab"
        title="New file (${shortcutHint('slot.newFile')})"
        aria-label="New file"
        @click=${() => view._promptNewFile()}
      >
        +
      </button>
      ${shown && !layout.narrow
        ? html`<button
            type="button"
            class="sv-tab-action"
            data-testid="slot-split"
            title=${tabs.length > 1
              ? 'Move this tab to the other editor'
              : 'Open the next file in a second editor'}
            @click=${() => layout.split(index)}
          >
            Split
          </button>`
        : nothing}
    </div>
    ${shown
      ? keyed(
          `${ownerOf(view)} ${active}`,
          html`<div class="sv-ide-body" data-testid="slot-editor-body" data-tab=${active}>
            ${renderSlotViewTab(view, shown)}
          </div>`,
        )
      : html`<div class="sv-empty-editor">
          <p>
            Select a file on the left, or press ${shortcutHint('find.file')} to find one.<br />
            Alt+click opens a file in a second editor.
          </p>
        </div>`}
  </section>`;
}

function renderStreams(view: SlotView) {
  const layout = view._workbench;
  if (!layout.sees('streams')) return nothing;
  return html`${layout.narrow ? nothing : renderIdeDivider(layout, 'streams', -1)}
    <div class="sv-streams" data-testid="slot-streams" style="width:${layout.size('streams')}px">
      ${renderSlotViewTab(view, slotItem('device', layout.tools.device))}
    </div>`;
}

// --- Docked panel ---

type PanelTab = Omit<ToolButton, 'tool'> & { tool: PanelTool; label: string };

function panelTabs(view: SlotView): PanelTab[] {
  const { chat } = slotViewSession(view);
  const { panelTool } = view._workbench.tools;
  const tools = toolButtons(view).flatMap(({ tool, count }) =>
    isSidebarTool(tool) ? [] : [{ tool, count, label: slotTabLabel(view, slotTool(tool)) }],
  );
  const at = (tool: PanelTool) => tools.filter((tab) => tab.tool === tool);
  const terminal = at('host-terminal');
  const gate = slotViewGate(view);
  const listed: PanelTool[] = ['host-terminal', 'gate'];
  return [
    { tool: 'session', count: 0, label: chat ? 'Chat' : terminal.length ? 'Worker' : 'Terminal' },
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

function moveInPanelTabs(view: SlotView, tabs: readonly PanelTab[], event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const at = tabs.findIndex(({ tool }) => tool === view._workbench.tools.panelTool);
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

const gateBadge = (tool: PanelTool, count: number) =>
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

function renderPanel(view: SlotView) {
  const layout = view._workbench;
  const shown = layout.sees('panel');
  const dock = layout.panelDock;
  const { panelTool } = layout.tools;
  const tabs = panelTabs(view);
  const size = `${dock === 'right' ? 'width' : 'height'}:${layout.size(dock)}px`;
  return html`${shown && !layout.narrow ? renderIdeDivider(layout, dock, -1) : nothing}
    <section
      class="sv-panel"
      data-testid="slot-panel"
      aria-label="Chat and tools"
      style=${size}
      ?hidden=${!shown}
    >
      <div class="sv-panel-bar">
        <div
          class="sv-panel-tabs"
          role="tablist"
          aria-label="Chat and tools"
          @keydown=${(event: KeyboardEvent) => moveInPanelTabs(view, tabs, event)}
        >
          ${tabs.map(({ tool, count, label }) => {
            const active = tool === panelTool;
            return html`<button
              type="button"
              role="tab"
              class="sv-panel-tab"
              data-testid="slot-panel-${tool}"
              aria-selected=${active}
              tabindex=${active ? 0 : -1}
              @click=${() => layout.choosePanelTool(tool)}
            >
              ${label}${gateBadge(tool, count)}
            </button>`;
          })}
        </div>
        <div class="sv-panel-controls" role="group" aria-label="Panel position">
          ${(['right', 'bottom'] as const).map(
            (choice) =>
              html`<button
                type="button"
                class="sv-panel-control sv-panel-dock"
                data-testid="slot-panel-dock-${choice}"
                aria-pressed=${dock === choice}
                title="Dock ${choice === 'right' ? 'beside' : 'below'} the editor"
                @click=${() => layout.setPanelDock(choice)}
              >
                ${choice === 'right' ? 'Right' : 'Bottom'}
              </button>`,
          )}
          <button
            type="button"
            class="sv-panel-control"
            data-testid="slot-panel-close"
            aria-label="Hide the panel"
            title="Hide the panel; Chat at the right edge shows it again"
            @click=${() => layout.togglePanel()}
          >
            ×
          </button>
        </div>
      </div>
      <div class="sv-ide-body" data-tool="session" ?hidden=${panelTool !== 'session'}>
        ${renderRunPanel(view)}${renderGateCard(view)}${renderSession(view)}
      </div>
      ${repeat(
        mountedTools(view, panelTool, shown, (tool): tool is PanelTool => isPanelTool(tool)),
        (tool) => `${ownerOf(view)} ${tool}`,
        (tool) =>
          html`<div
            class="sv-ide-body"
            data-testid="slot-panel-body"
            data-tool=${tool}
            ?hidden=${tool !== panelTool}
          >
            ${isPanelTool(tool) ? renderSlotViewTab(view, slotTool(tool)) : nothing}
          </div>`,
      )}
    </section>`;
}

/** Shows and hides what is on the right. On a narrow screen it also leads back to the editor. */
function renderRail(view: SlotView) {
  const layout = view._workbench;
  const chat = slotViewSession(view).chat ? 'Chat' : 'Terminal';
  const panel = layout.sees('panel');
  const button = (
    name: 'editor' | 'chat' | 'streams',
    label: string,
    pressed: boolean,
    press: () => void,
    extra: unknown = nothing,
  ) =>
    html`<button
      type="button"
      class="sv-activity-btn"
      data-testid="slot-rail-${name}"
      aria-label=${label}
      aria-pressed=${pressed}
      title=${label}
      @click=${press}
    >
      ${icon(name)}${extra}
    </button>`;
  const gate = !panel && slotViewGate(view) ? gateBadge('gate', 1) : nothing;
  return html`<div class="sv-rail" role="toolbar" aria-label="Panels">
    ${layout.narrow
      ? button('editor', 'Editor', layout.sees('editor'), () => layout.showEditor())
      : nothing}
    ${button('chat', chat, panel, () => layout.togglePanel(), gate)}
    ${view._resources.length || layout.sees('streams')
      ? button('streams', 'Streams', layout.sees('streams'), () => layout.toggleStreams())
      : nothing}
  </div>`;
}
