import { BACKLOG_STATUSES } from '../contracts/backlog.js';
import type { TmuxWorkerRef } from '../rpc/tmux.js';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from './run-view-state.js';
import {
  COMPANION_NATIVE_QUERY_PARAMETERS,
  companionRouteFromViewRoute,
  companionSnapshotPins,
  mapCompanionSimplePathToViewRoute,
  mapWorkspaceRunTab,
  nativeFileHasWorkerPin,
} from './view-links-companion.js';
import {
  parseCompanionNativeLink,
  resolveDesktopFallbackFromCompanionLink,
} from './view-links-companion-link.js';
import {
  ARTIFACT_BROWSER_PARAMS,
  CANONICAL_VIEW_ROUTES,
  DEFAULT_EXECUTION_PLAN_TAB,
  hasLegacyPlanBacklogParams,
  isRunInventoryView,
  nameWorkbenchFacet,
  normalizeViewAliasRoute,
  normalizeViewRoutePath,
  PLAN_ALIAS_ROUTE_TABS,
  type PlanViewTab,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  resolvePlanTabFromParams,
  sanitizeShareableViewRoute,
  type SanitizeViewRouteOptions,
  validViewRoute,
  VIEW_QUERY_PARAMETERS,
  viewAliasParam,
  viewLinkFromRoute,
  viewRouteFromLink,
  withoutSharedViewMarker,
} from './view-links-schema.js';
import { viewListField, viewStateSearchParams } from './view-state.js';

export {
  ARTIFACT_BROWSER_PARAMS,
  CANONICAL_VIEW_ROUTES,
  COMPANION_NATIVE_QUERY_PARAMETERS,
  companionRouteFromViewRoute,
  DEFAULT_EXECUTION_PLAN_TAB,
  hasLegacyPlanBacklogParams,
  isRunInventoryView,
  nameWorkbenchFacet,
  normalizeViewAliasRoute,
  normalizeViewRoutePath,
  PLAN_ALIAS_ROUTE_TABS,
  type PlanViewTab,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  resolvePlanTabFromParams,
  sanitizeShareableViewRoute,
  type SanitizeViewRouteOptions,
  validViewRoute,
  VIEW_QUERY_PARAMETERS,
  viewAliasParam,
  viewLinkFromRoute,
  viewRouteFromLink,
};

export interface CompanionViewLocation {
  pathname: string;
  params: Readonly<Record<string, string | readonly string[] | undefined>>;
  projects?: readonly string[];
  machines?: readonly string[];
  runFilters?: SharedRunViewSelection;
  runsTab?: 'active' | 'history' | 'all';
  artifactSelection?: SharedRunArtifactSelection;
  unavailableMessage?: string;
  workerSelection?: TmuxWorkerRef;
}

export interface SharedRunArtifactOwner {
  runId: string;
  slotId?: string;
  recipeRunId?: string;
  decisionId?: string;
  /** The saved snapshot the file was opened from; without one it is the current file. */
  bundleDigest?: string;
}

export interface SharedRunRecordingReview {
  revision: string;
  page: number;
  atMs?: number;
}

export interface SharedRunArtifactSelection extends SharedRunArtifactOwner {
  path: string;
  criterionId?: string;
  traceIndex?: number;
  recordingReview?: SharedRunRecordingReview;
}

export interface SharedRunViewSelection {
  flow: string;
  lane: string;
  sort: string;
  search: string;
  tag: string;
  status: string;
  family: string;
}

export type SharedViewLocation =
  | { companion: CompanionViewLocation }
  | { route: string }
  | { url: string };

export type SharedViewLink =
  | { status: 'available'; url: string; route: string }
  | {
      status: 'unavailable';
      reason: 'web-url-unset' | 'invalid-web-url' | 'unsupported-view' | 'invalid-view';
      message: string;
    };

const noWebUrl = 'Web link unavailable: set the Command Center URL';
const nonShareableSelectors = new Set(
  [...PRIVATE_VIEW_QUERY_PARAMETERS].filter((key) => key !== 'sharedView'),
);
const viewId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function commandCenterUrlError(value: string): string | null {
  try {
    const url = new URL(value);
    const host = url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host.startsWith('127.') ||
      host === '::' ||
      host === '::1' ||
      /^::ffff:7f[0-9a-f]{2}:/.test(host)
    )
      return 'Use a reachable HTTPS Command Center URL without credentials, query or fragment.';
    return null;
  } catch {
    return 'Enter an absolute HTTPS Command Center URL.';
  }
}

