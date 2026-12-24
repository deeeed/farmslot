import type { Href } from 'expo-router';

import {
  dropLinkTarget,
  extractDropKeyFromUrl,
  LIVE_PLAN_PANEL_FIELD,
  WORK_PANEL_FIELD,
} from '@farmslot/protocol';
import { isRecipeRunViewId, isRunInventoryView } from '@farmslot/protocol/surfaces/view-links';

import { PLAIN_SCREENS } from './clip-link-screens';
import { capCompanionDraft, copilotHandoffRoute } from './copilot-handoff';
import { queueCompanionCopilotDraft as queueNativeConversationDraft } from './copilot-ops-dock';
import { sharedEvidenceRoute, sharedListRoute, slotRecipeRunLink } from './shared-list-route';

export const NOT_A_WEB_LINK_MESSAGE = 'Not a web link; copy it instead.';
export const UNSUPPORTED_FARMSLOT_LINK_MESSAGE = 'Unsupported Farmslot link; copy it instead.';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/;
const SAFE_DIGEST = /^(?:sha256:)?[a-f0-9]{16,128}$/i;
const SAFE_PR_NUMBER = /^[1-9]\d{0,9}$/;
const SAFE_REPO = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const NON_TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MAX_CLIP_DRAFT_INPUT_LENGTH = 2048;
const MAX_PAIRING_PAYLOAD_LENGTH = 8192;
const MAX_WORKER_REF_LENGTH = 2048;
const MAX_CWD_LENGTH = 512;

const RUN_WORKSPACE_PATHNAMES = {
  timeline: '/workspace/run/[runId]/timeline',
  evidence: '/workspace/run/[runId]/evidence',
  files: '/workspace/run/[runId]/files',
  diff: '/workspace/run/[runId]/diff',
  gate: '/workspace/run/[runId]/gate',
} as const;

const SLOT_WORKSPACE_PATHNAMES = {
  slot: '/workspace/slot/[slotId]/slot',
  terminal: '/workspace/slot/[slotId]/terminal',
  diff: '/workspace/slot/[slotId]/diff',
} as const;

type RunWorkspaceTabName = keyof typeof RUN_WORKSPACE_PATHNAMES;
type SlotWorkspaceTabName = keyof typeof SLOT_WORKSPACE_PATHNAMES;

export type ClipInAppTarget =
  | { kind: 'route'; route: Href }
  | { kind: 'copilot-draft'; draft: string }
  | { kind: 'native-draft'; route: Href; draft: string; sessionId?: string };

export type ResolvedClipLink =
  | {
      kind: 'external';
      href: string;
      host: string;
      label: string;
      subtitle: string;
    }
  | {
      kind: 'in-app';
      href: string;
      target: ClipInAppTarget;
      label: string;
      subtitle: string;
    }
  | {
      kind: 'unsupported-deeplink';
      href: string;
      message: string;
    };

export type ActionableClipLink = Extract<ResolvedClipLink, { kind: 'external' | 'in-app' }>;

export type ClipLinkOpenResult = { ok: true } | { ok: false; error: string };

export interface OpenResolvedClipLinkActions {
  gatewayUrl?: string;
  pushRoute: (href: Href) => void;
  openExternal: (href: string) => Promise<unknown>;
  workspaceKey?: string | null;
  authorityEpoch?: number | string | null;
}

function unsupported(href: string): ResolvedClipLink {
  return {
    kind: 'unsupported-deeplink',
    href,
    message: UNSUPPORTED_FARMSLOT_LINK_MESSAGE,
  };
}

function inAppRoute(href: string, route: Href, subtitle: string): ResolvedClipLink {
  return {
    kind: 'in-app',
    href,
    target: { kind: 'route', route },
    label: 'Open in app',
    subtitle,
  };
}

function safeId(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_ID.test(trimmed) ? trimmed : undefined;
}

function safeRecipeRun(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return isRecipeRunViewId(trimmed) ? trimmed : undefined;
}

function safeDigest(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_DIGEST.test(trimmed) ? trimmed : undefined;
}

function safeRelativeArtifactPath(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    CONTROL_CHARS.test(trimmed) ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.split('/').includes('..')
  ) {
    return undefined;
  }
  return trimmed;
}

