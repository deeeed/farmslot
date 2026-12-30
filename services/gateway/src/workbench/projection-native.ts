// ADR-080 Part A: Native-chat, Lead, Co-Pilot, and tmux terminal projection helpers.
import {
  chatSearchMetadata,
  foreignSearchMetadata,
  nativeSessionPrKey,
  type NativeSessionTaskProgress,
  normalizeNativeSessionObservableWork,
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

import { projectRecordRepos } from '../native-control/session-links-projection.js';
import {
  effectiveWorkLinks,
  type SessionLinksRecord,
} from '../native-control/session-links-store.js';
import { hiddenSessionPrs } from '../native-control/session-prs.js';

import { withPrBranches } from './pr-branches.js';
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
  type WorkbenchProjectionSnapshot,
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
  failingChecks: number;
} {
  const prs: WorkbenchPrPreview[] = [];
  let failingChecks = 0;
  for (const pr of workLinks?.prs ?? []) {
    const ci = prCiByKey.get(nativeSessionPrKey(pr));
    if (ci === 'fail') failingChecks += 1;
    if (prs.length < WORKBENCH_ROW_PR_PREVIEW_MAX) {
      prs.push({ repo: pr.repo, number: pr.number, ...(ci ? { ci } : {}) });
    }
  }
  return { prs, failingChecks };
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

function buildNativeWorkspace(
  workLinks: SessionLinksRecord['workLinks'] | undefined,
  secondaryRepos: readonly string[],
  secondaryRepoCount: number | undefined,
): WorkbenchRecord['workspace'] {
  if (!workLinks?.project && !workLinks?.repo && !workLinks?.branch && secondaryRepos.length === 0)
    return undefined;
  return {
    ...(workLinks?.project ? { project: workLinks.project } : {}),
    ...(workLinks?.repo ? { repo: workLinks.repo } : {}),
    ...(secondaryRepos.length > 0 ? { secondaryRepos: [...secondaryRepos] } : {}),
    ...(secondaryRepoCount ? { secondaryRepoCount } : {}),
    ...(workLinks?.branch ? { branch: clampWorkbenchText(workLinks.branch, 96) } : {}),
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
  prCount: number,
): WorkbenchRecord['links'] {
  return {
    prs,
    prCount,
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

/**
 * A row draws one line of the unit; its texts are cut, and its named steps left to the open chat,
 * to keep the row inside its byte bound.
 */
const WORK_ROW_TEXT_MAX = 72;

function observableWorkLayer(
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
): WorkbenchRecord['layers']['observableWork'] {
  const work = normalizeNativeSessionObservableWork(live?.observableWork);
  if (!work) return undefined;
  const { steps: _steps, ...line } = work;
  const { title, currentStep, ask } = line;
  return {
    ...line,
    title: clampWorkbenchText(title, WORK_ROW_TEXT_MAX),
    ...(currentStep ? { currentStep: clampWorkbenchText(currentStep, WORK_ROW_TEXT_MAX) } : {}),
    ...(ask ? { ask: { text: clampWorkbenchText(ask.text, WORK_ROW_TEXT_MAX) } } : {}),
  };
}

function ownedLinkRecord(
  linkRecord: SessionLinksRecord | undefined,
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
): SessionLinksRecord | undefined {
  if (!linkRecord) return undefined;
  if (live?.ownerPrincipalId !== undefined && live.ownerPrincipalId !== linkRecord.ownerPrincipalId)
    return undefined;
  return linkRecord;
}

const passiveLayer = (
  failingChecks: number,
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
): WorkbenchRecord['layers']['passive'] => ({
  failingChecks,
  ...(live?.journalBytes === undefined ? {} : { journalBytes: live.journalBytes }),
});

export function buildNativeItem(
  linkRecord: SessionLinksRecord | undefined,
  live: WorkbenchProjectionInputs['liveNativeSessions'][number] | undefined,
  isCopilot: boolean,
  revision: string,
  { prCiByKey, prBranchByKey }: Pick<WorkbenchProjectionSnapshot, 'prCiByKey' | 'prBranchByKey'>,
  workGraphInfo: { workGraphId: string; afkEnvelopeId?: string } | undefined,
  scope: WorkbenchPrincipalScope,
  autoTmuxLinks: readonly SessionTmuxLink[] = [],
): WorkbenchProjectedItem {
  const executionNodeId = live?.executionNodeId ?? linkRecord?.executionNodeId ?? 'local';
  const sessionId = live?.id ?? linkRecord!.sessionId;
  const key: WorkbenchRowKey = `native:${executionNodeId}/${sessionId}`;
  const ownerPrincipalId = live?.ownerPrincipalId ?? linkRecord?.ownerPrincipalId;
  const foreign = isForeignPrincipal(ownerPrincipalId, scope);
  const ownedRecord = ownedLinkRecord(linkRecord, live);
  const workLinks = withPrBranches(effectiveWorkLinks(ownedRecord, live), prBranchByKey);
  const extraPrs = hiddenSessionPrs(ownedRecord, workLinks?.prs);
  const { secondaryRepos, secondaryRepoCount, prCount } = projectRecordRepos(
    ownedRecord,
    workLinks,
  );
  const hierarchy = ownedRecord?.hierarchy ?? live?.hierarchy;
  const parentKey = resolveNativeParentKey(hierarchy);
  const { prs, failingChecks } = collectNativePrs(workLinks, prCiByKey);
  const execState = nativeExecutionState(live?.state ?? ownedRecord?.state);
  const current = buildNativeCurrent(live, ownedRecord, executionNodeId, sessionId, execState);
  const directAttention = buildNativeAttention(
    live,
    ownedRecord,
    executionNodeId,
    sessionId,
    scope,
  );
  const workGraphId = workGraphInfo?.workGraphId ?? workLinks?.workGraphId;
  const archetype: WorkbenchRowArchetype = isCopilot
    ? 'copilot'
    : workGraphId
      ? 'lead'
      : 'native-chat';
  const workspace = buildNativeWorkspace(workLinks, secondaryRepos, secondaryRepoCount);
  const tmuxLinks = foreign ? [] : visibleSessionTmuxLinks(ownedRecord ?? {}, autoTmuxLinks);
  const task = ownedRecord?.task;
  const observableWork = observableWorkLayer(live);

  const rawRecord: WorkbenchRecord = {
    key,
    ref: { entity: 'native', executionNodeId, sessionId },
    archetype,
    title: buildNativeTitle(live, ownedRecord, hierarchy, isCopilot, sessionId),
    roles: buildNativeRoles(isCopilot, workGraphId, workGraphInfo?.afkEnvelopeId),
    ...(current ? { current } : {}),
    executionCount: current ? 1 : 0,
    ...(parentKey ? { parentKey } : {}),
    links: buildNativeLinksSummary(prs, workLinks, prCount),
    tmuxLinkCount: tmuxLinks.length,
    ...(workspace ? { workspace } : {}),
    attention: { ...(directAttention ? { direct: directAttention } : {}), descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: {
      passive: passiveLayer(failingChecks, live),
      ...(task ? { task: taskLayer(task) } : {}),
      ...(observableWork ? { observableWork } : {}),
    },
    updatedAt: ownedRecord?.updatedAt ?? live?.pendingRequestSince ?? new Date(0).toISOString(),
    revision,
  };

  return {
    tmuxLinks,
    record: foreign ? redactForeignWorkbenchRecord(rawRecord) : rawRecord,
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    searchMeta: foreign
      ? foreignSearchMetadata(execState === 'closed' ? 'closed' : 'active')
      : chatSearchMetadata(
          workLinks,
          hierarchy,
          ownedRecord?.openingPromptSnippet,
          execState === 'closed',
          extraPrs,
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