function unavailable(
  message: string,
  reason: Extract<SharedViewLink, { status: 'unavailable' }>['reason'] = 'unsupported-view',
): SharedViewLink {
  return { status: 'unavailable', reason, message };
}

function mapCompanionPlanningEntityRoute(
  path: string,
  entity: (expression: RegExp, name: string, param: string) => string | null,
  route: (name: string, values?: Readonly<Record<string, string>>) => string,
): string | null {
  const backlog = entity(/^\/backlog\/([^/]+)$/, 'backlog', 'id');
  if (backlog && backlog !== 'backlog/create')
    return route('plan', { tab: 'queue', item: backlog.slice('backlog/'.length) });
  const backlogEdit = entity(/^\/backlog\/edit\/([^/]+)$/, 'backlog', 'id');
  if (backlogEdit)
    return route('plan', {
      tab: 'queue',
      item: backlogEdit.slice('backlog/'.length),
      mode: 'edit',
    });
  if (path === '/backlog/create') return route('plan', { tab: 'queue', create: '1' });
  const roadmap = entity(/^\/roadmap\/([^/]+)$/, 'roadmap', 'id');
  return roadmap ? route('plan', { tab: 'ideas', item: roadmap.slice('roadmap/'.length) }) : null;
}

function companionViewRoute(location: CompanionViewLocation): string | null {
  const path = location.pathname.replace(/^\/\(tabs\)/, '') || '/';
  const one = (key: string): string => {
    const value = location.params[key];
    return typeof value === 'string' ? value : value?.length === 1 ? (value[0] ?? '') : '';
  };
  const route = (
    name: string,
    values: Readonly<Record<string, string>> = {},
    omit?: ReadonlySet<string>,
  ): string => {
    const params = new URLSearchParams();
    const selected = viewStateSearchParams(location.params);
    if (name !== 'native') {
      const projects = viewListField('projects', [], 'csv');
      const machines = viewListField('machines', [], 'csv');
      projects.write(params, location.projects ?? projects.read(selected));
      machines.write(params, location.machines ?? machines.read(selected));
    }
    for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
    for (const [key] of selected) {
      if (
        !VIEW_QUERY_PARAMETERS.has(key) ||
        params.has(key) ||
        omit?.has(key) ||
        [
          'projects',
          'machines',
          'draft',
          'draftMode',
          'cwd',
          'custom',
          'runner',
          'model',
          'effort',
          'mode',
          'approvalMode',
          'runId',
          'sessionId',
          'executionNodeId',
          'contextId',
        ].includes(key)
      )
        continue;
      for (const value of selected.getAll(key)) params.append(key, value);
    }
    return `#${name}${params.toString() ? `?${params}` : ''}`;
  };
  const entity = (expression: RegExp, name: string, param: string): string | null => {
    const match = expression.exec(path);
    const id = match?.[1]?.startsWith('[') ? one(param) : match?.[1];
    return id && viewId.test(id) ? `${name}/${id}` : null;
  };
  if (path === '/terminal/worker') {
    const worker = location.workerSelection;
    if (!worker?.nodeId || !worker.session || !worker.target) return null;
    return route('terminal', {
      worker: JSON.stringify({
        nodeId: worker.nodeId,
        session: worker.session,
        target: worker.target,
        ...(worker.window ? { window: worker.window } : {}),
        ...(worker.windowName ? { windowName: worker.windowName } : {}),
        ...(worker.pane ? { pane: worker.pane } : {}),
        ...(worker.paneId ? { paneId: worker.paneId } : {}),
      }),
    });
  }
  if (location.artifactSelection) {
    const {
      runId,
      slotId,
      recipeRunId,
      decisionId,
      path: artifact,
      criterionId,
      traceIndex,
      recordingReview,
    } = location.artifactSelection;
    if (!viewId.test(runId) || !isRunFilePath(artifact)) return null;
    if (recordingReview) {
      const { revision, page, atMs } = recordingReview;
      if (
        !criterionId ||
        (decisionId !== undefined && !viewId.test(decisionId)) ||
        !/^(?:sha256:)?[a-f0-9]{64}(?:\.(?:sha256:)?[a-f0-9]{64})?$/u.test(revision) ||
        !Number.isSafeInteger(page) ||
        page < 0 ||
        (atMs !== undefined && (!Number.isSafeInteger(atMs) || atMs < 0)) ||
        (recipeRunId && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(recipeRunId))
      )
        return null;
      return route(`run/${runId}`, {
        tab: 'evidence',
        review: criterionId,
        reviewDecision: decisionId ?? '',
        reviewFile: artifact,
        reviewRecording: artifact,
        reviewRevision: revision,
        reviewRecipe: recipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM ? (recipeRunId ?? '') : '',
        reviewAt: atMs === undefined ? '' : (atMs / 1000).toFixed(3),
        reviewTimeline: String(page),
      });
    }
    const snapshot = location.artifactSelection.bundleDigest;
    if (recipeRunId && !snapshot) {
      if (criterionId || traceIndex !== undefined) return null;
      if (
        !slotId ||
        !viewId.test(slotId) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(recipeRunId)
      )
        return null;
      return route(`slot/${slotId}`, {
        runId,
        recipeRun: recipeRunId,
        recipeArtifact: artifact,
        recipeViewer: '1',
        reviewDrawer: 'recipe',
      });
    }
    if (traceIndex !== undefined && (!Number.isSafeInteger(traceIndex) || traceIndex < 0))
      return null;
    return route(`run/${runId}`, {
      panel: 'evidence',
      tab: 'evidence',
      artifactRun: runId,
      artifact,
      artifactAc: criterionId ?? '',
      artifactTrace: traceIndex?.toString() ?? '',
      ...(snapshot
        ? { snapshotDecision: decisionId ?? '', snapshotBundle: snapshot }
        : companionSnapshotPins(one)),
    });
  }
  const run = entity(/^\/run\/([^/]+)$/, 'run', 'id');
  if (run) return route(run);
  const workspaceRun = entity(
    /^\/workspace\/run\/([^/]+)\/(timeline|evidence|files|diff|gate)$/,
    'run',
    'runId',
  );
  if (workspaceRun)
    return mapWorkspaceRunTab(workspaceRun, path.slice(path.lastIndexOf('/') + 1), one, route);
  const family = entity(/^\/family\/([^/]+)$/, 'family', 'familyId');
  if (family) {
    const evidence = one('evidence');
    if (evidence && !['all', 'before', 'after', 'setup', 'videos'].includes(evidence)) return null;
    return route(family, { run: one('runId'), evidence: evidence === 'all' ? '' : evidence });
  }
  const slot =
    entity(/^\/slot\/([^/]+)$/, 'slot', 'id') ??
    entity(/^\/workspace\/slot\/([^/]+)\/slot$/, 'slot', 'slotId');
  if (slot) return location.params.runId ? null : route(slot);
  const terminal =
    entity(/^\/terminal\/([^/]+)$/, 'terminal', 'slotId') ??
    entity(/^\/workspace\/slot\/([^/]+)\/terminal$/, 'terminal', 'slotId');
  if (terminal && terminal !== 'terminal/worker') {
    if (location.params.runId || one('contextId')) return null;
    return route(terminal);
  }
  const runTerminal = entity(/^\/run-terminal\/([^/]+)$/, 'run', 'runId');
  if (runTerminal) return null;
  const decision = entity(/^\/(?:decision|gate-review)\/([^/]+)$/, 'decision', 'id');
  if (decision) return route('decisions', { gate: decision.slice('decision/'.length) });
  const planningEntity = mapCompanionPlanningEntityRoute(path, entity, route);
  if (planningEntity) return planningEntity;
  if (path === '/native') {
    const sessionId = one('sessionId');
    const executionNodeId = one('executionNodeId');
    return sessionId && executionNodeId && viewId.test(sessionId) && viewId.test(executionNodeId)
      ? route('native', { sessionId, executionNodeId })
      : null;
  }
  if (path === '/runs') {
    const selection = location.runFilters;
    return route('terminal', {
      kind: 'run',
      runsTab: location.runsTab ?? '',
      flow: selection?.flow ?? '',
      lane: selection?.lane ?? '',
      sort: selection?.sort === 'newest' ? '' : (selection?.sort ?? ''),
      q: selection?.search ?? '',
      tag: selection?.tag ?? '',
      status: selection?.status ?? '',
      family: selection?.family ?? '',
    });
  }
  if (path === '/backlog')
    return route('plan', {
      tab: 'queue',
      backlogStatus: BACKLOG_STATUSES.filter(
        (status) => status !== 'done' && status !== 'archived',
      ).join(','),
      sort: 'status',
      direction: 'asc',
    });
  if (path === '/prs') {
    if (one('nativeFilter') && one('nativeFilter') !== 'all') return null;
    return route('prs', {
      pr: one('pr'),
      repo: one('repo'),
      prSort: one('prSort') || 'group',
      prScope: 'all',
      prHistory: '1',
    });
  }
  if (
    path === '/roadmap' &&
    ((one('nativeStage') && one('nativeStage') !== 'all') ||
      (one('nativeDelivery') && one('nativeDelivery') !== 'all') ||
      one('nativeSearch') ||
      one('nativeDelivered') === '1')
  )
    return null;
  return mapCompanionSimplePathToViewRoute(path, one, route);
}

