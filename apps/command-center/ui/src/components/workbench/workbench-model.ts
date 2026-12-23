/** One thing the workbench shows: its kind and what of that kind, such as a path or a run step. */
export interface WorkbenchTab {
  kind: string;
  ref: string;
  /** The next preview opened in the same pane replaces this tab. */
  preview?: boolean;
}

export type PaneIndex = 0 | 1;

export interface WorkbenchPane {
  readonly tabs: readonly WorkbenchTab[];
  /** The id of the tab shown, or '' in an empty pane. */
  readonly active: string;
}

export interface WorkbenchState {
  readonly open: boolean;
  /** The second pane holds tabs only while the workbench is split. */
  readonly panes: readonly [WorkbenchPane, WorkbenchPane];
  readonly focused: PaneIndex;
}

const EMPTY_PANE: WorkbenchPane = { tabs: [], active: '' };
export const EMPTY_WORKBENCH: WorkbenchState = {
  open: false,
  panes: [EMPTY_PANE, EMPTY_PANE],
  focused: 0,
};

/** A file and its diff are one item, so asking for the other one switches the tab. */
export function tabId(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): string {
  return `${tab.kind === 'diff' ? 'file' : tab.kind}:${tab.ref}`;
}

export const otherPane = (pane: PaneIndex): PaneIndex => (pane === 0 ? 1 : 0);

export function allTabs(state: WorkbenchState): WorkbenchTab[] {
  return [...state.panes[0].tabs, ...state.panes[1].tabs];
}

export function paneOf(state: WorkbenchState, id: string): PaneIndex | undefined {
  if (state.panes[0].tabs.some((tab) => tabId(tab) === id)) return 0;
  return state.panes[1].tabs.some((tab) => tabId(tab) === id) ? 1 : undefined;
}

export function activeTab(
  state: WorkbenchState,
  pane: PaneIndex = state.focused,
): WorkbenchTab | undefined {
  const { tabs, active } = state.panes[pane];
  return tabs.find((tab) => tabId(tab) === active);
}

function withPane(state: WorkbenchState, pane: PaneIndex, next: WorkbenchPane): WorkbenchState {
  return { ...state, panes: pane === 0 ? [next, state.panes[1]] : [state.panes[0], next] };
}

/**
 * Shows a tab. One already open is shown where it is; a new one goes into `pane`, in place of that
 * pane's preview when it is a preview itself.
 */
export function openTab(
  state: WorkbenchState,
  tab: WorkbenchTab,
  pane: PaneIndex = state.focused,
): WorkbenchState {
  const id = tabId(tab);
  const held = paneOf(state, id);
  if (held !== undefined) {
    const shown = state.panes[held];
    const tabs = shown.tabs.map((open) => (tabId(open) === id ? merged(open, tab) : open));
    return { ...withPane(state, held, { tabs, active: id }), open: true, focused: held };
  }
  const { tabs } = state.panes[pane];
  const preview = tab.preview ? tabs.findIndex((open) => open.preview) : -1;
  const next =
    preview < 0 ? [...tabs, tab] : tabs.map((open, index) => (index === preview ? tab : open));
  return { ...withPane(state, pane, { tabs: next, active: id }), open: true, focused: pane };
}

/** Shows a tab that is open already, as it is. */
export function focusTab(state: WorkbenchState, id: string): WorkbenchState {
  const pane = paneOf(state, id);
  if (pane === undefined) return state;
  const { tabs } = state.panes[pane];
  return { ...withPane(state, pane, { tabs, active: id }), open: true, focused: pane };
}

/**
 * Shows what an address names. The first item takes the focused pane, or the one it is open in, and
 * while split a second one is shown in the other pane. Items on screen already leave the state alone.
 */
export function showNamedTabs(
  state: WorkbenchState,
  tabs: readonly WorkbenchTab[],
  split: boolean,
): WorkbenchState {
  const shown = (tab: WorkbenchTab) => state.panes.some((pane) => pane.active === tabId(tab));
  if (tabs.every(shown)) return tabs.length && !state.open ? { ...state, open: true } : state;
  const main = (tabs[0] && paneOf(state, tabId(tabs[0]))) ?? state.focused;
  return tabs.reduceRight<WorkbenchState>((next, tab, index) => {
    const pane = split && index > 0 ? otherPane(main) : main;
    const id = tabId(tab);
    const held = paneOf(next, id);
    if (held === undefined) return openTab(next, tab, pane);
    if (held === pane || !split) return focusTab(next, id);
    // Both items were in one pane, which shows only one of them.
    const open = next.panes[held].tabs.find((each) => tabId(each) === id) ?? tab;
    return openTab(closeTab(next, id), withoutPreview(open), pane);
  }, state);
}

