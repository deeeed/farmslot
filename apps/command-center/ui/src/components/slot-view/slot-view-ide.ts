import type { ReactiveControllerHost } from 'lit';

import { panelStateScope } from '../../utils/panel-state-scope.js';
import type { WorkbenchLayout } from '../../utils/panel-state-storage.js';
import {
  buildHash,
  hashParams,
  hashRoute,
  navigateHash,
  readHashField,
} from '../../utils/url-state.js';
import {
  readWorkbenchPrefs,
  saveWorkbenchPrefs,
  type WorkbenchDock,
} from '../../utils/workbench-prefs-storage.js';
import {
  activeTab,
  allTabs,
  closeTab,
  focusTab,
  openTab,
  otherPane,
  type PaneIndex,
  tabId,
  type WorkbenchPane,
  type WorkbenchTab,
} from '../workbench/workbench-model.js';
import type { NamedWorkbench, WorkbenchOptions } from '../workbench/workbench-options.js';
import { WorkbenchPanes } from '../workbench/workbench-panes.js';

import { keepEditorFocus } from './slot-view-ide-focus.js';
import {
  clampIdeSize,
  IDE_SIZES,
  type IdeArea,
  type IdeSize,
  type IdeTools,
  isSidebarTool,
  type PanelDock,
  type PanelTool,
  panelTool,
  shownTools,
  slotTabArea,
  toolHidden,
  toolShown,
} from './slot-view-ide-model.js';
import { SLOT_MODE_VIEW, type SlotMode } from './slot-view-mode.js';
import { slotTool } from './slot-view-tabs.js';

const IDE_ROUTE = 'slot-ide';
/** At this width and below, one part of the layout is shown at a time. */
const NARROW = '(max-width: 1000px)';
/** So it is where a wide app sidebar leaves less than every part needs at its smallest. */
const LEAST_WIDTH = 740;
const DESKTOP_WIDTH = 1024;