function configuredNativeScheme(value: string | undefined): string | null {
  const scheme = value?.trim().replace(/:\/\/$/, '');
  return scheme &&
    /^[a-z][a-z0-9+.-]*$/i.test(scheme) &&
    !/^(unknown|https?|wss?|javascript|data|file|blob|about)$/i.test(scheme)
    ? scheme
    : null;
}

/** A path inside the run's own files. */
function isRunFilePath(path: string): boolean {
  return (
    path !== '' &&
    !path.startsWith('/') &&
    !/[\\\u0000-\u001f]/.test(path) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(path) &&
    !path.split('/').includes('..')
  );
}

/** Native links use existing Expo paths; virtual artifact selections open their real viewer. */
function nativeViewUrl(
  location: CompanionViewLocation,
  selection: URLSearchParams,
  scheme: string,
): string | null {
  const source = viewStateSearchParams(location.params);
  const params = new URLSearchParams(selection);
  for (const [key] of source)
    if (
      !params.has(key) &&
      !PRIVATE_VIEW_QUERY_PARAMETERS.has(key) &&
      (VIEW_QUERY_PARAMETERS.has(key) || COMPANION_NATIVE_QUERY_PARAMETERS.has(key))
    )
      for (const entry of source.getAll(key)) params.append(key, entry);
  params.delete('sharedView');
  let pathname = location.pathname.replace(/^\/\(tabs\)/, '') || '/';
  if (location.artifactSelection) {
    const artifact = location.artifactSelection;
    if (
      !viewId.test(artifact.runId) ||
      !isRunFilePath(artifact.path) ||
      (artifact.traceIndex !== undefined &&
        (!Number.isSafeInteger(artifact.traceIndex) || artifact.traceIndex < 0))
    )
      return null;
    pathname = `/evidence/${artifact.runId}`;
    params.set('evidence', artifact.path);
    if (artifact.criterionId) params.set('ac', artifact.criterionId);
    params.set(
      'recipeRun',
      (!artifact.bundleDigest && artifact.recipeRunId) || DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    );
    if (artifact.bundleDigest) {
      params.set('bundleDigest', artifact.bundleDigest);
      if (artifact.decisionId) params.set('evidenceDecision', artifact.decisionId);
    }
  }
  const worker = params.get('worker');
  if (location.workerSelection && worker) params.set('workerRef', encodeURIComponent(worker));
  let complete = true;
  pathname = pathname.replace(/\[([^\]]+)\]/g, (segment, key: string) => {
    const value = source.get(key);
    if (!value || !viewId.test(value)) {
      complete = false;
      return segment;
    }
    params.delete(key);
    return encodeURIComponent(value);
  });
  const supported =
    /^\/(?:fleet|devices|runs|inbox|plan|drops|clipboard|workers|roadmap|backlog|work-graphs|dispatch-queue|prs|pr-automation|native|native-file|copilot|gate-review\/[^/]+|backlog\/edit\/[^/]+|(?:run|evidence|artifacts|visual-review|family|decision|roadmap|backlog|run-terminal|terminal|diff)\/[^/]+|diff\/slot\/[^/]+|workspace\/(?:run|slot)\/[^/]+\/(?:timeline|evidence|files|diff|gate|slot|terminal))$/.test(
      pathname,
    );
  return complete &&
    supported &&
    pathname
      .split('/')
      .filter(Boolean)
      .every((part) => viewId.test(part))
    ? `${scheme}://${pathname}${params.size ? `?${params}` : ''}`
    : null;
}

