import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from './run-view-state.js';
import {
  readSettingsTarget,
  SETTINGS_VIEW_FIELDS,
  settingsSectionRoute,
} from './settings-view-state.js';
import {
  appendRemainingParams,
  formatCompanionPath,
  isRecipeAttempt,
  isRecipeRunViewId,
  isSafeNativeFileViewPath,
  isSafeRelativeViewPath,
  recipeFileParams,
  SNAPSHOT_PINS,
  VIEW_ID_RE,
} from './view-links-companion-path.js';
import {
  isRunInventoryView,
  nameWorkbenchFacet,
  normalizeViewAliasRoute,
  opensSlotRecipe,
  resolvePlanTabFromParams,
  sanitizeShareableViewRoute,
} from './view-links-schema.js';

const VIEW_LINK_EXTRACT_RE = /^(?:farmslot(?:-[a-z0-9-]+)?:\/\/)?\/?view\/(#.*)$/i;

/** Companion-only query selectors permitted on native deep links. */
export const COMPANION_NATIVE_QUERY_PARAMETERS: ReadonlySet<string> = new Set([
  'ac',
  'attentionId',
  'bundleDigest',
  'decisionId',
  'evidenceDecision',
  'evidenceExecution',
  'filter',
  'line',
  'monitorId',
  'notificationId',
  'path',
  'section',
  'workerRef',
]);

const RUN_WORKSPACE_TABS = new Set(['timeline', 'evidence', 'files', 'diff', 'gate']);
const PR_AUTOMATION_TABS = new Set(['rules', 'policies', 'attention']);

export function nativeFileHasWorkerPin(params: URLSearchParams): boolean {
  return (
    params.getAll('workerManaged').includes('1') ||
    ['runId', 'contextId', 'generation', 'leaseId'].some((key) => params.has(key))
  );
}

const COMPANION_COLLECTION_TO_CC: Readonly<Record<string, string>> = {
  '/home': 'home',
  '/fleet': 'fleet',
  '/inbox': 'decisions',
  '/plan': 'plan',
  '/drops': 'drops',
  '/clipboard': 'drops',
  '/copilot': 'copilot',
  '/dispatch-queue': 'dispatch',
  '/devices': 'devices',
  '/analytics': 'analytics',
  '/evals': 'evals',
  '/fleet-health': 'doctor',
};

const DIRECT_CC_TO_COMPANION: Readonly<Record<string, string>> = {
  home: '/(tabs)/home',
  fleet: '/(tabs)/fleet',
  drops: '/drops',
  copilot: '/(tabs)/copilot',
  dispatch: '/dispatch-queue',
  devices: '/devices',
  analytics: '/analytics',
  evals: '/evals',
  doctor: '/fleet-health',
};

/** What opens the terminals, not the workbench, in Command Center. */
const TERMINAL_TARGET_KEYS = ['nativePanes', 'run', 'slot', 'worker'];

/** Companion's snapshot pins under Command Center's names. */
export function companionSnapshotPins(one: (key: string) => string): Record<string, string> {
  return Object.fromEntries(SNAPSHOT_PINS.map(([view, native]) => [view, one(native)]));
}

type BuildViewRoute = (
  name: string,
  values?: Readonly<Record<string, string>>,
  omit?: ReadonlySet<string>,
) => string;

/** One tab of a run's workspace as the same tab of the run in Command Center. */
export function mapWorkspaceRunTab(
  run: string,
  tab: string,
  one: (key: string) => string,
  route: BuildViewRoute,
): string | null {
  // These views have a dedicated selected artifact/decision on the web.
  if (tab === 'files' || tab === 'diff') return null;
  if (tab === 'gate')
    return one('decisionId') ? route('decisions', { gate: one('decisionId') }) : null;
  const recipeRun = one('recipeRun');
  const pins = companionSnapshotPins(one);
  if (tab === 'evidence' && isRecipeAttempt(recipeRun) && !Object.values(pins).some(Boolean))
    return route(run, recipeFileParams(recipeRun, one('artifact'), false), new Set(['artifact']));
  return route(
    run,
    {
      panel: tab,
      tab: tab === 'evidence' ? 'evidence' : '',
      recipeRun: isRecipeAttempt(recipeRun) ? recipeRun : '',
      artifact: one('artifact'),
      ...pins,
    },
    new Set(['recipeRun']),
  );
}

function mapCompanionNativeFile(
  one: (key: string) => string,
  route: BuildViewRoute,
): string | null {
  const sessionId = one('sessionId');
  const executionNodeId = one('executionNodeId');
  const filePath = one('path');
  if (
    !VIEW_ID_RE.test(sessionId) ||
    !VIEW_ID_RE.test(executionNodeId) ||
    !isSafeNativeFileViewPath(filePath)
  ) {
    return null;
  }
  return route('native', {
    sessionId,
    executionNodeId,
    nativeFile: filePath,
    nativeFileLine: one('line'),
    nativeFileView: 'source',
  });
}

function mapCompanionEvidencePath(
  path: string,
  one: (key: string) => string,
  route: BuildViewRoute,
): string | null {
  const match = /^\/evidence\/([^/]+)$/.exec(path);
  if (!match) return null;
  const rawRunId = match[1] ?? '';
  const runId = rawRunId.startsWith('[') ? one('runId') : rawRunId;
  const artifact = one('evidence');
  if (!runId || !VIEW_ID_RE.test(runId) || !isSafeRelativeViewPath(artifact)) return null;
  const ac = one('ac');
  const recipeRun = one('recipeRun');
  if (recipeRun && !isRecipeRunViewId(recipeRun)) return null;
  const pins = companionSnapshotPins(one);
  // A criterion's file and a saved snapshot open in the run's own evidence viewer.
  if (isRecipeAttempt(recipeRun) && !ac && !Object.values(pins).some(Boolean))
    return route(
      `run/${runId}`,
      recipeFileParams(recipeRun, artifact, true),
      new Set(['evidence']),
    );
  return route(
    `run/${runId}`,
    {
      panel: 'evidence',
      tab: 'evidence',
      artifactRun: runId,
      artifact,
      artifactAc: ac && VIEW_ID_RE.test(ac) ? ac : '',
      recipeRun: isRecipeAttempt(recipeRun) ? recipeRun : '',
      ...pins,
    },
    new Set(['evidence', 'recipeRun']),
  );
}

function mapCompanionSettings(one: (key: string) => string, route: BuildViewRoute): string | null {
  const { section, setting } = SETTINGS_VIEW_FIELDS;
  const target = readSettingsTarget(
    new URLSearchParams({ [section.key]: one(section.key), [setting.key]: one(setting.key) }),
  );
  if (!target) return null;
  return route(
    settingsSectionRoute(target.section),
    target.setting ? { [setting.key]: target.setting } : { [section.key]: target.section },
    new Set([section.key, setting.key]),
  );
}

/**
 * Companion's Sessions is the workbench, so every view of it names the facet: without one the
 * address opens the run inventory or the terminals.
 */
function mapCompanionSessions(route: BuildViewRoute): string {
  const view = route('terminal');
  const params = new URLSearchParams(view.split('?')[1]);
  if (['facet', ...TERMINAL_TARGET_KEYS].some((key) => params.get(key))) return view;
  return route('terminal', { facet: params.get('kind') === 'run' ? 'runs' : 'all' });
}

export function mapCompanionSimplePathToViewRoute(
  path: string,
  one: (key: string) => string,
  route: BuildViewRoute,
): string | null {
  if (path === '/pr-automation') {
    const monitorId = one('monitorId');
    return route('prs', {
      prSection: 'automation',
      ...(monitorId && VIEW_ID_RE.test(monitorId) ? { monitorId } : {}),
    });
  }
  if (path === '/roadmap') return route('plan', { tab: 'ideas' });
  if (path === '/work-graphs') return route('plan', { tab: 'graph' });
  if (path === '/native-file') return mapCompanionNativeFile(one, route);
  if (path === '/settings') return mapCompanionSettings(one, route);
  if (path === '/workers') return mapCompanionSessions(route);
  const evidence = mapCompanionEvidencePath(path, one, route);
  if (evidence) return evidence;
  const collection = COMPANION_COLLECTION_TO_CC[path];
  return collection ? route(collection) : null;
}

function mapRunViewToCompanion(runId: string, params: URLSearchParams): string | null {
  if (!VIEW_ID_RE.test(runId)) return null;
  const out = new URLSearchParams();
  for (const [view, native] of SNAPSHOT_PINS) {
    const pin = params.get(view);
    if (pin) out.set(native, pin);
  }
  const pins = SNAPSHOT_PINS.map(([view]) => view);
  const artifact = params.get('artifact');
  const hasArtifactSelector =
    Boolean(artifact) &&
    (params.has('artifactRun') || params.has('artifactAc') || params.has('artifactTrace'));
  if (hasArtifactSelector) {
    if (!isSafeRelativeViewPath(artifact)) return null;
    out.set('evidence', artifact);
    const ac = params.get('artifactAc');
    if (ac && VIEW_ID_RE.test(ac)) out.set('ac', ac);
    const recipeRun = params.get('recipeRun');
    if (recipeRun && !isRecipeRunViewId(recipeRun)) return null;
    out.set('recipeRun', recipeRun || DECISION_EVIDENCE_RECIPE_RUN_PARAM);
    appendRemainingParams(
      params,
      out,
      new Set([
        ...pins,
        'run',
        'panel',
        'tab',
        'artifact',
        'artifactRun',
        'artifactAc',
        'recipeRun',
      ]),
    );
    return formatCompanionPath(`/evidence/${runId}`, out);
  }
  const recipeFile = params.get('recipeArtifact');
  const recipeRun = params.get('recipeRun');
  if (recipeRun && recipeFile) {
    if (!isSafeRelativeViewPath(recipeFile) || !isRecipeRunViewId(recipeRun)) return null;
    const viewer = params.get('recipeViewer') === '1';
    out.set(viewer ? 'evidence' : 'artifact', recipeFile);
    out.set('recipeRun', recipeRun);
    appendRemainingParams(
      params,
      out,
      new Set([...pins, 'run', 'panel', 'tab', 'artifact', 'recipeArtifact', 'recipeViewer']),
    );
    return formatCompanionPath(
      viewer ? `/evidence/${runId}` : `/workspace/run/${runId}/evidence`,
      out,
    );
  }
  const requested = (params.get('panel') ?? params.get('tab') ?? '').toLowerCase();
  const tab = RUN_WORKSPACE_TABS.has(requested) ? requested : 'evidence';
  appendRemainingParams(params, out, new Set([...pins, 'run', 'panel', 'tab']));
  return formatCompanionPath(`/workspace/run/${runId}/${tab}`, out);
}

function mapBacklogToCompanion(params: URLSearchParams, consumeTab = false): string | null {
  const out = new URLSearchParams();
  const baseConsumed = consumeTab ? ['tab'] : [];
  const item = params.get('item');
  if (item) {
    if (!VIEW_ID_RE.test(item)) return null;
    const isEdit = params.get('mode') === 'edit';
    appendRemainingParams(
      params,
      out,
      new Set([...baseConsumed, ...(isEdit ? ['item', 'mode'] : ['item'])]),
    );
    return formatCompanionPath(isEdit ? `/backlog/edit/${item}` : `/backlog/${item}`, out);
  }
  if (params.get('create') === '1') {
    appendRemainingParams(params, out, new Set([...baseConsumed, 'create']));
    return formatCompanionPath('/backlog/create', out);
  }
  appendRemainingParams(params, out, new Set());
  return formatCompanionPath(consumeTab ? '/(tabs)/plan' : '/(tabs)/backlog', out);
}

function mapPlanToCompanion(params: URLSearchParams): string | null {
  const tab = resolvePlanTabFromParams(params);
  if (tab === 'queue') return mapBacklogToCompanion(params, true);
  if (tab === 'ideas') {
    const item = params.get('item');
    if (item) {
      if (!VIEW_ID_RE.test(item)) return null;
      const out = new URLSearchParams();
      appendRemainingParams(params, out, new Set(['tab', 'item']));
      return formatCompanionPath(`/roadmap/${item}`, out);
    }
  }
  const out = new URLSearchParams();
  appendRemainingParams(params, out, new Set());
  return formatCompanionPath('/(tabs)/plan', out);
}

function mapNativeToCompanion(params: URLSearchParams): string | null {
  const out = new URLSearchParams();
  const nativeFile = params.get('nativeFile');
  if (nativeFile && nativeFileHasWorkerPin(params)) return null;
  const sessionId = params.get('sessionId');
  const executionNodeId = params.get('executionNodeId');
  if (nativeFile && sessionId && executionNodeId) {
    if (
      !VIEW_ID_RE.test(sessionId) ||
      !VIEW_ID_RE.test(executionNodeId) ||
      !isSafeNativeFileViewPath(nativeFile)
    ) {
      return null;
    }
    out.set('sessionId', sessionId);
    out.set('executionNodeId', executionNodeId);
    out.set('path', nativeFile);
    const line = params.get('nativeFileLine');
    if (line) out.set('line', line);
    appendRemainingParams(
      params,
      out,
      new Set(['sessionId', 'executionNodeId', 'nativeFile', 'nativeFileLine', 'nativeFileView']),
    );
    return formatCompanionPath('/native-file', out);
  }
  appendRemainingParams(params, out, new Set());
  return formatCompanionPath('/native', out);
}

function mapPrsToCompanion(params: URLSearchParams): string {
  const out = new URLSearchParams();
  const isAutomation =
    params.get('prSection') === 'automation' || PR_AUTOMATION_TABS.has(params.get('prTab') ?? '');
  appendRemainingParams(params, out, new Set(isAutomation ? ['prSection'] : []));
  return formatCompanionPath(isAutomation ? '/pr-automation' : '/(tabs)/prs', out);
}

function mapRunInventoryToCompanion(params: URLSearchParams): string | null {
  const listParams = new URLSearchParams(params);
  listParams.delete('kind');
  const run = listParams.get('run');
  // Command Center searches a bare tag in every run, active or not.
  if (!run && !listParams.get('runsTab') && listParams.get('tag')) listParams.set('runsTab', 'all');
  return run
    ? mapRunViewToCompanion(run, listParams)
    : formatCompanionPath('/(tabs)/runs', listParams);
}

function mapTerminalToCompanion(params: URLSearchParams): string | null {
  if (isRunInventoryView(params)) return mapRunInventoryToCompanion(params);
  const out = new URLSearchParams();
  const worker = params.get('worker');
  if (worker) {
    out.set('workerRef', encodeURIComponent(worker));
    appendRemainingParams(params, out, new Set(['worker']));
    return formatCompanionPath('/terminal/worker', out);
  }
  appendRemainingParams(nameWorkbenchFacet(params), out, new Set());
  return formatCompanionPath('/(tabs)/workers', out);
}

function mapSingleSelectorCollection(
  params: URLSearchParams,
  selectorKey: string,
  detailPrefix: string,
  listPath: string,
): string | null {
  const out = new URLSearchParams();
  const id = params.get(selectorKey);
  if (id) {
    if (!VIEW_ID_RE.test(id)) return null;
    appendRemainingParams(params, out, new Set([selectorKey]));
    return formatCompanionPath(`${detailPrefix}/${id}`, out);
  }
  appendRemainingParams(params, out, new Set());
  return formatCompanionPath(listPath, out);
}

/** Only a settings target has a Companion screen; other config routes stay Command Center-only. */
function mapConfigToCompanion(params: URLSearchParams): string | null {
  const target = readSettingsTarget(params);
  if (!target) return null;
  const out = new URLSearchParams({ ...target });
  const { section, setting } = SETTINGS_VIEW_FIELDS;
  appendRemainingParams(params, out, new Set([section.key, setting.key]));
  return formatCompanionPath('/(tabs)/settings', out);
}

const COLLECTION_MAPPERS: Readonly<Record<string, (params: URLSearchParams) => string | null>> = {
  plan: mapPlanToCompanion,
  backlog: mapBacklogToCompanion,
  roadmap: (params) => mapSingleSelectorCollection(params, 'item', '/roadmap', '/(tabs)/roadmap'),
  decisions: (params) => mapSingleSelectorCollection(params, 'gate', '/decision', '/(tabs)/inbox'),
  prs: mapPrsToCompanion,
  terminal: mapTerminalToCompanion,
  native: mapNativeToCompanion,
  config: mapConfigToCompanion,
  'config/settings': mapConfigToCompanion,
  'config/interface': mapConfigToCompanion,
};

function mapCollectionRouteToCompanion(path: string, params: URLSearchParams): string | null {
  const mapper = COLLECTION_MAPPERS[path];
  if (mapper) return mapper(params);
  const target = DIRECT_CC_TO_COMPANION[path];
  if (!target) return null;
  const out = new URLSearchParams();
  appendRemainingParams(params, out, new Set());
  return formatCompanionPath(target, out);
}

function mapEntityRouteToCompanion(path: string, params: URLSearchParams): string | null {
  const runMatch = /^run\/([^/]+)(?:\/workspace)?$/.exec(path);
  if (runMatch) return mapRunViewToCompanion(runMatch[1] ?? '', params);

  const slotMatch = /^slot\/([^/]+)(?:\/workspace)?$/.exec(path);
  if (slotMatch) {
    const slotId = slotMatch[1] ?? '';
    if (!VIEW_ID_RE.test(slotId)) return null;
    // A slot shows its run's current evidence. A saved snapshot of it opens in the run only.
    if (opensSlotRecipe(params) && SNAPSHOT_PINS.some(([view]) => params.get(view))) return null;
    const out = new URLSearchParams();
    // The recipe evidence a link names waits for the slot's run, which only Command Center looks up.
    appendRemainingParams(params, out, new Set());
    return formatCompanionPath(`/workspace/slot/${slotId}/slot`, out);
  }

  const terminalMatch = /^terminal\/([^/]+)$/.exec(path);
  if (terminalMatch) {
    const slotId = terminalMatch[1] ?? '';
    if (!VIEW_ID_RE.test(slotId)) return null;
    const out = new URLSearchParams();
    appendRemainingParams(params, out, new Set());
    return formatCompanionPath(`/workspace/slot/${slotId}/terminal`, out);
  }

  const familyMatch = /^family\/([^/]+)$/.exec(path);
  if (familyMatch) {
    const familyId = familyMatch[1] ?? '';
    if (!VIEW_ID_RE.test(familyId)) return null;
    const out = new URLSearchParams();
    const run = params.get('run');
    if (run) {
      if (!VIEW_ID_RE.test(run)) return null;
      out.set('runId', run);
    }
    appendRemainingParams(params, out, new Set(['run']));
    return formatCompanionPath(`/family/${familyId}`, out);
  }

  return null;
}

/**
 * Convert a Command Center hash route (`#plan?tab=graph`) or Desktop view link
 * (`farmslot://view/#plan?tab=graph`) into a Companion Expo Router path with sanitized params.
 * Returns `null` for malformed inputs or Command Center-only routes without a Companion screen.
 */
export function companionRouteFromViewRoute(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const rawRoute = value.startsWith('#') ? value : (VIEW_LINK_EXTRACT_RE.exec(value)?.[1] ?? null);
  if (!rawRoute) return null;
  const sanitized = sanitizeShareableViewRoute(rawRoute);
  if (!sanitized) return null;
  const route = sanitized.startsWith('#slot/') ? normalizeViewAliasRoute(sanitized) : sanitized;
  const [hashPath, query = ''] = route.split('?');
  const path = hashPath.slice(1);
  const params = new URLSearchParams(query);
  return mapCollectionRouteToCompanion(path, params) ?? mapEntityRouteToCompanion(path, params);
}
