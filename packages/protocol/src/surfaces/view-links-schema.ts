import {
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
  EVAL_BENCH_FILTERS,
  EVAL_BENCH_GROUP_BY,
  EVAL_BENCH_TAB,
  EVAL_BENCH_VIEW,
  EVAL_COMPARE_DIFF_STYLE,
  EVAL_COMPARE_PICKS,
  EVAL_DATASET_VIEW,
  EVAL_FILTER_VIEW,
  EVAL_LAUNCH_VIEW,
  EVAL_LIVE_VIEW,
  EVAL_PACKAGE_GROUP,
  EVAL_PACKAGE_HARNESS,
  EVAL_SCORECARD_VIEW,
  EVAL_SORT,
} from './eval-view-state.js';
import {
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  RUN_VIEW_FIELDS,
  runDetailPanelField,
} from './run-view-state.js';
import { SUBSCRIPTIONS_VIEW } from './subscriptions-view-state.js';
import { VIEW_STATE_PARAMETERS } from './view-state.js';
import { WORKBENCH_POSITION_VIEW } from './workbench-view-state.js';

// Full-view links preserve navigation state without exposing the app's private
// loopback origin or accepting connection credentials from an external link.
export const CANONICAL_VIEW_ROUTES: ReadonlySet<string> = new Set([
  'home',
  'fleet',
  'native',
  'copilot',
  'terminal',
  'devices',
  'dispatch',
  'plan',
  'prs',
  'decisions',
  'runs/compare',
  'drops',
  'evals',
  'finetune',
  'intelligence',
  'analytics',
  'config',
  'doctor',
  'import',
]);

export type PlanViewTab = 'graph' | 'queue' | 'ideas';

export const DEFAULT_EXECUTION_PLAN_TAB: PlanViewTab = 'graph';

export const PLAN_ALIAS_ROUTE_TABS: Readonly<Record<string, PlanViewTab>> = {
  roadmap: 'ideas',
  backlog: 'queue',
  'work-graphs': 'graph',
};

/** The query parameter an alias path carries once it lands on its canonical route. */
export function viewAliasParam(path: string): readonly [key: string, value: string] | undefined {
  const tab = PLAN_ALIAS_ROUTE_TABS[path];
  if (tab) return ['tab', tab];
  return path === 'runs' ? ['kind', 'run'] : undefined;
}

/**
 * Whether a Sessions query opens the run inventory (`#sessions?kind=run`). Any parameter only the
 * workbench has keeps `kind=run` as a filter inside it.
 */
export function isRunInventoryView(params: URLSearchParams): boolean {
  return (
    params.get('kind') === 'run' &&
    !['facet', 'sel', 'pane', 'sessionQuery', 'sessionGroup'].some((key) => params.get(key))
  );
}

/**
 * A view only the workbench has, with its facet named: the facet is what marks an address as a
 * workbench view, so clearing the other filters does not turn it into another screen's address.
 */
export function nameWorkbenchFacet(params: URLSearchParams): URLSearchParams {
  if (
    params.get('facet') ||
    isRunInventoryView(params) ||
    !['kind', 'sel', 'pane'].some((key) => params.get(key))
  )
    return params;
  const named = new URLSearchParams(params);
  named.set('facet', params.get('kind') === 'run' ? 'runs' : 'all');
  return named;
}

const LEGACY_PLAN_BACKLOG_KEYS = [
  'backlogProject',
  'backlogStatus',
  'create',
  'mode',
  'slotSelector',
  'dispatchConfig',
  'spec',
  'runnerPicker',
  'sort',
  'direction',
] as const;

/** Whether a tabless `#plan?...` query carries legacy backlog selectors that belong on `tab=queue`. */
export function hasLegacyPlanBacklogParams(params: URLSearchParams): boolean {
  if (params.has('graph') || params.has('node') || params.has('workGraphProject')) return false;
  for (const key of LEGACY_PLAN_BACKLOG_KEYS) {
    if (params.get(key)) return true;
  }
  const item = params.get('item')?.trim() ?? '';
  return Boolean(item) && !/^(?:ri|rm)[_-]/i.test(item);
}

