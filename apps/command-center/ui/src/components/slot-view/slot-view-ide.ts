import type { ReactiveControllerHost } from 'lit';

import { panelStateScope } from '../../utils/panel-state-scope.js';
import type { WorkbenchLayout } from '../../utils/panel-state-storage.js';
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
  panelDock,
  panelShown,
  type PanelTool,
  panelTool,
  shownTools,
  slotTabArea,
  toolHidden,
  toolShown,
} from './slot-view-ide-model.js';

const IDE_ROUTE = 'slot-ide';
/** In a window this wide or less, one part of the layout is shown at a time. */
const NARROW = '(max-width: 1000px)';
/** What every part needs side by side, each at its smallest. */
const LEAST_WIDTH = 740;
/** What the chat needs beside one other part. */
const LEAST_PAIR_WIDTH = 490;
const DESKTOP_WIDTH = 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Where a slot shows its tabs: the lists in the sidebar, files in the editor's two panes, devices
 * beside them, the other tools in a panel below, and the chat in a column of its own on either side
 * or as a tab of that panel.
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
  /** The part shown last: all a narrow screen shows, and what a tight one shows beside the chat. */
  area: IdeArea = 'panel';
  /** What the panel shows without the chat. Every slot has a Task, so the panel starts with it. */
  private lastTool: PanelTool = 'task';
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
      const { narrow, tight } = this;
      this.width = entry?.contentRect.width ?? 0;
      if (narrow !== this.narrow || tight !== this.tight) this.resized();
    });
    this.observer.observe(this.view);
  }

  hostDisconnected(): void {
    if (this.media instanceof EventTarget) this.media.removeEventListener('change', this.resized);
    this.observer?.disconnect();
  }

  private readonly resized = () => this.show(this.panes);

  protected override get layout(): WorkbenchLayout {
    return 'ide';
  }

  protected override get route(): string {
    return IDE_ROUTE;
  }

  protected override get fixedDock(): WorkbenchDock {
    return 'split';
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
    return panelDock(this.choices.dock);
  }

  /** The chat has a column of its own. A narrow screen has it among the tabs of the panel. */
  get detached(): boolean {
    return !this.narrow && this.panelDock !== 'bottom';
  }

  setPanelDock(dock: PanelDock): void {
    const { panelTool: tool } = this.tools;
    // What a link opened is no choice of the operator yet, and the chat now takes its place.
    if (tool !== 'session') this.lastTool = tool;
    const wasBelow = this.panelDock === 'bottom';
    const below = dock === 'bottom';
    this.saveChoices({ dock });
    if (below === wasBelow) this.change({ chat: true });
    else if (below) this.change({ chat: true, panelTool: 'session' });
    // The panel stays where the chat leaves it on one of the other tools.
    else this.change({ chat: true, ...(tool === 'session' ? {} : { panel: true }) });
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
    const tools = { ...this.own, ...this.visiting };
    // The chat is no tab of the panel beside it, which has its last tool instead.
    if (tools.panelTool === 'session' && this.detached) tools.panelTool = this.lastTool;
    return tools;
  }

  get narrow(): boolean {
    return this.media.matches || (this.width > 0 && this.width < LEAST_PAIR_WIDTH);
  }

  /**
   * A wide app sidebar can leave less than every part needs in a row. The chat then stays, and the
   * sidebar, the editor with its panel, and the streams take turns beside it. Above a chat docked
   * below they still have the room.
   */
  get tight(): boolean {
    if (this.narrow || this.width === 0 || this.width >= LEAST_WIDTH) return false;
    return this.tools.chat && this.panelDock !== 'bottom';
  }

  /** What a tight layout shows beside the chat. The panel is part of the editor's turn. */
  private get beside(): IdeArea {
    if (this.area !== 'panel') return this.area;
    const { sidebar, panel } = this.tools;
    return sidebar && !panel && !allTabs(this.panes).length ? 'sidebar' : 'editor';
  }

  /** Whether the editor shows what became of its files. Otherwise the notice goes above every part. */
  get noticeInEditor(): boolean {
    return !this.narrow && this.sees('editor');
  }

  sees(area: IdeArea): boolean {
    const { chat, panel, panelTool: tool } = this.tools;
    if (area === 'chat') return this.detached ? chat : this.sees('panel') && tool === 'session';
    if (this.narrow) return this.area === area;
    if (area === 'panel' && !this.detached) return chat;
    if (this.tight)
      return area === 'panel' ? panel && this.beside !== 'sidebar' : this.beside === area;
    return area === 'editor' || this.tools[area];
  }

  /** The operator changed what is shown: it is their own from here on, with what a link opened. */
  private change(changes: Partial<IdeTools>, area?: IdeArea): void {
    // Not `tools`, whose stand-in for the chat nobody chose.
    const before = { ...this.own, ...this.visiting };
    const { narrow, tight, own: saved } = this;
    this.own = { ...before, ...changes };
    if (narrow || tight) {
      // Showing one part is no choice about the others.
      const { sidebar, streams } = before;
      const { chat, panel } = saved;
      Object.assign(this.own, { sidebar, streams }, narrow && { chat, panel });
    }
    // The panel is no turn of its own in a tight layout: it comes with the editor or the streams.
    if (area && !(tight && area === 'panel')) this.area = area;
    else if (area && this.beside === 'sidebar') this.area = 'editor';
    this.visiting = {};
    const { sidebar, activity, chat, panel, panelTool: tool } = this.own;
    if (tool !== 'session') this.lastTool = tool;
    this.saveChoices({
      activity,
      ...(sidebar === before.sidebar ? {} : { sidebar: sidebar ? 'open' : 'closed' }),
      // Saved as `panel` since the chat was always in one.
      ...(chat === saved.chat ? {} : { panel: chat ? 'open' : 'closed' }),
      ...(panel === saved.panel ? {} : { tools: panel ? 'open' : 'closed' }),
    });
    // What a link opened in the editor becomes the operator's own together with the tools.
    this.choose(this.panes);
  }

  private get home(): IdeArea {
    return allTabs(this.panes).length || this.tight ? 'editor' : 'panel';
  }

  /** The files shortcut: closes the sidebar, or opens it with the list it had. */
  toggleFiles(): void {
    if (this.sees('sidebar')) this.change({ sidebar: false }, this.home);
    else this.change({ sidebar: true }, 'sidebar');
  }

  /** Shows or hides what holds the chat: its column, or the panel it is docked in. */
  toggleChat(): void {
    if (this.detached) this.change({ chat: !this.tools.chat });
    else this.change({ chat: !this.sees('panel') }, 'panel');
  }

  /** Shows or hides the panel below the editor, beside a chat in its own column. */
  togglePanel(): void {
    if (this.sees('panel')) this.change({ panel: false, panelTool: 'session' });
    else this.change({ panel: true }, 'panel');
  }

  toggleStreams(): void {
    const shown = this.sees('streams');
    this.change({ streams: !shown }, shown ? this.home : 'streams');
  }

  showEditor(): void {
    this.change({}, 'editor');
  }

  choosePanelTool(tool: PanelTool): void {
    this.change(panelShown(tool, this.panelDock), 'panel');
  }

  private initialTools(): IdeTools {
    const { activity = '', sidebar, panel, tools } = this.choices;
    const desktop = typeof window === 'undefined' || window.innerWidth >= DESKTOP_WIDTH;
    return {
      activity: isSidebarTool(activity) ? activity : 'files',
      sidebar: sidebar ? sidebar === 'open' : desktop,
      chat: panel !== 'closed',
      panel: tools === 'open',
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
    return this.narrow ? this.area !== 'panel' : super.isOpen;
  }

  override get shown(): readonly WorkbenchTab[] {
    return [
      ...(this.sees('editor') ? super.shown.slice(0, this.narrow ? 1 : 2) : []),
      ...shownTools(this.tools, (area) => this.sees(area)),
    ];
  }

  /** The list everyone sees first needs no name, unless it is all that is on screen. */
  override get addressTabs(): readonly WorkbenchTab[] {
    const inPlaceOfFiles = this.tight && this.tabs.length > 0;
    if (this.narrow || inPlaceOfFiles) return this.shown;
    return this.shown.filter(({ kind }) => kind !== 'files');
  }

  override has(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): boolean {
    return slotTabArea(tab) !== 'editor' ? this.isShown(tab) : super.has(tab);
  }

  override open(tab: WorkbenchTab, other = false): void {
    const area = slotTabArea(tab);
    if (area !== 'editor') {
      this.change(toolShown(tab, this.panelDock), area);
      return;
    }
    this.area = area;
    // Beside an empty editor there is nothing to split.
    super.open(tab, other && this.tabs.length > 0);
  }

  override close(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): void {
    const area = slotTabArea(tab);
    if (area !== 'editor') {
      this.change(toolHidden(tab, this.panelDock), area === 'panel' ? area : this.home);
      return;
    }
    if (typeof HTMLElement !== 'undefined' && this.view instanceof HTMLElement)
      keepEditorFocus(this.view);
    super.close(tab);
    if (this.area === 'editor') this.area = this.home;
  }

  /** The key that closes what is on top closes the file, as in an editor. */
  override closeTop(): void {
    const tab = activeTab(this.panes);
    if (tab && this.sees('editor')) this.close(tab);
    else this.change({}, this.area === 'editor' ? 'panel' : this.home);
  }

  // --- Whose it is, and what the address names ---

  protected override named(): NamedWorkbench {
    const { tabs } = super.named();
    return { tabs: tabs.filter((tab) => slotTabArea(tab) === 'editor'), position: '' };
  }

  override applyAddress(): void {
    const { tabs } = super.named();
    const [first] = tabs;
    this.visiting = Object.assign(
      {},
      ...[...tabs].reverse().map((tab) => toolShown(tab, this.panelDock)),
    );
    this.area = first ? slotTabArea(first) : 'panel';
    super.applyAddress();
    // It can be in the pane without the focus, which a narrow screen does not show.
    const focused = activeTab(this.panes);
    if (first && super.has(first) && focused && tabId(focused) !== tabId(first))
      this.show(focusTab(this.panes, tabId(first)));
  }

  protected override savedParts(): object {
    const { panelTool: tool, streams, device } = this.own;
    return { tools: { panel: tool, last: this.lastTool, streams, device } };
  }

  protected override ownerChanged(saved: unknown): void {
    this.opened.clear();
    this.lastTool = 'task';
    this.own = this.initialTools();
    if (!isRecord(saved) || !isRecord(saved.tools)) return;
    const { panel, last, streams, device } = saved.tools;
    this.own.panelTool = panelTool(panel);
    const tool = [panelTool(panel), panelTool(last)].find((name) => name !== 'session');
    if (tool) this.lastTool = tool;
    this.own.streams = streams === true;
    this.own.device = typeof device === 'string' ? device : '';
  }
}
