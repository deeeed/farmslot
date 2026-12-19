// ADR-080 Part A: Native-chat, Lead, Co-Pilot, and tmux terminal projection helpers.
import {
  nativeSessionPrKey,
  type NativeSessionTaskProgress,
  nativeSessionTicketKey,
  type SessionTmuxLink,
  type TmuxWorkerSummary,
  visibleSessionTmuxLinks,
  WORKBENCH_ROW_PR_PREVIEW_MAX,
  type WorkbenchAttention,
  type WorkbenchExecutionRef,
  type WorkbenchExecutionState,
  type WorkbenchPrPreview,
  type WorkbenchRecord,
  type WorkbenchRowArchetype,
  type WorkbenchRowKey,
} from '@farmslot/protocol';

import type { SessionLinksRecord } from '../native-control/session-links-store.js';

import {
  clampWorkbenchText,
  EMPTY_WORKBENCH_LINKS,
  redactForeignWorkbenchRecord,
} from './projection-runs.js';
import {
  isForeignPrincipal,
  type WorkbenchPrincipalScope,
  type WorkbenchProjectedItem,
  type WorkbenchProjectionInputs,
  type WorkbenchSearchMetadata,
} from './types.js';

function nativeExecutionState(state: string | undefined): WorkbenchExecutionState {
  if (state === 'running' || state === 'active') return 'active';
  if (state === 'starting') return 'starting';
  if (state === 'idle' || state === 'waiting') return 'idle';
  if (state === 'failed') return 'failed';
  if (state === 'closed' || state === 'closing') return 'closed';
  return 'unknown';
}

function collectNativePrs(
  workLinks: SessionLinksRecord['workLinks'] | undefined,
  prCiByKey: ReadonlyMap<string, WorkbenchPrPreview['ci']>,
): {
  prs: WorkbenchPrPreview[];
  searchPrs: WorkbenchSearchMetadata['prs'];
  failingChecks: number;
} {
  const prs: WorkbenchPrPreview[] = [];
  const searchPrs: WorkbenchSearchMetadata['prs'] = [];
  let failingChecks = 0;
  for (const pr of workLinks?.prs ?? []) {
    const ci = prCiByKey.get(nativeSessionPrKey(pr));
    if (ci === 'fail') failingChecks += 1;
    searchPrs.push({ host: pr.host.toLowerCase(), repo: pr.repo.toLowerCase(), number: pr.number });
    if (prs.length < WORKBENCH_ROW_PR_PREVIEW_MAX) {
      prs.push({ repo: pr.repo, number: pr.number, ...(ci ? { ci } : {}) });
    }
  }
  return { prs, searchPrs, failingChecks };
}

function buildNativeAttention(
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
  linkRecord: SessionLinksRecord | undefined,
  executionNodeId: string,
  sessionId: string,
  scope: WorkbenchPrincipalScope,
): WorkbenchAttention | undefined {
  if (!live?.pendingRequestSince && live?.state !== 'waiting') return undefined;
  return {
    reason: 'pending-request',
    since: live.pendingRequestSince ?? linkRecord?.updatedAt ?? new Date(0).toISOString(),
    ...(scope.callerAuthorized && live.generation && live.pendingRequestId
      ? {
          action: {
            kind: 'native-request',
            executionNodeId,
            sessionId,
            generation: live.generation,
            requestId: live.pendingRequestId,
          },
        }
      : {}),
  };
}

function buildNativeSearchMeta(
  foreign: boolean,
  execState: WorkbenchExecutionState,
  workLinks: SessionLinksRecord['workLinks'] | undefined,
  hierarchy: SessionLinksRecord['hierarchy'] | undefined,
  linkRecord: SessionLinksRecord | undefined,
  searchPrs: WorkbenchSearchMetadata['prs'],
): WorkbenchSearchMetadata {
  const stateBucket = execState === 'closed' ? 'closed' : 'active';
  if (foreign) {
    return {
      prs: [],
      tickets: [],
      runIds: [],
      dropIds: [],
      stateBucket,
      claimIds: [],
      leaseRoles: [],
    };
  }
  return {
    project: workLinks?.project,
    repo: workLinks?.repo?.toLowerCase(),
    branch: workLinks?.branch,
    laneLabel: hierarchy?.laneLabel,
    openingPrompt: linkRecord?.openingPromptSnippet,
    parentSessionId: hierarchy?.parentSessionId,
    prs: searchPrs,
    tickets: (workLinks?.tickets ?? []).map((ticket) => nativeSessionTicketKey(ticket)),
    runIds: workLinks?.runIds ?? [],
    dropIds: workLinks?.dropIds ?? [],
    stateBucket,
    claimIds: [],
    leaseRoles: [],
  };
}

