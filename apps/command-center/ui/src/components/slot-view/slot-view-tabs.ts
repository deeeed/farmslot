import { viewChoiceField } from '@farmslot/protocol';

import { tabId, type WorkbenchTab } from '../workbench/workbench-model.js';
import type { WorkbenchPanes } from '../workbench/workbench-panes.js';

import { type OpenFile, parseBranchDiffKey } from './slot-view-model.js';

const slotSessionField = viewChoiceField<'worker' | 'host'>('session', 'worker', [
  'worker',
  'host',
]);

/** The slot's own lists and tools: one tab each. */
export const SLOT_TOOLS = {
  files: 'Files',
  search: 'Search',
  changes: 'Changes',
  branch: 'Branch',
  info: 'Info',
  task: 'Task',
  history: 'History',
  problems: 'Problems',
  comments: 'Comments',
  gate: 'Gate',
  'host-terminal': 'Terminal',
} as const;
export type SlotTool = keyof typeof SLOT_TOOLS;

/** Kinds that name one item each, by the address parameter that names it. */
const ITEM_PARAMS = {
  file: 'file',
  device: 'resource',
  drop: 'drop',
  'run-step': 'step',
} as const;
type SlotItem = keyof typeof ITEM_PARAMS | 'diff' | 'external-file';

export const slotTool = (kind: SlotTool): WorkbenchTab => ({ kind, ref: '' });
export const slotItem = (kind: SlotItem, ref: string, preview = false): WorkbenchTab => ({
  kind,
  ref,
  ...(preview ? { preview } : {}),
});

export function isSlotTool(kind: string): kind is SlotTool {
  return kind in SLOT_TOOLS;
}

/** The tab a file path or a frozen branch-diff key opens before its content is read. */
export function slotFileTab(path: string): WorkbenchTab {
  return slotItem(parseBranchDiffKey(path) ? 'diff' : 'file', path);
}

export function isFileTab(tab: WorkbenchTab): boolean {
  return tab.kind === 'file' || tab.kind === 'diff';
}

/**
 * Tools an address names with `tab=`. The others keep the parameter they had before, so an address
 * can name two: the IDE layout shows Info and a gate side by side.
 */
function toolsFromParams(params: URLSearchParams): SlotTool[] {
  const tab = params.get('tab') ?? '';
  const activity = params.get('activity');
  const tools = new Set<SlotTool>();
  if (tab === 'diff' || activity === 'changes') tools.add('branch');
  if (activity === 'info') tools.add('info');
  if (isSlotTool(tab)) tools.add(tab);
  // Links from when the recipe drawer held the gates.
  if (!tools.size && params.get('reviewDrawer') === 'primary') tools.add('gate');
  return [...tools];
}

/** The tabs a slot address names, the one to look at first. */
export function slotTabsFromParams(params: URLSearchParams): WorkbenchTab[] {
  const file = params.get('file');
  const item = (kind: 'device' | 'drop' | 'run-step') => {
    const ref = params.get(ITEM_PARAMS[kind]);
    return ref ? [slotItem(kind, ref)] : [];
  };
  return [
    ...(file ? [slotFileTab(file)] : []),
    ...item('drop'),
    ...item('run-step'),
    ...item('device'),
    ...toolsFromParams(params).map(slotTool),
    ...(slotSessionField.read(params) === 'host' ? [slotTool('host-terminal')] : []),
  ];
}

/** Writes the tabs on screen into a slot address. The first of two that share a name wins. */
export function writeSlotTabParams(params: URLSearchParams, tabs: readonly WorkbenchTab[]): void {
  const set = (name: string, value: string) => {
    if (value && !params.has(name)) params.set(name, value);
  };
  for (const { kind, ref } of tabs) {
    if (kind === 'file' || kind === 'diff') set('file', ref);
    else if (kind === 'device' || kind === 'drop' || kind === 'run-step')
      set(ITEM_PARAMS[kind], ref);
    // Only the chat that linked it can read it, so no address names it.
    else if (kind === 'external-file') continue;
    else if (kind === 'host-terminal') slotSessionField.write(params, 'host');
    else if (kind === 'info') set('activity', 'info');
    // A tool of the IDE's panel has taken `tab`.
    else if (kind === 'branch' && params.has('tab')) set('activity', 'changes');
    else set('tab', kind === 'branch' ? 'diff' : kind);
  }
}

/** Whether a slot can show the tab. */
export function knownSlotTab({ kind }: WorkbenchTab): boolean {
  return kind === 'diff' || kind === 'external-file' || kind in ITEM_PARAMS || isSlotTool(kind);
}

type TabbedView = { _workbench: Pick<WorkbenchPanes, 'tabs' | 'shown'> };

/** The file and diff tabs, as the editor's own code names them. */
export function slotViewOpenFiles(view: TabbedView): OpenFile[] {
  return view._workbench.tabs.filter(isFileTab).map((tab) => ({
    path: tab.ref,
    type: tab.kind === 'diff' ? 'diff' : 'file',
    pinned: !tab.preview,
  }));
}

/** The file on screen, in the focused pane when both show one. */
export function slotViewActiveFile(view: TabbedView): string {
  return view._workbench.shown.find(isFileTab)?.ref ?? '';
}

/** Whether the operator can see the file now. */
export function isSlotViewFileShown(view: TabbedView, path: string): boolean {
  return view._workbench.shown.some((tab) => tabId(tab) === tabId(slotItem('file', path)));
}
