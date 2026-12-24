import { viewListField } from '@farmslot/protocol';
import {
  ARTIFACT_BROWSER_PARAMS,
  RECIPE_EVIDENCE_PARAMS,
} from '@farmslot/protocol/surfaces/view-links';

import { EVIDENCE_REVIEWER_PARAMS } from './components/shared/evidence-reviewer-url-state.js';
import { isRunInventoryHash, runInventoryHash } from './utils/run-inventory-hash.js';
import { buildHash, navigateHash, parseHashRoute } from './utils/url-state.js';

export interface GlobalFilters {
  projects: string[];
  machines: string[];
}

export interface RunsHashState {
  run?: string;
  tab?: string;
  status?: string;
  flow?: string;
  lane?: string;
  sort?: string;
  q?: string;
  tag?: string;
  family?: string;
}

const RUNS_HASH_KEYS: Exclude<keyof RunsHashState, 'tab'>[] = [
  'run',
  'status',
  'flow',
  'lane',
  'sort',
  'q',
  'tag',
  'family',
];
const RUNS_TAB_PARAM = 'runsTab';
const RUN_DETAIL_PARAMS = [
  'tab',
  'panels',
  'round',
  'workers',
  'subtasks',
  'stepDetails',
  'file',
  'modal',
  'diffArtifact',
  'lightboxIndex',
  'lightboxRecipeRunId',
  'evidencePreview',
  'step',
  'artifactRun',
  'artifact',
  'artifactAc',
  'artifactView',
  'snapshotDecision',
  'snapshotBundle',
  ...ARTIFACT_BROWSER_PARAMS,
  ...RECIPE_EVIDENCE_PARAMS,
  ...EVIDENCE_REVIEWER_PARAMS,
] as const;

const filterFields = {
  projects: viewListField('projects', [], 'csv'),
  machines: viewListField('machines', [], 'csv'),
};

export function parseFiltersFromHash(hash: string = location.hash): GlobalFilters | null {
  const { params } = parseHashRoute(hash);
  const pStr = params.get('projects');
  const mStr = params.get('machines');
  if (pStr === null && mStr === null) return null;
  return {
    projects: [...filterFields.projects.read(params)],
    machines: [...filterFields.machines.read(params)],
  };
}

export function filtersHash(filters: GlobalFilters, hash: string = location.hash): string {
  const { route, params } = parseHashRoute(hash);
  filterFields.projects.write(params, filters.projects);
  filterFields.machines.write(params, filters.machines);
  return buildHash(route, params);
}

export function writeFiltersToHash(filters: GlobalFilters): void {
  if (typeof location === 'undefined') return;
  const next = filtersHash(filters);
  if (location.hash === next) return;
  // replaceState does not fire `hashchange`, so the listener in state.ts cannot
  // re-apply our own write back into state — no suppression flag needed.
  // Global filter writes are authoritative: never re-inherit cleared filters from location.hash.
  navigateHash(next, 'replace', null, { inheritGlobalFilters: false });
}

// Run inventory (`#sessions?kind=run`) filter state. Keys live alongside the global `projects`/
// `machines` query params (and the existing `family`/`compare` keys) on the
// route. Read/write is idempotent: writers no-op when the resulting hash
// matches the current location; readers only return values for keys that are
// actually present, so unknown query params from a future schema are ignored.
export function parseRunsHashState(hash: string = location.hash): RunsHashState {
  if (!isRunInventoryHash(hash)) return {};
  const { params } = parseHashRoute(hash);
  const out: RunsHashState = {};
  const tab = params.get(RUNS_TAB_PARAM);
  if (tab) out.tab = tab;
  for (const key of RUNS_HASH_KEYS) {
    const value = params.get(key);
    if (value !== null && value !== '') out[key] = value;
  }
  return out;
}

export function runsHashWithState(
  next: RunsHashState,
  hash: string = location.hash,
): string | null {
  if (!isRunInventoryHash(hash)) return null;
  const { params } = parseHashRoute(hash);
  if ((next.run ?? '') !== (params.get('run') ?? '')) {
    for (const key of RUN_DETAIL_PARAMS) params.delete(key);
  }
  for (const key of RUNS_HASH_KEYS) {
    const value = next[key];
    if (value && value !== '') params.set(key, value);
    else params.delete(key);
  }
  if (next.tab) params.set(RUNS_TAB_PARAM, next.tab);
  else params.delete(RUNS_TAB_PARAM);
  return runInventoryHash(params);
}

export function writeRunsHashState(
  next: RunsHashState,
  historyMode: 'replace' | 'push' = 'replace',
): void {
  if (typeof location === 'undefined') return;
  const nextHash = runsHashWithState(next);
  if (!nextHash) return;
  if (location.hash === nextHash) return;
  // Filters replace to avoid one history entry per keystroke. Explicit row
  // selection may push so browser Back returns to the inventory.
  navigateHash(nextHash, historyMode);
}