/** Resolve the effective `#plan` tab from query parameters, honoring legacy tabless backlog bookmarks. */
export function resolvePlanTabFromParams(
  params: URLSearchParams,
  fallback: PlanViewTab = 'graph',
): PlanViewTab {
  const requested = params.get('tab');
  if (requested === 'graph' || requested === 'queue' || requested === 'ideas') return requested;
  if (hasLegacyPlanBacklogParams(params)) return 'queue';
  return fallback;
}

/** What a link opens in a run's recipe evidence: the attempt, and the step or file within it. */
export const RECIPE_EVIDENCE_PARAMS = [
  'recipeRun',
  'recipeDependency',
  'recipeNode',
  'recipeEvidenceMode',
  'recipeArtifact',
  'recipeViewer',
  'recipeViewerMode',
  'recipeViewerPair',
] as const;

/** Whether an address points at something in a run's recipe evidence. */
export function namesRecipeEvidence(params: URLSearchParams): boolean {
  const attempt = params.get('recipeRun');
  return (
    params.get('recipeViewer') === '1' ||
    Boolean(attempt && attempt !== DECISION_EVIDENCE_RECIPE_RUN_PARAM) ||
    ['recipeDependency', 'recipeNode', 'recipeArtifact'].some((key) => params.get(key))
  );
}

/** Whether a slot address asks for the recipe evidence its drawer showed. */
export function opensSlotRecipe(params: URLSearchParams): boolean {
  return namesRecipeEvidence(params) || params.get('reviewDrawer') === 'recipe';
}

/** Slot View showed recipe evidence in a drawer. Its addresses open the same evidence in the run. */
function retiredRecipeDrawerRoute(path: string, params: URLSearchParams): string | undefined {
  const runId = params.get('runId');
  if (!path.startsWith('slot/') || !runId || !ENTITY_ROUTE_RE.test(`run/${runId}`)) return;
  if (!opensSlotRecipe(params)) return;
  const next = new URLSearchParams({ panel: 'evidence', tab: 'evidence' });
  for (const key of [
    'projects',
    'machines',
    'sharedView',
    'snapshotDecision',
    'snapshotBundle',
    ...RECIPE_EVIDENCE_PARAMS,
  ]) {
    const value = params.get(key);
    if (value) next.set(key, value);
  }
  if (!namesRecipeEvidence(params)) runDetailPanelField('run-recipe').write(next, true);
  return `#run/${runId}?${next}`;
}

const ENTITY_ROUTE_RE =
  /^(run|family|slot|terminal|config)\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?:\/workspace)?$/;
// Config uses nested paths such as config/pool/macwork and
// config/flows/fix-bug/interactive/phase/example-farm. Keep every segment
// constrained to the same identifier grammar used by entity routes.
const CONFIG_ROUTE_RE =
  /^config\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}){0,4}$/;
const OTA_ROUTE_PATH_RE = /^[a-z0-9][a-z0-9_-]{0,63}(?:\/[a-z0-9][a-z0-9_-]{0,63}){0,5}$/;
const SAFE_VIEW_PARAM_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const NON_SHAREABLE_ROUTES = new Set(['onboarding', 'dev']);

/** Normalize legacy/alias hash route paths onto their canonical Command Center route. */
export function normalizeViewRoutePath(path: string): string {
  if (path === 'sessions' || path === 'runs') return 'terminal';
  if (path.startsWith('sessions/')) return `terminal/${path.slice('sessions/'.length)}`;
  if (path === 'chat') return 'native';
  if (path.startsWith('chat/')) return `native/${path.slice('chat/'.length)}`;
  if (path === 'clipboard') return 'drops';
  if (path === 'violations') return 'intelligence';
  if (PLAN_ALIAS_ROUTE_TABS[path]) return 'plan';
  return path;
}

/**
 * Normalize aliases that imply a parameter (`#roadmap`, `#backlog`, `#work-graphs`, `#runs`) and
 * tabless legacy backlog bookmarks onto their canonical route while retaining all query parameters.
 * Addresses of the former Slot View recipe drawer become the run's recipe evidence.
 */