function buildNativeWorkspace(
  workLinks: SessionLinksRecord['workLinks'] | undefined,
): WorkbenchRecord['workspace'] {
  if (!workLinks?.project && !workLinks?.repo && !workLinks?.branch) return undefined;
  return {
    ...(workLinks.project ? { project: workLinks.project } : {}),
    ...(workLinks.repo ? { repo: workLinks.repo } : {}),
    ...(workLinks.branch ? { branch: clampWorkbenchText(workLinks.branch, 96) } : {}),
  };
}

function buildNativeRoles(
  isCopilot: boolean,
  workGraphId: string | undefined,
  afkEnvelopeId: string | undefined,
): WorkbenchRecord['roles'] {
  const roles: WorkbenchRecord['roles'] = {};
  if (isCopilot) roles.copilot = true;
  if (workGraphId) {
    roles.lead = {
      childCount: 0,
      descendantAttention: 0,
      workGraphId,
      ...(afkEnvelopeId ? { afkEnvelopeId } : {}),
    };
  }
  return roles;
}

function buildNativeCurrent(
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
  linkRecord: SessionLinksRecord | undefined,
  executionNodeId: string,
  sessionId: string,
  execState: WorkbenchExecutionState,
): WorkbenchExecutionRef | undefined {
  if (!live && linkRecord?.state !== 'active') return undefined;
  return {
    transport: 'native',
    executionNodeId,
    sessionId,
    ...(live?.generation ? { generation: live.generation } : {}),
    state: execState,
  };
}

function buildNativeTitle(
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
  linkRecord: SessionLinksRecord | undefined,
  hierarchy: SessionLinksRecord['hierarchy'] | undefined,
  isCopilot: boolean,
  sessionId: string,
): string {
  const raw =
    live?.name ||
    linkRecord?.title ||
    hierarchy?.laneLabel ||
    linkRecord?.openingPromptSnippet ||
    (isCopilot ? 'Co-Pilot' : `Chat ${sessionId.slice(0, 8)}`);
  return clampWorkbenchText(raw);
}

function buildNativeLinksSummary(
  prs: WorkbenchPrPreview[],
  workLinks: SessionLinksRecord['workLinks'] | undefined,
): WorkbenchRecord['links'] {
  return {
    prs,
    prCount: workLinks?.prs.length ?? 0,
    ticketCount: workLinks?.tickets.length ?? 0,
    runCount: workLinks?.runIds.length ?? 0,
    dropCount: workLinks?.dropIds.length ?? 0,
  };
}

function resolveNativeParentKey(
  hierarchy: SessionLinksRecord['hierarchy'] | undefined,
): WorkbenchRowKey | undefined {
  if (!hierarchy) return undefined;
  return `native:${hierarchy.parentExecutionNodeId ?? 'local'}/${hierarchy.parentSessionId}`;
}

/** The chat's checklist progress; which generation has it is a detail of the inspector. */
function taskLayer({
  boundGeneration: _boundGeneration,
  ...progress
}: NativeSessionTaskProgress): WorkbenchRecord['layers']['task'] {
  return progress;
}