function decodeSegments(rawSegments: readonly string[]): string[] | undefined {
  const decoded: string[] = [];
  for (const segment of rawSegments) {
    if (!segment) return undefined;
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (
      !value ||
      value === '.' ||
      value === '..' ||
      value.includes('/') ||
      value.includes('\\') ||
      CONTROL_CHARS.test(value)
    ) {
      return undefined;
    }
    decoded.push(value);
  }
  return decoded;
}

function isRunWorkspaceTab(value: string): value is RunWorkspaceTabName {
  return (
    value === 'timeline' ||
    value === 'evidence' ||
    value === 'files' ||
    value === 'diff' ||
    value === 'gate'
  );
}

function isSlotWorkspaceTab(value: string): value is SlotWorkspaceTabName {
  return value === 'slot' || value === 'terminal' || value === 'diff';
}

function runTabPathname(
  rawTab: string | null,
): (typeof RUN_WORKSPACE_PATHNAMES)[RunWorkspaceTabName] {
  const normalized = rawTab?.trim().toLowerCase();
  if (normalized && isRunWorkspaceTab(normalized)) {
    return RUN_WORKSPACE_PATHNAMES[normalized];
  }
  return RUN_WORKSPACE_PATHNAMES.evidence;
}

function firstNonEmptyParam(params: URLSearchParams, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = params.get(key)?.trim();
    if (value) return value;
  }
  return undefined;
}

/** What else a recipe link selects. Companion does not show it, but a link shared from there keeps it. */
function copyRecipeSelectors(params: URLSearchParams, result: Record<string, string>): void {
  for (const key of [
    'recipeDependency',
    'recipeNode',
    'recipeViewer',
    'recipeViewerMode',
    'recipeViewerPair',
  ]) {
    const value = params.get(key);
    if (value && value.length <= 512 && !CONTROL_CHARS.test(value)) result[key] = value;
  }
}

function safeRunParams(runId: string, params: URLSearchParams): Record<string, string> | undefined {
  const result: Record<string, string> = { runId };
  const rawRecipeRun = firstNonEmptyParam(params, ['recipeRun']);
  if (rawRecipeRun) {
    const recipeRun = safeRecipeRun(rawRecipeRun);
    if (!recipeRun) return undefined;
    result.recipeRun = recipeRun;
  }
  const rawArtifact = firstNonEmptyParam(params, ['artifact', 'recipeArtifact']);
  if (rawArtifact) {
    const artifact = safeRelativeArtifactPath(rawArtifact);
    if (!artifact) return undefined;
    result.artifact = artifact;
  }
  copyRecipeSelectors(params, result);
  // Translate Command Center historical snapshot pins (`snapshotDecision` / `snapshotBundle`)
  // into Companion's explicit pin params; reject malformed pins rather than showing live evidence.
  const rawEvidenceDecision = firstNonEmptyParam(params, [
    'evidenceDecision',
    'snapshotDecision',
    'reviewDecision',
  ]);
  if (rawEvidenceDecision) {
    const evidenceDecision = safeId(rawEvidenceDecision);
    if (!evidenceDecision) return undefined;
    result.evidenceDecision = evidenceDecision;
  }
  const rawBundleDigest = firstNonEmptyParam(params, ['bundleDigest', 'snapshotBundle']);
  if (rawBundleDigest) {
    const bundleDigest = safeDigest(rawBundleDigest);
    if (!bundleDigest) return undefined;
    result.bundleDigest = bundleDigest;
  }
  const rawDecisionId = firstNonEmptyParam(params, ['decisionId', 'gate']);
  if (rawDecisionId) {
    const decisionId = safeId(rawDecisionId);
    if (!decisionId) return undefined;
    result.decisionId = decisionId;
  }
  return result;
}

function safeSlotParams(
  slotId: string,
  params: URLSearchParams,
): Record<string, string> | undefined {
  const result: Record<string, string> = { slotId };
  const rawRunId = firstNonEmptyParam(params, ['runId']);
  if (rawRunId) {
    const runId = safeId(rawRunId);
    if (!runId) return undefined;
    result.runId = runId;
  }
  const rawRecipeRun = firstNonEmptyParam(params, ['recipeRun']);
  if (rawRecipeRun) {
    const recipeRun = safeRecipeRun(rawRecipeRun);
    if (!recipeRun) return undefined;
    result.recipeRun = recipeRun;
  }
  // Command Center's slot recipe viewer writes `recipeArtifact`; Companion reads `artifact`.
  const rawArtifact = firstNonEmptyParam(params, ['artifact', 'recipeArtifact']);
  if (rawArtifact) {
    const artifact = safeRelativeArtifactPath(rawArtifact);
    if (!artifact) return undefined;
    result.artifact = artifact;
  }
  copyRecipeSelectors(params, result);
  return result;
}