function companionNativeShareRefusal(location: CompanionViewLocation): string | undefined {
  const path = location.pathname.replace(/^\/\(tabs\)/, '');
  if (path === '/native-file' && nativeFileHasWorkerPin(viewStateSearchParams(location.params)))
    return 'Files in worker-managed conversations cannot be shared.';
  if (path !== '/native') return;
  if (location.params.workerManaged === '1')
    return 'Web link unavailable: task conversations have no exact web route yet.';
  if (location.params.sessionObserved !== '1')
    return 'Web link unavailable: select a loaded conversation.';
}

function pinnedNativeFileView(path: string, params: URLSearchParams): boolean {
  return (
    normalizeViewRoutePath(path.slice(1)) === 'native' &&
    params.has('nativeFile') &&
    nativeFileHasWorkerPin(params)
  );
}

/** One mapping for Companion generation and Command Center receipt. */
export function resolveSharedViewLink(
  location: SharedViewLocation,
  commandCenterUrl?: string,
  appScheme?: string,
): SharedViewLink {
  const webUrl = commandCenterUrl?.trim();
  const nativeScheme =
    !webUrl && 'companion' in location ? configuredNativeScheme(appScheme) : null;
  if (!webUrl && !nativeScheme) return unavailable(noWebUrl, 'web-url-unset');
  const error = webUrl ? commandCenterUrlError(webUrl) : null;
  if (error) return unavailable(`Web link unavailable: ${error}`, 'invalid-web-url');
  const base = webUrl ? new URL(webUrl) : null;
  let candidate: string | null;
  if ('companion' in location) {
    if (location.companion.unavailableMessage && !nativeScheme)
      return unavailable(location.companion.unavailableMessage);
    const companionPath = location.companion.pathname.replace(/^\/\(tabs\)/, '') || '/';
    const refusal = companionNativeShareRefusal(location.companion);
    if (refusal) return unavailable(refusal);
    candidate = companionViewRoute(location.companion);
    if (nativeScheme) {
      const native = location.companion;
      if (['/native', '/native-file', '/terminal/worker'].includes(companionPath) && !candidate)
        return unavailable('This selection cannot be shared.', 'invalid-view');
      const params =
        candidate && validViewRoute(candidate)
          ? new URLSearchParams(candidate.split('?')[1] ?? '')
          : new URLSearchParams();
      const url = nativeViewUrl(native, params, nativeScheme);
      if (!url) return unavailable('This view cannot be shared.', 'invalid-view');
      const target = new URL(url);
      return {
        status: 'available',
        route: candidate
          ? withoutSharedViewMarker(candidate)
          : `${target.pathname}${target.search}`,
        url,
      };
    }
  } else if ('route' in location) candidate = location.route;
  else {
    if (!base) return unavailable(noWebUrl, 'web-url-unset');
    try {
      const incoming = new URL(location.url);
      if (
        incoming.origin !== base.origin ||
        incoming.pathname !== base.pathname ||
        incoming.search ||
        incoming.username ||
        incoming.password
      )
        return unavailable(
          'Web link unavailable: this view belongs to another deployment.',
          'invalid-view',
        );
      candidate = incoming.hash;
    } catch {
      return unavailable('Web link unavailable: invalid view URL.', 'invalid-view');
    }
  }
  if (!candidate) {
    const path = 'companion' in location ? location.companion.pathname : '';
    const pinnedSlot =
      'companion' in location &&
      /^(?:\/slot\/[^/]+|\/workspace\/slot\/[^/]+\/slot)$/.test(path) &&
      location.companion.params.runId;
    const pinnedTerminal =
      'companion' in location &&
      /^(?:\/terminal\/[^/]+|\/workspace\/slot\/[^/]+\/terminal)$/.test(path) &&
      location.companion.params.runId;
    const view = pinnedSlot
      ? 'this pinned slot view'
      : pinnedTerminal
        ? 'this pinned slot terminal'
        : path.startsWith('/run-terminal/')
          ? 'this run terminal'
          : path.includes('diff')
            ? 'this diff selection'
            : path.includes('/files') || path.includes('/artifacts')
              ? 'this files view'
              : path === '/terminal/worker'
                ? 'this worker terminal'
                : path === '/settings' || path === '/connection'
                  ? 'these device connection settings'
                  : path === '/prs'
                    ? 'this PR filter'
                    : path === '/roadmap'
                      ? 'this roadmap filter'
                      : path === '/unmapped-overlay'
                        ? 'this dialog'
                        : 'this screen';
    return unavailable(`Web link unavailable: ${view} has no exact Command Center view.`);
  }
  if (!validViewRoute(candidate))
    return unavailable('Web link unavailable: invalid view selection.', 'invalid-view');
  const normalizedCandidate = normalizeViewAliasRoute(candidate);
  const [path = '', query = ''] = normalizedCandidate.split('?');
  const params = new URLSearchParams(query);
  if (pinnedNativeFileView(path, params))
    return unavailable('Files in worker-managed conversations cannot be shared.');
  const seen = new Set<string>();
  for (const [key] of params) {
    if (
      nonShareableSelectors.has(key) ||
      (seen.has(key) &&
        ![
          'round',
          'treeOpen',
          'branchFilesClosed',
          'changesClosed',
          'messages',
          'turnFiles',
          'rawClaims',
          'devicePanes',
          'pausedDevicePanes',
          'nativePanes',
          'claims',
        ].includes(key))
    )
      return unavailable('Web link unavailable: this selection cannot be shared.', 'invalid-view');
    seen.add(key);
  }
  const route = withoutSharedViewMarker(normalizedCandidate);
  if (!base) return unavailable(noWebUrl, 'web-url-unset');
  params.set('sharedView', '1');
  base.hash = `${path}${params.toString() ? `?${params}` : ''}`;
  return { status: 'available', route, url: base.href };
}