export function buildNativeItem(
  linkRecord: SessionLinksRecord | undefined,
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
  isCopilot: boolean,
  revision: string,
  prCiByKey: ReadonlyMap<string, WorkbenchPrPreview['ci']>,
  workGraphInfo: { workGraphId: string; afkEnvelopeId?: string } | undefined,
  scope: WorkbenchPrincipalScope,
  autoTmuxLinks: readonly SessionTmuxLink[] = [],
): WorkbenchProjectedItem {
  const executionNodeId = live?.executionNodeId ?? linkRecord?.executionNodeId ?? 'local';
  const sessionId = live?.id ?? linkRecord!.sessionId;
  const key: WorkbenchRowKey = `native:${executionNodeId}/${sessionId}`;
  const ownerPrincipalId = live?.ownerPrincipalId ?? linkRecord?.ownerPrincipalId;
  const foreign = isForeignPrincipal(ownerPrincipalId, scope);
  const workLinks = linkRecord?.workLinks ?? live?.workLinks;
  const hierarchy = linkRecord?.hierarchy ?? live?.hierarchy;
  const parentKey = resolveNativeParentKey(hierarchy);
  const { prs, searchPrs, failingChecks } = collectNativePrs(workLinks, prCiByKey);
  const execState = nativeExecutionState(live?.state ?? linkRecord?.state);
  const current = buildNativeCurrent(live, linkRecord, executionNodeId, sessionId, execState);
  const directAttention = buildNativeAttention(live, linkRecord, executionNodeId, sessionId, scope);
  const workGraphId = workGraphInfo?.workGraphId ?? workLinks?.workGraphId;
  const archetype: WorkbenchRowArchetype = isCopilot
    ? 'copilot'
    : workGraphId
      ? 'lead'
      : 'native-chat';
  const workspace = buildNativeWorkspace(workLinks);
  const tmuxLinks = foreign ? [] : visibleSessionTmuxLinks(linkRecord ?? {}, autoTmuxLinks);
  const task = linkRecord?.task;

  const rawRecord: WorkbenchRecord = {
    key,
    ref: { entity: 'native', executionNodeId, sessionId },
    archetype,
    title: buildNativeTitle(live, linkRecord, hierarchy, isCopilot, sessionId),
    roles: buildNativeRoles(isCopilot, workGraphId, workGraphInfo?.afkEnvelopeId),
    ...(current ? { current } : {}),
    executionCount: current ? 1 : 0,
    ...(parentKey ? { parentKey } : {}),
    links: buildNativeLinksSummary(prs, workLinks),
    tmuxLinkCount: tmuxLinks.length,
    ...(workspace ? { workspace } : {}),
    attention: { ...(directAttention ? { direct: directAttention } : {}), descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks }, ...(task ? { task: taskLayer(task) } : {}) },
    updatedAt: linkRecord?.updatedAt ?? live?.pendingRequestSince ?? new Date(0).toISOString(),
    revision,
  };

  return {
    tmuxLinks,
    record: foreign ? redactForeignWorkbenchRecord(rawRecord) : rawRecord,
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    searchMeta: buildNativeSearchMeta(
      foreign,
      execState,
      workLinks,
      hierarchy,
      linkRecord,
      searchPrs,
    ),
  };
}

export function buildTerminalItem(
  worker: TmuxWorkerSummary,
  revision: string,
): WorkbenchProjectedItem {
  const { nodeId, session } = worker.ref;
  const key: WorkbenchRowKey = `terminal:${nodeId}/${session}`;
  const state: WorkbenchExecutionState =
    worker.status.state === 'active'
      ? 'active'
      : worker.status.state === 'idle' || worker.status.state === 'waiting'
        ? 'idle'
        : 'unknown';
  const updatedAt = new Date(
    worker.lastChangedAt ?? worker.status.observedAt ?? Date.now(),
  ).toISOString();
  const title = clampWorkbenchText(worker.title || session);
  const record: WorkbenchRecord = {
    key,
    ref: { entity: 'terminal', executionNodeId: nodeId, tmuxSession: session },
    archetype: 'terminal',
    title,
    roles: {},
    current: {
      transport: 'tmux',
      executionNodeId: nodeId,
      tmuxSession: session,
      state,
    },
    executionCount: 1,
    links: { ...EMPTY_WORKBENCH_LINKS, prs: [] },
    tmuxLinkCount: 0,
    ...(worker.linkedSlotId || worker.branch
      ? {
          workspace: {
            ...(worker.linkedSlotId ? { slotId: worker.linkedSlotId } : {}),
            ...(worker.branch ? { branch: clampWorkbenchText(worker.branch, 96) } : {}),
          },
        }
      : {}),
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt,
    revision,
  };
  return {
    tmuxLinks: [],
    record,
    searchMeta: {
      branch: worker.branch,
      prs: [],
      tickets: [],
      runIds: [],
      dropIds: [],
      stateBucket: worker.active === false ? 'closed' : 'active',
      claimIds: [],
      leaseRoles: [],
    },
  };
}