/**
 * Bounds draft text cheaply during render without running credential regexes over arbitrary
 * 64 KiB clip payloads; full redaction and 600-char capping run on tap in `openResolvedClipLink`.
 */
function boundDraftInput(raw: string | null): string | undefined | 'invalid' {
  if (raw === null) return undefined;
  if (NON_TEXT_CONTROL_CHARS.test(raw)) return 'invalid';
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_CLIP_DRAFT_INPUT_LENGTH);
}

function resolveCopilotLink(href: string, params: URLSearchParams): ResolvedClipLink {
  const draft = boundDraftInput(params.get('draft') ?? params.get('prompt'));
  if (draft === 'invalid') return unsupported(href);
  if (draft) {
    return {
      kind: 'in-app',
      href,
      target: { kind: 'copilot-draft', draft },
      label: 'Open in app',
      subtitle: 'Farmslot · Co-Pilot draft',
    };
  }
  return inAppRoute(href, '/(tabs)/copilot', 'Farmslot · Co-Pilot');
}

function resolveNativeLink(href: string, params: URLSearchParams): ResolvedClipLink {
  const nativeParams: Record<string, string> = {};
  for (const key of [
    'sessionId',
    'executionNodeId',
    'runId',
    'contextId',
    'leaseId',
    'generation',
    'prefillRunner',
  ] as const) {
    const value = safeId(params.get(key));
    if (value) nativeParams[key] = value;
  }
  const prefillModel = params.get('prefillModel')?.trim();
  if (prefillModel && SAFE_MODEL.test(prefillModel)) nativeParams.prefillModel = prefillModel;
  // The registered Live Plan view state survives a copied link (only the non-default value).
  if (LIVE_PLAN_PANEL_FIELD.read(params) === 'open') nativeParams.livePlan = 'open';
  const workPanel = WORK_PANEL_FIELD.read(params);
  if (workPanel !== 'closed') nativeParams.workPanel = workPanel;
  const prefillCwd = params.get('prefillCwd')?.trim();
  if (prefillCwd && prefillCwd.length <= MAX_CWD_LENGTH && !CONTROL_CHARS.test(prefillCwd)) {
    nativeParams.prefillCwd = prefillCwd;
  }
  const draft = boundDraftInput(params.get('draft') ?? params.get('prompt'));
  if (draft === 'invalid') return unsupported(href);
  const route: Href =
    Object.keys(nativeParams).length > 0
      ? { pathname: '/native', params: nativeParams }
      : '/native';
  if (draft) {
    const subtitle = nativeParams.sessionId
      ? `Farmslot · Session ${nativeParams.sessionId}`
      : 'Farmslot · Conversation draft';
    return {
      kind: 'in-app',
      href,
      target: {
        kind: 'native-draft',
        route,
        draft,
        ...(nativeParams.sessionId ? { sessionId: nativeParams.sessionId } : {}),
      },
      label: 'Open in app',
      subtitle,
    };
  }
  const subtitle = nativeParams.sessionId
    ? `Farmslot · Session ${nativeParams.sessionId}`
    : 'Farmslot · Conversations';
  return inAppRoute(href, route, subtitle);
}

function resolveRunLink(
  href: string,
  rawRunId: string | null,
  params: URLSearchParams,
  isHashView: boolean,
): ResolvedClipLink {
  const runId = safeId(rawRunId);
  const routeParams = runId && safeRunParams(runId, params);
  if (!runId || !routeParams) return unsupported(href);
  const file = isHashView && sharedEvidenceRoute(runId, params);
  if (file) return inAppRoute(href, file, `Farmslot · Evidence ${runId}`);
  const pathname = runTabPathname(
    params.get('panel') ?? params.get('tab') ?? params.get('packageTab'),
  );
  return inAppRoute(href, { pathname, params: routeParams }, `Farmslot · Run ${runId}`);
}

function resolveRunListLink(
  href: string,
  params: URLSearchParams,
  isHashView: boolean,
): ResolvedClipLink {
  if (params.has('run')) return resolveRunLink(href, params.get('run'), params, isHashView);
  return inAppRoute(href, sharedListRoute('runs', params, isHashView), 'Farmslot · Runs');
}

