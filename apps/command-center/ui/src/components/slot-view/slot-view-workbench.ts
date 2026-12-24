import type { PanelOwner } from '../../utils/panel-state-storage.js';
import { hashParams } from '../../utils/url-state.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';
import type { NamedWorkbench } from '../workbench/workbench-options.js';
import { namedWorkbenchPosition } from '../workbench/workbench-panes.js';

import type { SlotView } from './slot-view.js';
import { SlotLayout } from './slot-view-ide.js';
import { basename, realPath } from './slot-view-model.js';
import {
  isFileTab,
  isSlotTool,
  knownSlotTab,
  SLOT_TOOLS,
  slotItem,
  slotTabsFromParams,
  slotTool,
} from './slot-view-tabs.js';
import { renderSlotViewTab } from './slot-view-workbench-renderers.js';

export function slotTabLabel(view: SlotView, tab: WorkbenchTab): string {
  if (isFileTab(tab)) {
    const name = basename(realPath(tab.ref));
    const twin = view._openFiles.some(
      (file) => file.path !== tab.ref && basename(realPath(file.path)) === name,
    );
    return twin ? realPath(tab.ref).split('/').slice(-2).join('/') : name;
  }
  if (tab.kind === 'device')
    return view._resources.find(({ id }) => id === tab.ref)?.definition.label ?? 'Device';
  if (tab.kind === 'gate') return slotViewGate(view)?.label ?? SLOT_TOOLS.gate;
  if (tab.kind === 'drop') return `Drop ${tab.ref}`;
  if (tab.kind === 'run-step') return tab.ref;
  return isSlotTool(tab.kind) ? SLOT_TOOLS[tab.kind] : tab.kind;
}

/** The gate waiting for the operator, if any. */
export function slotViewGate(view: SlotView) {
  const ready = view._readyGateDecision();
  if (ready && !ready.resolvedAt) return { kind: 'ready' as const, label: 'Ready gate' };
  return view._reviewGateDecision() && { kind: 'review' as const, label: 'Review gate' };
}

/** What a tab would lose if it were taken off the page while another one is shown. */
const KEPT: ReadonlySet<string> = new Set([
  'files',
  'search',
  'changes',
  'branch',
  'comments',
  'gate',
  'host-terminal',
]);

export const isKeptSlotTab = ({ kind }: Pick<WorkbenchTab, 'kind'>) => KEPT.has(kind);

/** Panels saved before the workbench held them, as the tabs they became. */
function tabsFromPanels(open: Record<string, boolean>): WorkbenchTab[] {
  return [
    ...(open.resource ? [slotItem('device', '')] : []),
    ...(open.task ? [slotTool('task')] : []),
  ];
}

/**
 * Whose tabs a slot shows: the slot's, or those of the run an address pins while the slot works on
 * another one.
 */
function slotWorkbenchOwner(view: SlotView): PanelOwner | undefined {
  if (!view.slotId || !view._isLive) return undefined;
  const runId = view._workbenchRunId;
  return runId ? { kind: 'run', runId } : { kind: 'slot', slotId: view.slotId };
}

export function createSlotViewWorkbench(view: SlotView): SlotLayout {
  return new SlotLayout(view, {
    route: 'slot',
    owner: () => slotWorkbenchOwner(view),
    named(): NamedWorkbench {
      const params = hashParams();
      return { tabs: slotTabsFromParams(params), position: namedWorkbenchPosition(params) };
    },
    nameable: (tab) => tab.ref !== '' || isSlotTool(tab.kind),
    known: knownSlotTab,
    label: (tab) => slotTabLabel(view, tab),
    title: (tab) => (isFileTab(tab) ? realPath(tab.ref) : slotTabLabel(view, tab)),
    render: (tab) => renderSlotViewTab(view, tab),
    keep: isKeptSlotTab,
    home: () => slotTool('files'),
    seed: (open) => (view._workbench.ide ? [] : tabsFromPanels(open)),
    changed: () => view.requestUpdate('_workbench'),
  });
}