export interface SharedViewDeployment {
  commandCenterUrl?: string;
  gatewayUrls: readonly string[];
}

export type SharedViewReceipt =
  | { status: 'ordinary' }
  | { status: 'accepted'; route: string }
  | { status: 'refused'; message: string };

/** The marker is consumed before a marked route may read from a gateway. */
export function receiveSharedViewLink(
  url: string,
  gatewayUrl: string,
  deployment: SharedViewDeployment,
): SharedViewReceipt {
  let incoming: URL;
  try {
    incoming = new URL(url);
  } catch {
    return { status: 'refused', message: 'Web link unavailable: invalid view URL.' };
  }
  const selectors = new URLSearchParams(incoming.hash.split('?')[1] ?? '');
  if (!selectors.has('sharedView')) return { status: 'ordinary' };
  if (selectors.getAll('sharedView').length !== 1 || selectors.get('sharedView') !== '1')
    return { status: 'refused', message: 'Web link unavailable: invalid shared view.' };
  const selected = normalizeSharedGatewayUrl(gatewayUrl);
  const configured = deployment.gatewayUrls.map(normalizeSharedGatewayUrl);
  if (
    !selected ||
    !configured.length ||
    configured.some((value) => !value) ||
    !configured.includes(selected)
  )
    return {
      status: 'refused',
      message: 'Web link unavailable: the selected gateway does not match this deployment.',
    };
  const resolved = resolveSharedViewLink({ url }, deployment.commandCenterUrl);
  return resolved.status === 'available'
    ? { status: 'accepted', route: resolved.route }
    : { status: 'refused', message: resolved.message };
}

/** Convert a validated Companion native deep link (`farmslot:///...` or `farmslot://...`) into a Command Center hash route. */
export function viewRouteFromCompanionLink(value: unknown): string | null {
  const parsed = parseCompanionNativeLink(value);
  if (!parsed) return null;
  const candidate =
    companionViewRoute({
      pathname: parsed.pathname,
      params: parsed.params,
      ...(parsed.workerSelection ? { workerSelection: parsed.workerSelection } : {}),
    }) ?? resolveDesktopFallbackFromCompanionLink(parsed);
  if (!candidate || !validViewRoute(candidate)) return null;
  return withoutSharedViewMarker(candidate);
}

function normalizeSharedGatewayUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      !['ws:', 'wss:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    return `${url.origin}${url.pathname.replace(/\/$/, '')}`;
  } catch {
    return null;
  }
}