function resolveFarmslotRoute(
  segments: readonly string[],
  params: URLSearchParams,
  href: string,
  isHashView: boolean,
): ResolvedClipLink {
  if (segments.length === 0) return unsupported(href);
  const name = segments[0].toLowerCase();
  const head = isHashView && name === 'sessions' ? 'terminal' : name;

  if (head === 'slot') {
    const isWorkspaceSuffix =
      isHashView && segments.length === 3 && segments[2].toLowerCase() === 'workspace';
    if (segments.length !== 2 && !isWorkspaceSuffix) return unsupported(href);
    const slotId = safeId(segments[1]);
    if (!slotId) return unsupported(href);
    const recipe = isHashView ? slotRecipeRunLink(slotId, params) : undefined;
    if (recipe) return resolveRunLink(href, recipe.runId, recipe.params, true);
    const routeParams = safeSlotParams(slotId, params);
    if (!routeParams) return unsupported(href);
    const subtitle = routeParams.runId
      ? `Farmslot · Slot ${slotId} · Run ${routeParams.runId}`
      : `Farmslot · Slot ${slotId}`;
    return inAppRoute(
      href,
      { pathname: SLOT_WORKSPACE_PATHNAMES.slot, params: routeParams },
      subtitle,
    );
  }

  if (head === 'run') {
    const isWorkspaceSuffix =
      isHashView && segments.length === 3 && segments[2].toLowerCase() === 'workspace';
    if (segments.length !== 2 && !isWorkspaceSuffix) return unsupported(href);
    return resolveRunLink(href, segments[1], params, isHashView);
  }

  if (head === 'workspace' && !isHashView && segments.length === 4) {
    const scope = segments[1].toLowerCase();
    const entityId = safeId(segments[2]);
    const tab = segments[3].toLowerCase();
    if (!entityId) return unsupported(href);
    if (scope === 'run' && isRunWorkspaceTab(tab)) {
      const routeParams = safeRunParams(entityId, params);
      if (!routeParams) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: RUN_WORKSPACE_PATHNAMES[tab], params: routeParams },
        `Farmslot · Run ${entityId}`,
      );
    }
    if (scope === 'slot' && isSlotWorkspaceTab(tab)) {
      const routeParams = safeSlotParams(entityId, params);
      if (!routeParams) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: SLOT_WORKSPACE_PATHNAMES[tab], params: routeParams },
        `Farmslot · Slot ${entityId}`,
      );
    }
    return unsupported(href);
  }

  if (head === 'terminal') {
    if (segments.length === 1) {
      if (isHashView && isRunInventoryView(params)) return resolveRunListLink(href, params, true);
      const worker = params.get('worker');
      if (worker && worker.length <= MAX_WORKER_REF_LENGTH && !CONTROL_CHARS.test(worker)) {
        return inAppRoute(
          href,
          { pathname: '/terminal/worker', params: { workerRef: encodeURIComponent(worker) } },
          'Farmslot · Worker terminal',
        );
      }
      const rawRunId = firstNonEmptyParam(params, ['runId', 'run']);
      const rawContextId = firstNonEmptyParam(params, ['contextId']);
      if (rawRunId || rawContextId) {
        const runId = rawRunId ? safeId(rawRunId) : undefined;
        const contextId = rawContextId ? safeId(rawContextId) : undefined;
        if ((rawRunId && !runId) || (rawContextId && !contextId) || !runId) {
          return unsupported(href);
        }
        const routeParams: Record<string, string> = { runId };
        if (contextId) routeParams.contextId = contextId;
        return inAppRoute(
          href,
          { pathname: '/terminal/worker', params: routeParams },
          `Farmslot · Terminal ${runId}`,
        );
      }
      return inAppRoute(
        href,
        sharedListRoute('terminal', params, isHashView),
        'Farmslot · Sessions',
      );
    }
    if (segments.length === 2 && segments[1].toLowerCase() === 'worker') {
      const workerRef = params.get('workerRef');
      const worker = params.get('worker');
      const encoded =
        workerRef && workerRef.length <= MAX_WORKER_REF_LENGTH && !CONTROL_CHARS.test(workerRef)
          ? workerRef
          : worker && worker.length <= MAX_WORKER_REF_LENGTH && !CONTROL_CHARS.test(worker)
            ? encodeURIComponent(worker)
            : undefined;
      if (encoded) {
        return inAppRoute(
          href,
          { pathname: '/terminal/worker', params: { workerRef: encoded } },
          'Farmslot · Worker terminal',
        );
      }
      const rawRunId = firstNonEmptyParam(params, ['runId', 'run']);
      const rawContextId = firstNonEmptyParam(params, ['contextId']);
      if (rawRunId || rawContextId) {
        const runId = rawRunId ? safeId(rawRunId) : undefined;
        const contextId = rawContextId ? safeId(rawContextId) : undefined;
        if ((rawRunId && !runId) || (rawContextId && !contextId) || !runId) {
          return unsupported(href);
        }
        const routeParams: Record<string, string> = { runId };
        if (contextId) routeParams.contextId = contextId;
        return inAppRoute(
          href,
          { pathname: '/terminal/worker', params: routeParams },
          `Farmslot · Terminal ${runId}`,
        );
      }
      return unsupported(href);
    }
    if (segments.length === 2) {
      const slotId = safeId(segments[1]);
      if (!slotId) return unsupported(href);
      const routeParams = safeSlotParams(slotId, params);
      if (!routeParams) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: SLOT_WORKSPACE_PATHNAMES.terminal, params: routeParams },
        `Farmslot · Terminal ${slotId}`,
      );
    }
    return unsupported(href);
  }

  if (head === 'copilot' && segments.length === 1) {
    return resolveCopilotLink(href, params);
  }

  if (head === 'native' && segments.length === 1) {
    return resolveNativeLink(href, params);
  }

  if ((head === 'pair' || head === 'connection') && !isHashView && segments.length === 1) {
    // `/pair` always prompts the operator to confirm addresses and replacement before exchanging
    // any single-use pairing code; `drop.list` is admin-only and in-memory on the gateway.
    const payload = params.get('payload');
    if (payload !== null) {
      if (!payload || payload.length > MAX_PAIRING_PAYLOAD_LENGTH || CONTROL_CHARS.test(payload)) {
        return unsupported(href);
      }
      return inAppRoute(href, { pathname: '/pair', params: { payload } }, 'Farmslot · Pair device');
    }
    return inAppRoute(href, '/connection', 'Farmslot · Connection');
  }

  if (head === 'decision' && segments.length === 2) {
    const id = safeId(segments[1]);
    if (!id) return unsupported(href);
    const runId = safeId(params.get('runId'));
    return inAppRoute(
      href,
      { pathname: '/decision/[id]', params: runId ? { id, runId } : { id } },
      `Farmslot · Decision ${id}`,
    );
  }

  if (head === 'gate-review' && !isHashView && segments.length === 2) {
    const decisionId = safeId(segments[1]);
    if (!decisionId) return unsupported(href);
    const routeParams: Record<string, string> = { decisionId };
    const runId = safeId(params.get('runId'));
    if (runId) routeParams.runId = runId;
    const ac = safeId(params.get('ac'));
    if (ac) routeParams.ac = ac;
    return inAppRoute(
      href,
      { pathname: '/gate-review/[decisionId]', params: routeParams },
      `Farmslot · Gate review ${decisionId}`,
    );
  }

  if (head === 'family' && segments.length === 2) {
    const familyId = safeId(segments[1]);
    if (!familyId) return unsupported(href);
    const routeParams: Record<string, string> = { familyId };
    const runId = safeId(params.get('runId') ?? params.get('run'));
    if (runId) routeParams.runId = runId;
    const evidence = safeId(params.get('evidence'));
    if (evidence) routeParams.evidence = evidence;
    return inAppRoute(
      href,
      { pathname: '/family/[familyId]', params: routeParams },
      `Farmslot · Family ${familyId}`,
    );
  }

  if ((head === 'inbox' || head === 'decisions') && segments.length === 1) {
    const gate = params.get('gate');
    if (gate !== null) {
      const id = safeId(gate);
      if (!id) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: '/decision/[id]', params: { id } },
        `Farmslot · Decision ${id}`,
      );
    }
    return inAppRoute(href, '/(tabs)/inbox', 'Farmslot · Inbox');
  }

  if (head === 'runs' && segments.length === 1) {
    return resolveRunListLink(href, params, isHashView);
  }
  const screen = segments.length === 1 ? PLAIN_SCREENS.get(head) : undefined;
  if (screen) return inAppRoute(href, screen.route, `Farmslot · ${screen.name}`);
  if (head === 'prs' && segments.length === 1) {
    const rawPr = firstNonEmptyParam(params, ['pr']);
    const rawRepo = firstNonEmptyParam(params, ['repo']);
    if (rawPr || rawRepo) {
      if (rawPr && !SAFE_PR_NUMBER.test(rawPr)) return unsupported(href);
      if (rawRepo && !SAFE_REPO.test(rawRepo)) return unsupported(href);
      const routeParams: Record<string, string> = {};
      if (rawPr) routeParams.pr = rawPr;
      if (rawRepo) routeParams.repo = rawRepo;
      const subtitle = rawPr ? `Farmslot · PR #${rawPr}` : `Farmslot · PRs ${rawRepo}`;
      return inAppRoute(href, { pathname: '/(tabs)/prs', params: routeParams }, subtitle);
    }
    return inAppRoute(href, '/(tabs)/prs', 'Farmslot · PRs');
  }
  if (head === 'workers' && segments.length === 1) {
    return inAppRoute(href, sharedListRoute('workers', params, false), 'Farmslot · Sessions');
  }
  if (head === 'settings' && !isHashView && segments.length === 1) {
    return inAppRoute(href, '/(tabs)/settings', 'Farmslot · Settings');
  }
  if (head === 'advanced' && !isHashView && segments.length === 1) {
    return inAppRoute(href, '/(tabs)/advanced', 'Farmslot · Advanced');
  }
  if ((head === 'drops' || head === 'clips' || head === 'clipboard') && segments.length === 1) {
    return inAppRoute(href, '/drops', 'Farmslot · Drops');
  }
  if ((head === 'drops' || head === 'clips') && segments.length === 2) {
    const slugOrId = safeId(segments[1]);
    if (!slugOrId) return unsupported(href);
    return inAppRoute(
      href,
      { pathname: '/drops', params: { drop: slugOrId } },
      `Farmslot · Drop ${slugOrId}`,
    );
  }
  if (head === 'pr-automation' && !isHashView && segments.length === 1) {
    const routeParams: Record<string, string> = {};
    for (const key of ['notificationId', 'monitorId', 'attentionId'] as const) {
      const raw = firstNonEmptyParam(params, [key]);
      if (raw) {
        const value = safeId(raw);
        if (!value) return unsupported(href);
        routeParams[key] = value;
      }
    }
    const route: Href =
      Object.keys(routeParams).length > 0
        ? { pathname: '/pr-automation', params: routeParams }
        : '/pr-automation';
    return inAppRoute(href, route, 'Farmslot · PR monitoring');
  }

  if (head === 'backlog') {
    if (segments.length === 1) {
      if (isHashView && params.has('item')) {
        const id = safeId(params.get('item'));
        if (!id) return unsupported(href);
        if (params.get('mode') === 'edit') {
          return inAppRoute(
            href,
            { pathname: '/backlog/edit/[id]', params: { id } },
            `Farmslot · Backlog ${id}`,
          );
        }
        return inAppRoute(
          href,
          { pathname: '/backlog/[id]', params: { id } },
          `Farmslot · Backlog ${id}`,
        );
      }
      if (isHashView && params.get('create') === '1') {
        return inAppRoute(href, '/backlog/create', 'Farmslot · New backlog item');
      }
      return inAppRoute(href, '/(tabs)/backlog', 'Farmslot · Backlog');
    }
    if (!isHashView && segments.length === 2 && segments[1].toLowerCase() === 'create') {
      return inAppRoute(href, '/backlog/create', 'Farmslot · New backlog item');
    }
    if (!isHashView && segments.length === 2) {
      const id = safeId(segments[1]);
      if (!id) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: '/backlog/[id]', params: { id } },
        `Farmslot · Backlog ${id}`,
      );
    }
    if (!isHashView && segments.length === 3 && segments[1].toLowerCase() === 'edit') {
      const id = safeId(segments[2]);
      if (!id) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: '/backlog/edit/[id]', params: { id } },
        `Farmslot · Backlog ${id}`,
      );
    }
    return unsupported(href);
  }

  if (head === 'roadmap') {
    if (segments.length === 1) {
      if (isHashView && params.has('item')) {
        const id = safeId(params.get('item'));
        if (!id) return unsupported(href);
        return inAppRoute(
          href,
          { pathname: '/roadmap/[id]', params: { id } },
          `Farmslot · Roadmap ${id}`,
        );
      }
      return inAppRoute(href, '/(tabs)/roadmap', 'Farmslot · Roadmap');
    }
    if (!isHashView && segments.length === 2) {
      const id = safeId(segments[1]);
      if (!id) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: '/roadmap/[id]', params: { id } },
        `Farmslot · Roadmap ${id}`,
      );
    }
    return unsupported(href);
  }

  if (!isHashView && head === 'evidence' && segments.length === 2) {
    const runId = safeId(segments[1]);
    if (!runId) return unsupported(href);
    const routeParams: Record<string, string> = { runId };
    const rawEvidence = firstNonEmptyParam(params, ['evidence']);
    if (rawEvidence) {
      const evidence = safeRelativeArtifactPath(rawEvidence);
      if (!evidence) return unsupported(href);
      routeParams.evidence = evidence;
    }
    const rawAc = firstNonEmptyParam(params, ['ac']);
    if (rawAc) {
      const ac = safeId(rawAc);
      if (!ac) return unsupported(href);
      routeParams.ac = ac;
    }
    const rawRecipeRun = firstNonEmptyParam(params, ['recipeRun']);
    if (rawRecipeRun) {
      const recipeRun = safeRecipeRun(rawRecipeRun);
      if (!recipeRun) return unsupported(href);
      routeParams.recipeRun = recipeRun;
    }
    const rawEvidenceDecision = firstNonEmptyParam(params, [
      'evidenceDecision',
      'snapshotDecision',
    ]);
    if (rawEvidenceDecision) {
      const evidenceDecision = safeId(rawEvidenceDecision);
      if (!evidenceDecision) return unsupported(href);
      routeParams.evidenceDecision = evidenceDecision;
    }
    const rawEvidenceExecution = firstNonEmptyParam(params, ['evidenceExecution']);
    if (rawEvidenceExecution) {
      const evidenceExecution = safeId(rawEvidenceExecution);
      if (!evidenceExecution) return unsupported(href);
      routeParams.evidenceExecution = evidenceExecution;
    }
    const rawBundleDigest = firstNonEmptyParam(params, ['bundleDigest', 'snapshotBundle']);
    if (rawBundleDigest) {
      const bundleDigest = safeDigest(rawBundleDigest);
      if (!bundleDigest) return unsupported(href);
      routeParams.bundleDigest = bundleDigest;
    }
    return inAppRoute(
      href,
      { pathname: '/evidence/[runId]', params: routeParams },
      `Farmslot · Evidence ${runId}`,
    );
  }

  if (!isHashView && head === 'artifacts' && segments.length === 2) {
    const runId = safeId(segments[1]);
    if (!runId) return unsupported(href);
    return inAppRoute(
      href,
      { pathname: '/artifacts/[runId]', params: { runId } },
      `Farmslot · Artifacts ${runId}`,
    );
  }

  if (!isHashView && head === 'visual-review' && segments.length === 2) {
    const runId = safeId(segments[1]);
    if (!runId) return unsupported(href);
    return inAppRoute(
      href,
      { pathname: '/visual-review/[runId]', params: { runId } },
      `Farmslot · Visual review ${runId}`,
    );
  }

  if (!isHashView && head === 'diff') {
    if (segments.length === 2) {
      const runId = safeId(segments[1]);
      if (!runId) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: '/diff/[runId]', params: { runId } },
        `Farmslot · Diff ${runId}`,
      );
    }
    if (segments.length === 3 && segments[1].toLowerCase() === 'slot') {
      const slotId = safeId(segments[2]);
      if (!slotId) return unsupported(href);
      return inAppRoute(
        href,
        { pathname: '/diff/slot/[slotId]', params: { slotId } },
        `Farmslot · Diff ${slotId}`,
      );
    }
  }

  return unsupported(href);
}

