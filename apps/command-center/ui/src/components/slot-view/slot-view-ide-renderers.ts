import { html, nothing, svg } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { repeat } from 'lit/directives/repeat.js';

import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { tabId, type WorkbenchTab } from '../workbench/workbench-model.js';
import type { TabInfo } from '../workspace/tab-bar.js';

import type { SlotView } from './slot-view.js';
import { renderIdeDivider } from './slot-view-ide-divider.js';
import { isSidebarTool, type SidebarTool } from './slot-view-ide-model.js';
import {
  gateBadge,
  mountedTools,
  ownerOf,
  renderChat,
  renderPanel,
} from './slot-view-ide-panel-renderers.js';
import {
  renderFileNotice,
  renderNewFilePrompt,
  renderRecoveryOverlay,
  toolButtons,
} from './slot-view-main-renderers.js';
import { slotViewSession } from './slot-view-session-model.js';
import { isFileTab, slotItem, slotTool } from './slot-view-tabs.js';
import { slotTabLabel, slotViewGate } from './slot-view-workbench.js';
import { renderSlotViewTab } from './slot-view-workbench-renderers.js';

/** Lists on the left, files over their panel, and the chat outside both or as a tab of that panel. */
export function renderSlotViewBody(view: SlotView) {
  const layout = view._workbench;
  const center = layout.sees('editor') || layout.sees('streams');
  return html`${layout.noticeInEditor ? nothing : renderFileNotice(view)}
    <div
      class="sv-body sv-ide ${layout.narrow ? 'narrow' : layout.tight ? 'tight' : ''}"
      data-testid="slot-ide"
      data-area=${layout.narrow ? layout.area : ''}
    >
      ${renderActivityBar(view)} ${renderSidebar(view)}
      <div class="sv-ide-main" data-dock=${layout.detached ? layout.panelDock : 'bottom'}>
        <div class="sv-ide-stack" ?hidden=${!center && !layout.sees('panel')}>
          <div class="sv-ide-center" ?hidden=${!center}>
            ${renderEditors(view)} ${renderStreams(view)}
          </div>
          ${renderPanel(view)}
        </div>
        ${renderChat(view)}
      </div>
      ${renderRail(view)} ${renderRecoveryOverlay(view)}
    </div>`;
}

// --- Activity bar and sidebar ---

/** 16x16 outlines in the button's own color, as in the app's own sidebar. */
const ICONS: Record<SidebarTool | 'editor' | 'chat' | 'panel' | 'streams', string> = {
  files: 'M5.5 1.75h4.75l3 3v6.5H5.5zM10 2v3h3M2.75 4.75v9.5h7.5',
  search: 'M10.75 6.5a4.25 4.25 0 1 1-8.5 0 4.25 4.25 0 0 1 8.5 0zM9.6 9.6l4.4 4.4',
  changes:
    'M6 3.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM6 12.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM13.5 5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM4.25 5.25v5.5M11.75 6.75c0 2.5-7.5 1.5-7.5 4',
  branch: 'M8 2v7M4.5 5.5h7M4.5 13h7',
  info: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM8 7.5V11M8 5h.01',
  editor: 'M5.5 4 1.75 8l3.75 4M10.5 4l3.75 4-3.75 4',
  chat: 'M2 2.75h12v8.5H7.5L4.5 14v-2.75H2z',
  panel: 'M2 2.75h12v10.5H2zM2 9h12',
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
      layout.noticeInEditor ? renderFileNotice(view) : nothing
    }
  </div>`;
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
        @tab-close=${act((tab) => layout.close(tab))}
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
  return html`${layout.narrow || layout.tight ? nothing : renderIdeDivider(layout, 'streams', -1)}
    <div class="sv-streams" data-testid="slot-streams" style="width:${layout.size('streams')}px">
      ${renderSlotViewTab(view, slotItem('device', layout.tools.device))}
    </div>`;
}

// --- Rail ---

/** Shows and hides the chat, the panel and the streams. Where parts take turns it also shows the editor. */
function renderRail(view: SlotView) {
  const layout = view._workbench;
  const { detached } = layout;
  const chat = slotViewSession(view).chat ? 'Chat' : 'Terminal';
  const panel = layout.sees('panel');
  const button = (
    name: 'editor' | 'chat' | 'panel' | 'streams',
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
    ${layout.narrow || layout.tight
      ? button('editor', 'Editor', layout.sees('editor'), () => layout.showEditor())
      : nothing}
    ${detached
      ? html`${button('chat', chat, layout.sees('chat'), () => layout.toggleChat())}
        ${button('panel', 'Panel', panel, () => layout.togglePanel(), gate)}`
      : button('chat', chat, panel, () => layout.toggleChat(), gate)}
    ${view._resources.length || layout.sees('streams')
      ? button('streams', 'Streams', layout.sees('streams'), () => layout.toggleStreams())
      : nothing}
  </div>`;
}