/** Asking again for an open tab can keep it for good, never make it a preview again. */
function merged(open: WorkbenchTab, asked: WorkbenchTab): WorkbenchTab {
  return open.preview && asked.preview ? { ...asked, preview: true } : withoutPreview(asked);
}

function withoutPreview(tab: WorkbenchTab): WorkbenchTab {
  return { kind: tab.kind, ref: tab.ref };
}

/** Changes a tab in place. The tab may take another identity, and stays the active one. */
export function replaceTab(state: WorkbenchState, id: string, tab: WorkbenchTab): WorkbenchState {
  const pane = paneOf(state, id);
  if (pane === undefined) return state;
  const next = tabId(tab);
  const base = next !== id && paneOf(state, next) !== undefined ? closeTab(state, next) : state;
  const { tabs, active } = base.panes[pane];
  return withPane(base, pane, {
    tabs: tabs.map((open) => (tabId(open) === id ? tab : open)),
    active: active === id || active === next || !active ? next : active,
  });
}

/** Closes a tab and shows its neighbour. The workbench closes with its last tab. */
export function closeTab(state: WorkbenchState, id: string): WorkbenchState {
  const pane = paneOf(state, id);
  if (pane === undefined) return state;
  const { tabs, active } = state.panes[pane];
  const index = tabs.findIndex((tab) => tabId(tab) === id);
  const rest = tabs.filter((_, at) => at !== index);
  const neighbour = rest[index] ?? rest[index - 1];
  const next = withPane(state, pane, {
    tabs: rest,
    active: active === id ? (neighbour ? tabId(neighbour) : '') : active,
  });
  if (allTabs(next).length === 0) return { ...next, open: false, focused: 0 };
  return rest.length === 0 && state.focused === pane ? { ...next, focused: otherPane(pane) } : next;
}

/**
 * One pane with every tab of both, showing what the focused pane showed. Only that one can still be
 * a preview: a pane has one, and the next preview would replace the other.
 */
export function mergePanes(state: WorkbenchState): WorkbenchState {
  const [first, second] = state.panes;
  if (second.tabs.length === 0) return state.focused === 0 ? state : { ...state, focused: 0 };
  const active = state.panes[state.focused].active || first.active || second.active;
  const tabs = [...first.tabs, ...second.tabs].map((tab) =>
    tab.preview && tabId(tab) !== active ? withoutPreview(tab) : tab,
  );
  return {
    ...state,
    panes: [{ tabs, active }, EMPTY_PANE],
    focused: 0,
  };
}

/** What is stored: references only, never what a tab shows. */
export function savedWorkbench(state: WorkbenchState): object {
  return {
    open: state.open,
    focused: state.focused,
    panes: state.panes.map((pane) => ({
      active: pane.active,
      tabs: pane.tabs.map((tab) => ({
        ...withoutPreview(tab),
        ...(tab.preview && { preview: true }),
      })),
    })),
  };
}

/** Reads a stored workbench. Anything unreadable is left out. */
export function readWorkbench(
  value: unknown,
  known: (tab: WorkbenchTab) => boolean = () => true,
): WorkbenchState | undefined {
  if (!isRecord(value) || !Array.isArray(value.panes)) return undefined;
  const seen = new Set<string>();
  const pane = (raw: unknown): WorkbenchPane => {
    if (!isRecord(raw) || !Array.isArray(raw.tabs)) return EMPTY_PANE;
    const tabs = raw.tabs.flatMap((tab: unknown) => {
      if (!isRecord(tab) || typeof tab.kind !== 'string' || typeof tab.ref !== 'string') return [];
      const read: WorkbenchTab = {
        kind: tab.kind,
        ref: tab.ref,
        ...(tab.preview === true ? { preview: true } : {}),
      };
      const id = tabId(read);
      if (seen.has(id) || !known(read)) return [];
      seen.add(id);
      return [read];
    });
    const active = tabs.some((tab) => tabId(tab) === raw.active) ? String(raw.active) : '';
    return { tabs, active: active || (tabs[0] ? tabId(tabs[0]) : '') };
  };
  const panes: [WorkbenchPane, WorkbenchPane] = [pane(value.panes[0]), pane(value.panes[1])];
  const tabs = panes[0].tabs.length + panes[1].tabs.length;
  return {
    open: value.open === true && tabs > 0,
    panes,
    focused: value.focused === 1 && panes[1].tabs.length > 0 ? 1 : 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