function resolveFarmslotDeepLink(url: URL): ResolvedClipLink {
  const href = url.href;
  const trimmedLeading = url.pathname.startsWith('/') ? url.pathname.slice(1) : url.pathname;
  const rawPath = trimmedLeading.endsWith('/') ? trimmedLeading.slice(0, -1) : trimmedLeading;
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('//')) {
    return unsupported(href);
  }
  const rawSegments = [
    ...(url.hostname ? [url.hostname] : []),
    ...(rawPath ? rawPath.split('/') : []),
  ];
  const segments = decodeSegments(rawSegments);
  if (!segments || segments.length === 0) return unsupported(href);

  if (segments.length === 1 && segments[0].toLowerCase() === 'view') {
    if (url.search || !url.hash.startsWith('#') || url.hash.slice(1).includes('#')) {
      return unsupported(href);
    }
    const hashBody = url.hash.slice(1);
    if (!hashBody || /[\s\\\u0000-\u001f]/.test(hashBody)) return unsupported(href);
    try {
      decodeURIComponent(hashBody);
    } catch {
      return unsupported(href);
    }
    const [hashPath, ...hashQueryParts] = hashBody.split('?');
    if (
      !hashPath ||
      hashPath.startsWith('/') ||
      hashPath.endsWith('/') ||
      hashPath.includes('//') ||
      hashQueryParts.length > 1
    ) {
      return unsupported(href);
    }
    const hashSegments = decodeSegments(hashPath.split('/'));
    if (!hashSegments || hashSegments.length === 0) return unsupported(href);
    const hashParams = new URLSearchParams(hashQueryParts[0] ?? '');
    return resolveFarmslotRoute(hashSegments, hashParams, href, true);
  }

  if (url.hash) return unsupported(href);
  return resolveFarmslotRoute(segments, url.searchParams, href, false);
}

