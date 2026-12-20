import {
  RUN_LIST_VIEW_SORTS,
  viewChoiceField,
  viewListField,
  type ViewStateContext,
  viewTextField,
} from '@farmslot/protocol';

import { type GlobalFilters, useFilterStore } from '../store/filters';
import {
  FLOW_FILTERS,
  LANE_FILTERS,
  type RunFilters,
  STATUS_FILTERS,
  useRunFilterStore,
} from '../store/run-filters';

const fields = {
  projects: viewListField('projects', [], 'csv'),
  machines: viewListField('machines', [], 'csv'),
  flow: viewChoiceField<RunFilters['flow']>('flow', '', [...FLOW_FILTERS]),
  lane: viewChoiceField<RunFilters['lane']>('lane', '', [...LANE_FILTERS]),
  sort: viewChoiceField<RunFilters['sort']>('sort', 'newest', [...RUN_LIST_VIEW_SORTS]),
  search: viewTextField('q'),
  tag: viewTextField('tag'),
  status: viewChoiceField<RunFilters['status']>('status', '', [...STATUS_FILTERS]),
  family: viewTextField('family'),
};

export type GlobalFilterSyncMode = 'auto' | 'inbound' | 'focus';

export interface BindViewStateFiltersOptions {
  /**
   * Controls how global `projects`/`machines` filters reconcile when a screen binds:
   * - `'auto'` (default): apply explicit global filters from the view unless they match a stale
   *   snapshot previously persisted to this view; otherwise preserve the active global filter store
   *   and sync it into the view.
   * - `'inbound'`: apply explicit global filter parameters from an inbound route/deep link to the
   *   global store; if the route omits global filter params, preserve the active global store.
   * - `'focus'`: preserve the active global filter store on tab focus and sync it into the view
   *   without clobbering it from a stale per-tab snapshot.
   */
  globalSync?: GlobalFilterSyncMode;
}

let activeStop: (() => void) | undefined;
const persistedGlobalByView = new WeakMap<ViewStateContext, string>();

function serializeGlobalFilters(filters: GlobalFilters): string {
  return `${filters.projects.join(',')}\0${filters.machines.join(',')}`;
}

function hasExplicitGlobalFilters(filters: GlobalFilters): boolean {
  return filters.projects.length > 0 || filters.machines.length > 0;
}

function readGlobalFilters(view: ViewStateContext): GlobalFilters {
  return {
    projects: [...view.get(fields.projects)],
    machines: [...view.get(fields.machines)],
  };
}

function readRunFilters(view: ViewStateContext): RunFilters {
  return {
    flow: view.get(fields.flow),
    lane: view.get(fields.lane),
    sort: view.get(fields.sort),
    search: view.get(fields.search),
    tag: view.get(fields.tag),
    status: view.get(fields.status),
    family: view.get(fields.family),
  };
}

function applyGlobalFiltersToStore(next: GlobalFilters): void {
  const previous = useFilterStore.getState();
  if (!previous.initialized || JSON.stringify(previous.filters) !== JSON.stringify(next)) {
    // URL restoration precedes init and fences any older preference read already in flight.
    useFilterStore.setState({
      filters: next,
      initialized: true,
      initializing: false,
      mutationVersion: previous.mutationVersion + 1,
    });
    useFilterStore.getState().setAvailable(previous.availableSources);
  }
}

function applyRunFiltersToStore(next: RunFilters): void {
  const previousRun = useRunFilterStore.getState();
  if (!previousRun.initialized || JSON.stringify(previousRun.filters) !== JSON.stringify(next)) {
    useRunFilterStore.setState({
      filters: next,
      initialized: true,
      accountEpoch: previousRun.accountEpoch + 1,
    });
  }
}

/** Filter sheets edit their underlying screen. The next focused screen replaces this binding. */
export function bindViewStateFilters(
  view: ViewStateContext,
  options?: BindViewStateFiltersOptions,
): () => void {
  activeStop?.();
  const globalSync: GlobalFilterSyncMode = options?.globalSync ?? 'auto';
  let restoring = false;
  let persisting = false;

  const syncGlobalToView = () => {
    const global = useFilterStore.getState().filters;
    persistedGlobalByView.set(view, serializeGlobalFilters(global));
    persisting = true;
    try {
      view.update((values) => {
        values.set(fields.projects, global.projects);
        values.set(fields.machines, global.machines);
      }, 'replace');
    } finally {
      persisting = false;
    }
  };

  const syncRunToView = () => {
    const run = useRunFilterStore.getState().filters;
    persisting = true;
    try {
      view.update((values) => {
        values.set(fields.flow, run.flow);
        values.set(fields.lane, run.lane);
        values.set(fields.sort, run.sort);
        values.set(fields.search, run.search);
        values.set(fields.tag, run.tag);
        values.set(fields.status, run.status);
        values.set(fields.family, run.family);
      }, 'replace');
    } finally {
      persisting = false;
    }
  };

  const restoreFromLiveView = () => {
    if (persisting) return;
    const global = readGlobalFilters(view);
    const run = readRunFilters(view);
    persistedGlobalByView.set(view, serializeGlobalFilters(global));
    restoring = true;
    try {
      applyGlobalFiltersToStore(global);
      applyRunFiltersToStore(run);
    } finally {
      restoring = false;
    }
  };

  const viewGlobal = readGlobalFilters(view);
  const viewGlobalKey = serializeGlobalFilters(viewGlobal);
  const isStalePersistedSnapshot = persistedGlobalByView.get(view) === viewGlobalKey;
  const shouldApplyGlobalFromView =
    globalSync === 'inbound'
      ? hasExplicitGlobalFilters(viewGlobal)
      : globalSync === 'auto'
        ? hasExplicitGlobalFilters(viewGlobal) && !isStalePersistedSnapshot
        : false;

  restoring = true;
  try {
    if (shouldApplyGlobalFromView) {
      applyGlobalFiltersToStore(viewGlobal);
      persistedGlobalByView.set(view, viewGlobalKey);
    }
    applyRunFiltersToStore(readRunFilters(view));
  } finally {
    restoring = false;
  }

  if (!shouldApplyGlobalFromView && useFilterStore.getState().initialized) {
    syncGlobalToView();
  }

  const stops = [
    view.subscribe(restoreFromLiveView),
    useFilterStore.subscribe((next, previous) => {
      if (!restoring && next.filters !== previous.filters) syncGlobalToView();
    }),
    useRunFilterStore.subscribe((next, previous) => {
      if (!restoring && next.filters !== previous.filters) syncRunToView();
    }),
  ];
  const stop = () => {
    for (const unsubscribe of stops) unsubscribe();
    if (activeStop === stop) activeStop = undefined;
  };
  activeStop = stop;
  return stop;
}
