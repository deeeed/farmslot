import type { WorkbenchTab } from '../workbench/workbench-model.js';

import { slotItem, type SlotTool, slotTool } from './slot-view-tabs.js';

/** The parts of the IDE layout. A narrow screen shows one of them at a time. */
export type IdeArea = 'sidebar' | 'editor' | 'chat' | 'panel' | 'streams';

const SIDEBAR_TOOLS = ['files', 'search', 'changes', 'branch', 'info'] as const;
export type SidebarTool = (typeof SIDEBAR_TOOLS)[number];
/** What the panel shows: one of its tools, or the slot's chat or terminal when that is docked below. */
export type PanelTool = 'session' | Exclude<SlotTool, SidebarTool>;
/** Where the chat sits: in a column of its own on either side, or as a tab of the panel below. */
export const PANEL_DOCKS = ['left', 'right', 'bottom'] as const;
export type PanelDock = (typeof PANEL_DOCKS)[number];

/** Names a dock, and the right one for anything else. */
export function panelDock(name: unknown): PanelDock {
  return PANEL_DOCKS.find((dock) => dock === name) ?? 'right';
}

export interface IdeTools {
  sidebar: boolean;
  activity: SidebarTool;
  /** What holds the chat is open: its own column, or the panel when it is docked below. */
  chat: boolean;
  /** The panel below the editor is open while the chat has its own column. */
  panel: boolean;
  panelTool: PanelTool;
  streams: boolean;
  /** The device whose stream is shown; empty for all of them. */
  device: string;
}

export function isSidebarTool(kind: string): kind is SidebarTool {
  return SIDEBAR_TOOLS.some((tool) => tool === kind);
}

/** Where the IDE layout shows a tab. */
export function slotTabArea({ kind }: Pick<WorkbenchTab, 'kind'>): IdeArea {
  if (isSidebarTool(kind)) return 'sidebar';
  if (kind === 'device') return 'streams';
  return ['file', 'diff', 'external-file', 'drop', 'run-step'].includes(kind) ? 'editor' : 'panel';
}

/** What showing a tab changes. A tab of the editor changes nothing here. */
export function toolShown(
  tab: Pick<WorkbenchTab, 'kind' | 'ref'>,
  dock: PanelDock,
): Partial<IdeTools> {
  const area = slotTabArea(tab);
  if (area === 'streams') return { streams: true, device: tab.ref };
  if (isSidebarTool(tab.kind)) return { sidebar: true, activity: tab.kind };
  return area === 'panel' ? panelShown(panelTool(tab.kind), dock) : {};
}

/** What showing a tool of the panel changes. */
export function panelShown(tool: PanelTool, dock: PanelDock): Partial<IdeTools> {
  return { [dock === 'bottom' ? 'chat' : 'panel']: true, panelTool: tool };
}

/** What closing a tab changes. A tool of the panel makes room for a chat docked with it. */
export function toolHidden(tab: Pick<WorkbenchTab, 'kind'>, dock: PanelDock): Partial<IdeTools> {
  const area = slotTabArea(tab);
  if (area === 'sidebar') return { sidebar: false };
  if (area === 'streams') return { streams: false };
  return { panelTool: 'session', ...(dock === 'bottom' ? {} : { panel: false }) };
}

/** The tabs of the tools on screen. The chat or terminal of the panel is no tab. */
export function shownTools(tools: IdeTools, sees: (area: IdeArea) => boolean): WorkbenchTab[] {
  return [
    ...(sees('streams') ? [slotItem('device', tools.device)] : []),
    ...(sees('panel') && tools.panelTool !== 'session' ? [slotTool(tools.panelTool)] : []),
    ...(sees('sidebar') ? [slotTool(tools.activity)] : []),
  ];
}

const PANEL_TOOLS: Record<PanelTool, true> = {
  session: true,
  'host-terminal': true,
  task: true,
  problems: true,
  comments: true,
  gate: true,
  history: true,
};

/** Names a tool of the panel, and the chat or terminal for anything else. */
export function panelTool(kind: unknown): PanelTool {
  const tools = Object.keys(PANEL_TOOLS) as PanelTool[];
  return tools.find((tool) => tool === kind) ?? 'session';
}

/** Sizes in pixels, and the first editor pane's share of the width in percent. */
export const IDE_SIZES = {
  sidebar: { initial: 280, min: 180, max: 600 },
  left: { initial: 440, min: 300, max: 1000 },
  right: { initial: 440, min: 300, max: 1000 },
  bottom: { initial: 420, min: 120, max: 800 },
  streams: { initial: 360, min: 240, max: 900 },
  split: { initial: 50, min: 20, max: 80 },
} as const;
export type IdeSize = keyof typeof IDE_SIZES;

export function clampIdeSize(name: IdeSize, size: number): number {
  const { initial, min, max } = IDE_SIZES[name];
  return Number.isFinite(size) ? Math.round(Math.min(max, Math.max(min, size))) : initial;
}

/** The size a key pressed on a divider asks for. `grow` is 1 when it follows what it sizes. */
export function ideSizeForKey(
  name: IdeSize,
  size: number,
  key: string,
  grow: 1 | -1,
): number | undefined {
  const step = name === 'split' ? 5 : 20;
  if (key === 'Enter') return IDE_SIZES[name].initial;
  if (key === 'Home') return IDE_SIZES[name].min;
  if (key === 'End') return IDE_SIZES[name].max;
  const [less, more] = name === 'bottom' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  const direction = key === more ? 1 : key === less ? -1 : 0;
  return direction ? clampIdeSize(name, size + direction * grow * step) : undefined;
}