export { extractDropKeyFromUrl };

export function dropRoute(href: string, gatewayUrl?: string | null) {
  const drop = extractDropKeyFromUrl(href, gatewayUrl ?? null);
  return drop ? { pathname: '/drops' as const, params: { drop } } : undefined;
}

/**
 * Purely resolves a validated drop URL into an explicit external web action, an in-app
 * Companion route/draft target, or an explicit unsupported Farmslot link fallback.
 */
export function resolveClipLink(
  text: string,
  gatewayUrl?: string | null,
): ResolvedClipLink | undefined {
  const route = dropRoute(text, gatewayUrl);
  if (route) return inAppRoute(text.trim(), route, `Farmslot · Drop ${route.params.drop}`);
  const target = dropLinkTarget(text);
  if (!target) return undefined;
  if (target.kind === 'web') {
    return {
      kind: 'external',
      href: target.url.href,
      host: target.url.host,
      label: 'Open',
      subtitle: target.url.host,
    };
  }
  return resolveFarmslotDeepLink(target.url);
}

/** Returns only directly openable web or supported in-app clip links. */
export function resolveActionableClipLink(text: string): ActionableClipLink | undefined {
  const resolved = resolveClipLink(text);
  if (!resolved || resolved.kind === 'unsupported-deeplink') return undefined;
  return resolved;
}