export function normalizeViewAliasRoute(route: string): string {
  const parsed = parseRawViewRoute(route);
  if (!parsed) return route;
  const incoming = new URLSearchParams(parsed.query);
  const recipeRoute = retiredRecipeDrawerRoute(parsed.path, incoming);
  if (recipeRoute) return recipeRoute;
  const alias =
    viewAliasParam(parsed.path) ??
    (parsed.path === 'plan' && !incoming.get('tab') && hasLegacyPlanBacklogParams(incoming)
      ? (['tab', 'queue'] as const)
      : undefined);
  if (!alias) return route;
  const [aliasKey, aliasValue] = alias;
  const next = new URLSearchParams();
  next.set(aliasKey, aliasValue);
  for (const [key, value] of incoming) {
    if (key !== aliasKey) next.append(key, value);
  }
  return `#${normalizeViewRoutePath(parsed.path)}?${next.toString()}`;
}

function isKnownViewRoutePath(normalizedPath: string): boolean {
  return (
    CANONICAL_VIEW_ROUTES.has(normalizedPath) ||
    ENTITY_ROUTE_RE.test(normalizedPath) ||
    CONFIG_ROUTE_RE.test(normalizedPath)
  );
}

function isOtaSafeViewRoutePath(normalizedPath: string): boolean {
  if (NON_SHAREABLE_ROUTES.has(normalizedPath) || normalizedPath.startsWith('dev/')) return false;
  return OTA_ROUTE_PATH_RE.test(normalizedPath);
}

// These parameters select views or prefill forms. No link submits a form.
export const ARTIFACT_BROWSER_PARAMS = [
  'artifactQuery',
  'artifactTypes',
  'artifactFile',
  'artifactPreview',
  'artifactSearch',
  'artifactContent',
  'artifactLine',
  'artifactBundle',
  'artifactContentSha',
] as const;

/** Private, credential-bearing, dev-only, or transient markers that must never be copied/shared. */
export const PRIVATE_VIEW_QUERY_PARAMETERS: ReadonlySet<string> = new Set([
  'connect',
  'token',
  'password',
  'code',
  'draft',
  'draftMode',
  'replay',
  'sharedView',
]);

export const VIEW_QUERY_PARAMETERS: ReadonlySet<string> = new Set([
  ...(
    'cwd custom effort approvalMode a b activity artifact artifactAc artifactRun artifactTrace artifactPhase artifactView assessment backlogProject backlogStatus capture create demo dispatchConfig draft draftMode drop file item resource runId contextId history historyRun host ' +
    'review reviewAt reviewCheck reviewDecision reviewDrawer reviewFile reviewRecipe reviewRecording reviewRevision reviewSequence reviewSequenceContext reviewTimeline comment commentFile commentLine commentHead ' +
    'cmpSort cmpTab diffArtifact diffRun direction evidence evidencePreview family familyId flow flowType focus gate graph guide intent lane ' +
    'layout lightboxIndex lightboxRecipeRunId machines modal mode model monitorId node panel parentRunId pr prDraft prEditor prHistory prHost project projects ' +
    'prPane prScope prSection prSort prTab prTarget publicationReviews q refresh qaInputs qaProfileId repo reviewMachine ' +
    'reviewValidationDepth round run runner runsTab slot slowest sort snapshotBundle snapshotDecision start_ref startRef state status step suggestion tab tag ticket tokens trajectory transport ' +
    'validationDepth variant view window range metric from to worker group promote runnerPicker slotSelector spec workGraphProject wgSort wgDirection sharedView setting sessionId executionNodeId sessionGroup sessionQuery livePlan workPanel outline outlineKinds outlineTerm kind facet sel pane pack ref operation'
  ).split(' '),
  ...ARTIFACT_BROWSER_PARAMS,
  ...RECIPE_EVIDENCE_PARAMS,
  EVAL_BENCH_VIEW.key,
  ...Object.values(EVAL_DATASET_VIEW).map((field) => field.key),
  ...Object.values(EVAL_FILTER_VIEW).map((field) => field.key),
  ...Object.values(EVAL_LAUNCH_VIEW).map((field) => field.key),
  EVAL_BENCH_GROUP_BY.key,
  EVAL_PACKAGE_HARNESS.key,
  EVAL_PACKAGE_GROUP.key,
  EVAL_BENCH_COMPARE.key,
  EVAL_BENCH_TAB.key,
  EVAL_BENCH_FILE.key,
  EVAL_COMPARE_DIFF_STYLE.key,
  EVAL_COMPARE_PICKS.key,
  ...Object.values(EVAL_SCORECARD_VIEW).map((field) => field.key),
  EVAL_SORT.key,
  ...Object.values(EVAL_LIVE_VIEW).map((field) => field.key),
  ...Object.values(EVAL_BENCH_FILTERS).map((field) => field.key),
  RUN_VIEW_FIELDS.panels.key,
  ...Object.values(SUBSCRIPTIONS_VIEW).map((field) => field.key),
  WORKBENCH_POSITION_VIEW.key,
  ...VIEW_STATE_PARAMETERS,
]);