/** What an address names for the layout it was written in. The other one keeps the files only. */
const LAYOUT_PARAMS = ['tab', 'activity', 'session', 'resource', 'workbench', 'reviewDrawer'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Where a slot shows its tabs. In Chat mode that is the shared workbench beside the chat. In IDE
 * mode the lists are in the sidebar, files in the editor's two panes, devices beside them, and the
 * chat with the other tools in a docked panel. Callers open and close tabs the same way in both.
 */
export class SlotLayout extends WorkbenchPanes {
  /** The operator's own choice; `visit` is what the address shows over it. */
  private own: IdeTools = this.initialTools();
  private visiting: Partial<IdeTools> = {};
  private dragged?: { name: IdeSize; size: number };
  private readonly media =
    typeof matchMedia === 'function' ? matchMedia(NARROW) : { matches: false };
  private observer?: ResizeObserver;
  /** The room the slot has, once measured. */
  private width = 0;
  /** The part a narrow screen shows. */
  area: IdeArea = 'panel';
  /** Tools shown since the slot arrived: those keep what was typed in them while hidden. */
  readonly opened = new Set<string>();

  constructor(
    private readonly view: ReactiveControllerHost,
    options: WorkbenchOptions,
  ) {
    super(view, options);
  }

  hostConnected(): void {
    if (this.media instanceof EventTarget) this.media.addEventListener('change', this.resized);
    if (typeof ResizeObserver === 'undefined' || !(this.view instanceof Element)) return;
    this.observer = new ResizeObserver(([entry]) => {
      const { narrow } = this;
      this.width = entry?.contentRect.width ?? 0;
      if (narrow !== this.narrow) this.resized();
    });
    this.observer.observe(this.view);
  }

  hostDisconnected(): void {
    if (this.media instanceof EventTarget) this.media.removeEventListener('change', this.resized);
    this.observer?.disconnect();
  }

  private readonly resized = () => this.show(this.panes);

  // --- Mode ---

  get mode(): SlotMode {
    return readHashField(SLOT_MODE_VIEW) || this.ownMode;
  }

  get ide(): boolean {
    return this.mode === 'ide';
  }

  private get ownMode(): SlotMode {
    return this.choices.mode === 'chat' ? 'chat' : 'ide';
  }

  /** The `layout` value that shows a reader the same mode, whatever they chose themselves. */
  get addressMode(): SlotMode | '' {
    return this.ide && this.ownMode === 'ide' ? '' : this.mode;
  }

  setMode(mode: SlotMode): void {
    if (mode === this.mode) return;
    this.saveChoices({ mode });
    // The address decides the mode, so it changes first. The file on screen stays on screen.
    const params = hashParams();
    for (const name of LAYOUT_PARAMS) params.delete(name);
    SLOT_MODE_VIEW.write(params, mode === 'ide' ? '' : mode);
    navigateHash(buildHash(hashRoute(), params), 'replace');
    this.view.requestUpdate();
  }

  protected override get layout(): WorkbenchLayout {
    return this.ide ? 'ide' : 'workbench';
  }

  protected override get route(): string {
    return this.ide ? IDE_ROUTE : super.route;
  }

  protected override get fixedDock(): WorkbenchDock | undefined {
    return this.ide ? 'split' : undefined;
  }

  // --- What the operator chose for every slot ---

  private get choices(): Record<string, string> {
    return readWorkbenchPrefs(IDE_ROUTE, panelStateScope()).choices ?? {};
  }

  private saveChoices(changes: Record<string, string>): void {
    const choices = { ...this.choices, ...changes };
    saveWorkbenchPrefs(IDE_ROUTE, { choices }, panelStateScope());
  }

  get panelDock(): PanelDock {
    return this.choices.dock === 'bottom' ? 'bottom' : 'right';
  }

  setPanelDock(dock: PanelDock): void {
    this.saveChoices({ dock });
    this.change({ panel: true });
  }

  size(name: IdeSize): number {
    if (this.dragged?.name === name) return this.dragged.size;
    return clampIdeSize(name, this.sizes[name] ?? IDE_SIZES[name].initial);
  }

  private get sizes(): Record<string, number> {
    return readWorkbenchPrefs(IDE_ROUTE, panelStateScope()).sizes;
  }

  /** Follows the pointer; `done` keeps the size. */
  resize(name: IdeSize, size: number, done: boolean): void {
    const next = clampIdeSize(name, size);
    this.dragged = done ? undefined : { name, size: next };
    if (done)
      saveWorkbenchPrefs(IDE_ROUTE, { sizes: { ...this.sizes, [name]: next } }, panelStateScope());
    this.view.requestUpdate();
  }

  // --- Sidebar, panel and streams ---

  get tools(): IdeTools {
    return { ...this.own, ...this.visiting };
  }

  get narrow(): boolean {
    return this.media.matches || (this.width > 0 && this.width < LEAST_WIDTH);
  }

  sees(area: IdeArea): boolean {
    if (this.narrow) return this.area === area;
    return area === 'editor' || this.tools[area];
  }

  /** The operator changed what is shown: it is their own from here on, with what a link opened. */
  private change(changes: Partial<IdeTools>, area?: IdeArea): void {
    const before = this.tools;
    this.own = { ...before, ...changes };
    if (this.narrow) {
      // Showing one part is no choice about the others.
      const { sidebar, panel, streams } = before;
      Object.assign(this.own, { sidebar, panel, streams });
      this.area = area ?? this.area;
    }
    this.visiting = {};
    const { sidebar, activity, panel } = this.own;
    this.saveChoices({
      activity,
      ...(sidebar === before.sidebar ? {} : { sidebar: sidebar ? 'open' : 'closed' }),
      ...(panel === before.panel ? {} : { panel: panel ? 'open' : 'closed' }),
    });
    // What a link opened in the editor becomes the operator's own together with the tools.
    this.choose(this.panes);
  }

  private get home(): IdeArea {
    return allTabs(this.panes).length ? 'editor' : 'panel';
  }

  /** The files shortcut: closes the sidebar, or opens it with the list it had. */
  toggleFiles(): void {
    if (!this.ide) this.toggleTab(slotTool('files'));
    else if (this.sees('sidebar')) this.change({ sidebar: false }, this.home);
    else this.change({ sidebar: true }, 'sidebar');
  }

  togglePanel(): void {
    this.change({ panel: !this.sees('panel') }, 'panel');
  }

  toggleStreams(): void {
    const shown = this.sees('streams');
    this.change({ streams: !shown }, shown ? this.home : 'streams');
  }

  showEditor(): void {
    this.change({}, 'editor');
  }

  choosePanelTool(tool: PanelTool): void {
    this.change({ panel: true, panelTool: tool }, 'panel');
  }

  private initialTools(): IdeTools {
    const { activity = '', sidebar, panel } = this.choices;
    const desktop = typeof window === 'undefined' || window.innerWidth >= DESKTOP_WIDTH;
    return {
      activity: isSidebarTool(activity) ? activity : 'files',
      sidebar: sidebar ? sidebar === 'open' : desktop,
      panel: panel !== 'closed',
      panelTool: 'session',
      streams: false,
      device: '',
    };
  }

  // --- The editor's panes ---

  /**
   * The panes on screen. An empty one is there while it waits for the next file. A narrow screen
   * has room for one, which lists the tabs of both.
   */
  get editorPanes(): readonly (WorkbenchPane & { index: PaneIndex; focused: boolean })[] {
    const { panes, focused } = this.panes;
    if (this.narrow) {
      const active = activeTab(this.panes) ?? activeTab(this.panes, otherPane(focused));
      return [
        {
          index: focused,
          focused: true,
          tabs: allTabs(this.panes),
          active: active ? tabId(active) : '',
        },
      ];
    }
    return ([0, 1] as const)
      .filter((index) => panes[index].tabs.length > 0 || focused === index)
      .map((index) => ({ ...panes[index], index, focused: focused === index }));
  }

  select(id: string): void {
    this.choose(focusTab(this.panes, id));
  }

  focus(pane: PaneIndex): void {
    if (this.panes.focused !== pane) this.focusPane(pane);
  }

  /** Moves the tab on screen to the other pane, or waits there for the next file. */
  split(pane: PaneIndex): void {
    const tab = activeTab(this.panes, pane);
    const other = otherPane(pane);
    if (!tab || this.panes.panes[pane].tabs.length < 2) {
      this.choose({ ...this.panes, focused: other });
      return;
    }
    const moved = { kind: tab.kind, ref: tab.ref };
    this.choose(openTab(closeTab(this.panes, tabId(tab)), moved, other));
  }

  // --- The workbench's own calls, for every part ---

  override get isOpen(): boolean {
    return this.ide && this.narrow ? this.area !== 'panel' : super.isOpen;
  }

  override get shown(): readonly WorkbenchTab[] {
    if (!this.ide) return super.shown;
    return [
      ...(this.sees('editor') ? super.shown.slice(0, this.narrow ? 1 : 2) : []),
      ...shownTools(this.tools, (area) => this.sees(area)),
    ];
  }

  /** The list everyone sees first needs no name, unless it is all that is on screen. */
  override get addressTabs(): readonly WorkbenchTab[] {
    if (!this.ide || this.narrow) return this.shown;
    return this.shown.filter(({ kind }) => kind !== 'files');
  }

  override get addressPosition() {
    return this.ide ? '' : super.addressPosition;
  }

  override has(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): boolean {
    return this.ide && slotTabArea(tab) !== 'editor' ? this.isShown(tab) : super.has(tab);
  }

  override open(tab: WorkbenchTab, other = false): void {
    const area = slotTabArea(tab);
    if (this.ide && area !== 'editor') {
      this.change(toolShown(tab), area);
      return;
    }
    if (this.ide) this.area = area;
    // Beside an empty editor there is nothing to split.
    super.open(tab, other && (!this.ide || this.tabs.length > 0));
  }

  override close(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): void {
    const area = slotTabArea(tab);
    if (this.ide && area !== 'editor') {
      this.change(toolHidden(tab), area === 'panel' ? area : this.home);
      return;
    }
    if (this.ide && typeof HTMLElement !== 'undefined' && this.view instanceof HTMLElement)
      keepEditorFocus(this.view);
    super.close(tab);
    if (this.ide && this.area === 'editor') this.area = this.home;
  }

  /** The key that closes what is on top closes the file, as in an editor. */
  override closeTop(): void {
    if (!this.ide) {
      super.closeTop();
      return;
    }
    const tab = activeTab(this.panes);
    if (tab && this.sees('editor')) this.close(tab);
    else this.change({}, this.area === 'editor' ? 'panel' : this.home);
  }

  // --- Whose it is, and what the address names ---

  protected override named(): NamedWorkbench {
    const named = super.named();
    if (!this.ide) return named;
    return { tabs: named.tabs.filter((tab) => slotTabArea(tab) === 'editor'), position: '' };
  }

  override applyAddress(): void {
    if (!this.ide) {
      super.applyAddress();
      return;
    }
    const { tabs } = super.named();
    const [first] = tabs;
    this.visiting = Object.assign({}, ...[...tabs].reverse().map(toolShown));
    this.area = first ? slotTabArea(first) : 'panel';
    super.applyAddress();
    // It can be in the pane without the focus, which a narrow screen does not show.
    const focused = activeTab(this.panes);
    if (first && super.has(first) && focused && tabId(focused) !== tabId(first))
      this.show(focusTab(this.panes, tabId(first)));
  }

  protected override savedParts(): object {
    if (!this.ide) return {};
    const { panelTool: tool, streams, device } = this.own;
    return { tools: { panel: tool, streams, device } };
  }

  protected override ownerChanged(saved: unknown): void {
    this.opened.clear();
    this.own = this.initialTools();
    if (!isRecord(saved) || !isRecord(saved.tools)) return;
    const { panel, streams, device } = saved.tools;
    this.own.panelTool = panelTool(panel);
    this.own.streams = streams === true;
    this.own.device = typeof device === 'string' ? device : '';
  }
}