/**
 * Executes an already-validated clip link safely: external web links open via `openExternal`,
 * in-app links push an explicit Expo Router target (pre-filling Co-Pilot/native drafts via
 * scoped in-memory handoffs without auto-sending), and unsupported/non-link inputs fail
 * cleanly with user-facing guidance.
 */
export async function openResolvedClipLink(
  text: string,
  actions: OpenResolvedClipLinkActions,
): Promise<ClipLinkOpenResult> {
  const resolved = resolveClipLink(text, actions.gatewayUrl);
  if (!resolved) return { ok: false, error: NOT_A_WEB_LINK_MESSAGE };
  if (resolved.kind === 'unsupported-deeplink') return { ok: false, error: resolved.message };
  if (resolved.kind === 'in-app') {
    if (resolved.target.kind === 'copilot-draft') {
      const sanitized = capCompanionDraft(resolved.target.draft);
      actions.pushRoute(
        sanitized ? copilotHandoffRoute(sanitized, actions.workspaceKey) : '/(tabs)/copilot',
      );
    } else if (resolved.target.kind === 'native-draft') {
      const sanitized = capCompanionDraft(resolved.target.draft);
      if (sanitized) {
        queueNativeConversationDraft(sanitized, String(actions.authorityEpoch ?? ''), {
          preserveExisting: true,
          ...(resolved.target.sessionId ? { sessionId: resolved.target.sessionId } : {}),
        });
      }
      actions.pushRoute(resolved.target.route);
    } else {
      actions.pushRoute(resolved.target.route);
    }
    return { ok: true };
  }
  try {
    await actions.openExternal(resolved.href);
    return { ok: true };
  } catch (reason: unknown) {
    return {
      ok: false,
      error: `Could not open link: ${reason instanceof Error ? reason.message : String(reason)}`,
    };
  }
}
export const resolveDropLink = resolveClipLink;
export const resolveActionableDropLink = resolveActionableClipLink;
export const openResolvedDropLink = openResolvedClipLink;