function parseRawViewRoute(route: unknown): { path: string; query: string } | null {
  if (
    typeof route !== 'string' ||
    route.length > 4096 ||
    !route.startsWith('#') ||
    /[\s\\\u0000-\u001f]/.test(route)
  )
    return null;
  const body = route.slice(1);
  if (body.includes('#')) return null;
  const parts = body.split('?');
  if (parts.length > 2) return null;
  try {
    decodeURIComponent(route); // Reject malformed escapes before URLSearchParams normalizes them.
  } catch {
    return null;
  }
  return { path: parts[0] ?? '', query: parts[1] ?? '' };
}

export function validViewRoute(route: unknown): route is string {
  const parsed = parseRawViewRoute(route);
  if (!parsed) return false;
  const normalizedPath = normalizeViewRoutePath(parsed.path);
  if (!isKnownViewRoutePath(normalizedPath)) return false;
  const params = new URLSearchParams(parsed.query);
  for (const [key, value] of params) {
    if (!VIEW_QUERY_PARAMETERS.has(key) || /[\u0000-\u001f]/.test(value)) return false;
  }
  return true;
}

export interface SanitizeViewRouteOptions {
  /**
   * Permit OTA-newer route segments and safe parameter keys outside the baked allowlist while
   * still hard-denying private/credential parameters and enforcing strict path/key grammar.
   */
  allowUnknownSafeParams?: boolean;
}

export function sanitizeShareableViewRoute(
  route: string,
  options?: SanitizeViewRouteOptions,
): string | null {
  const parsed = parseRawViewRoute(route);
  if (!parsed) return null;
  const allowUnknown = options?.allowUnknownSafeParams === true;
  const normalizedPath = normalizeViewRoutePath(parsed.path);
  const pathAllowed =
    isKnownViewRoutePath(normalizedPath) ||
    (allowUnknown && isOtaSafeViewRoutePath(normalizedPath));
  if (!pathAllowed) return null;

  const incoming = new URLSearchParams(parsed.query);
  const sanitized = new URLSearchParams();
  const alias = viewAliasParam(parsed.path);
  if (alias) sanitized.set(alias[0], alias[1]);
  let stripped = false;
  for (const [key, value] of incoming) {
    if (/[\u0000-\u001f]/.test(value)) return null;
    if (PRIVATE_VIEW_QUERY_PARAMETERS.has(key)) {
      stripped = true;
      continue;
    }
    if (!VIEW_QUERY_PARAMETERS.has(key)) {
      if (!allowUnknown || !SAFE_VIEW_PARAM_KEY_RE.test(key)) return null;
    }
    if (alias && key === alias[0]) {
      stripped = true;
      continue;
    }
    sanitized.append(key, value);
  }
  if (!stripped && normalizedPath === parsed.path) return route;
  const nextQuery = sanitized.toString();
  return `#${normalizedPath}${nextQuery ? `?${nextQuery}` : ''}`;
}

export function withoutSharedViewMarker(route: string): string {
  const [path, query = ''] = route.split('?');
  const params = new URLSearchParams(query);
  if (!params.has('sharedView')) return route;
  params.delete('sharedView');
  return `${path}${params.toString() ? `?${params}` : ''}`;
}

export function viewLinkFromRoute(route: unknown): string | null {
  return validViewRoute(route) ? `farmslot://view/${withoutSharedViewMarker(route)}` : null;
}

export function viewRouteFromLink(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('farmslot://view/')) return null;
  const route = value.slice('farmslot://view/'.length);
  return validViewRoute(route) ? route : null;
}
