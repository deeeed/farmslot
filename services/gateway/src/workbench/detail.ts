// ADR-080 Part A: `workbench.get` detail builder (full work links, rootPath, executions,
// archived runs, children, checklist/AC ledger, and foreign-principal redaction).
import {
  type AgentContext,
  nativeSessionPrKey,
  type NativeSessionSummary,
  resolveNativeSessionRepos,
  type Run,
  type SessionTmuxLink,
  type SessionTmuxLinkView,
  type WorkbenchAcLedgerItem,
  type WorkbenchChecklistItem,
  type WorkbenchChildSummary,
  type WorkbenchEntityDetail,
  type WorkbenchExecutionRef,
  type WorkbenchGetResult,
  type WorkbenchPrDetail,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import {
  effectiveWorkLinks,
  type SessionLinksRecord,
} from '../native-control/session-links-store.js';
import type { SessionTaskRead } from '../native-control/session-task.js';

import { withPrBranches } from './pr-branches.js';
import type { WorkbenchProjectedItem, WorkbenchProjectionSnapshot } from './types.js';

export interface WorkbenchDetailLookup {
  runById?: (runId: string) => Run | undefined;
  linkRecordBySession?: (nodeId: string, sessionId: string) => SessionLinksRecord | undefined;
  liveSessionByKey?: (nodeId: string, sessionId: string) => NativeSessionSummary | undefined;
  slotRootPath?: (slotId: string) => string | undefined;
  tmuxLiveness?: (links: readonly SessionTmuxLink[]) => SessionTmuxLinkView[];
  /** The chat's task as its node reads it now, or the reason it could not be read. */
  chatTask?: SessionTaskRead;
}

function buildChildren(
  snapshot: WorkbenchProjectionSnapshot,
  parentKey: WorkbenchRecord['key'],
): WorkbenchChildSummary[] {
  const children: WorkbenchChildSummary[] = [];
  for (const item of snapshot.items) {
    if (item.record.foreignRedacted || item.record.parentKey !== parentKey) continue;
    children.push({
      key: item.record.key,
      title: item.record.title,
      archetype: item.record.archetype,
      state: item.record.current?.state ?? item.record.layers.run?.status ?? 'idle',
      ...(item.record.attention.direct
        ? { attentionReason: item.record.attention.direct.reason }
        : {}),
    });
  }
  children.sort((a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
  return children;
}

const AGENT_EXECUTION_STATES: Partial<
  Record<AgentContext['status'], WorkbenchExecutionRef['state']>
> = { working: 'active', launching: 'starting', waiting: 'idle', failed: 'failed' };

/** The native sessions a run's agents used; a context that ended for any reason is closed. */
function agentExecutions(run: Run | undefined): WorkbenchExecutionRef[] {
  return (run?.agentContexts ?? []).flatMap(({ nativeSession, status }) =>
    nativeSession
      ? [
          {
            transport: 'native' as const,
            executionNodeId: nativeSession.executionNodeId,
            sessionId: nativeSession.sessionId,
            ...(nativeSession.generation ? { generation: nativeSession.generation } : {}),
            state: AGENT_EXECUTION_STATES[status] ?? ('closed' as const),
          },
        ]
      : [],
  );
}

function buildRunDetail(
  item: WorkbenchProjectedItem,
  run: Run | undefined,
  snapshot: WorkbenchProjectionSnapshot,
  lookup: WorkbenchDetailLookup,
): WorkbenchEntityDetail {
  const { record } = item;
  const runId = record.ref.entity === 'run' ? record.ref.runId : '';
  const leases = snapshot.leasesByRunId.get(runId) ?? record.leases;
  if (record.foreignRedacted) {
    return {
      leases,
      executions: [],
      children: [],
      prs: [],
      foreignRedacted: true,
    };
  }
  const executions = [...(record.current ? [record.current] : []), ...agentExecutions(run)];
  const prs: WorkbenchPrDetail[] = (run?.prPublications ?? []).map((pub) => {
    const host = pub.pr.host.toLowerCase();
    const repo = pub.pr.repo;
    const number = pub.pr.number;
    const ci = snapshot.prCiByKey.get(`${host}/${repo.toLowerCase()}#${number}`);
    return {
      host,
      repo,
      number,
      url: `https://${host}/${repo}/pull/${number}`,
      ...(ci ? { ci } : {}),
      role: 'created',
    };
  });
  const steps = (run?.steps ?? []).map((step) => ({
    name: step.name,
    status: step.status,
    ...(step.detail ? { detail: step.detail } : {}),
  }));
  const checklistItems: WorkbenchChecklistItem[] = steps.map((step, idx) => ({
    id: `step-${idx + 1}`,
    text: step.name,
    checked: step.status === 'done',
  }));
  const registeredCriteria = [
    ...(run?.acceptanceRegistration?.original ?? []),
    ...(run?.acceptanceRegistration?.derived ?? []),
  ];
  const acItems: WorkbenchAcLedgerItem[] = registeredCriteria.map((criterion) => ({
    id: criterion.id,
    text: criterion.text,
    status: 'registered',
  }));
  const tmuxLinks = lookup.tmuxLiveness?.(item.tmuxLinks) ?? [];
  const rootPath = run?.slotId ? lookup.slotRootPath?.(run.slotId) : undefined;
  return {
    ...(rootPath ? { rootPath } : {}),
    ...(tmuxLinks.length ? { tmuxLinks } : {}),
    leases,
    executions,
    children: buildChildren(snapshot, record.key),
    ...(run
      ? {
          runDetail: {
            project: run.project,
            ticketOrPr: run.ticketOrPr,
            flowType: run.flowType,
            lane: run.lane,
            branch: run.branch,
            slotId: run.slotId,
            ...(run.origin ? { origin: run.origin } : {}),
            steps,
          },
        }
      : {}),
    ...(checklistItems.length > 0
      ? {
          checklist: {
            completedSteps: checklistItems.filter((i) => i.checked).length,
            totalSteps: checklistItems.length,
            ...(record.layers.task?.signal ? { signal: record.layers.task.signal } : {}),
            items: checklistItems,
          },
        }
      : {}),
    ...(acItems.length > 0
      ? {
          acLedger: {
            proven: record.layers.task?.acProven ?? 0,
            total: acItems.length,
            items: acItems,
          },
        }
      : {}),
    prs,
  };
}

/** Checklist and criteria of a chat's attached task. Verdicts are the recipe engine's, as read. */
function buildChatTaskDetail(
  read: SessionTaskRead | undefined,
): Pick<WorkbenchEntityDetail, 'chatTask' | 'checklist' | 'acLedger'> {
  if (!read?.task) return {};
  const { source, attachedAt, signal, steps, criteria } = read.task;
  return {
    chatTask: { source, attachedAt, bound: read.bound },
    checklist: {
      completedSteps: steps.filter((step) => step.checked).length,
      totalSteps: steps.length,
      ...(signal ? { signal } : {}),
      items: steps.map((step) => ({
        id: `step-${step.step}`,
        text: step.text,
        checked: step.checked,
      })),
    },
    ...(criteria.length
      ? {
          acLedger: {
            proven: criteria.filter((criterion) => criterion.verdict === 'proven').length,
            total: criteria.length,
            items: criteria.map(({ id, text, verdict }) => ({
              id,
              text,
              status: verdict ?? 'no verdict',
            })),
          },
        }
      : {}),
  };
}

function buildNativeDetail(
  item: WorkbenchProjectedItem,
  snapshot: WorkbenchProjectionSnapshot,
  lookup: WorkbenchDetailLookup,
): WorkbenchEntityDetail {
  const { record } = item;
  if (record.foreignRedacted || record.ref.entity !== 'native') {
    return {
      leases: record.leases,
      executions: [],
      children: [],
      prs: [],
      ...(record.foreignRedacted ? { foreignRedacted: true } : {}),
    };
  }
  const { executionNodeId, sessionId } = record.ref;
  const linkRecord = lookup.linkRecordBySession?.(executionNodeId, sessionId);
  const live = lookup.liveSessionByKey?.(executionNodeId, sessionId);
  const workLinks = withPrBranches(effectiveWorkLinks(linkRecord, live), snapshot.prBranchByKey);
  const owned =
    live?.ownerPrincipalId === undefined || live.ownerPrincipalId === linkRecord?.ownerPrincipalId;
  // Repos keep the order they were linked in, as on the list row.
  const { secondaryRepos } = resolveNativeSessionRepos(
    { ...workLinks, prs: owned ? linkRecord?.workLinks.prs : workLinks?.prs },
    undefined,
    owned ? linkRecord?.autoOverflow.prs : undefined,
  );
  const prs: WorkbenchPrDetail[] = (workLinks?.prs ?? []).map((pr) => {
    const ci = snapshot.prCiByKey.get(nativeSessionPrKey(pr));
    return {
      host: pr.host,
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      ...(ci ? { ci } : {}),
      ...(pr.role ? { role: pr.role } : {}),
    };
  });
  const tmuxLinks = lookup.tmuxLiveness?.(item.tmuxLinks) ?? [];
  return {
    ...(tmuxLinks.length ? { tmuxLinks } : {}),
    ...buildChatTaskDetail(lookup.chatTask),
    ...(live?.cwd ? { rootPath: live.cwd } : {}),
    ...(workLinks ? { workLinks } : {}),
    ...(secondaryRepos.length ? { secondaryRepos } : {}),
    leases: record.leases,
    executions: record.current ? [record.current] : [],
    children: buildChildren(snapshot, record.key),
    ...(record.roles.lead
      ? {
          planSummary: {
            ...(record.roles.lead.workGraphId
              ? { workGraphId: record.roles.lead.workGraphId }
              : {}),
            ...(record.roles.lead.afkEnvelopeId
              ? { afkEnvelopeId: record.roles.lead.afkEnvelopeId }
              : {}),
            childCount: record.roles.lead.childCount,
            descendantAttention: record.roles.lead.descendantAttention,
          },
        }
      : {}),
    prs,
  };
}

export function buildWorkbenchDetail(
  item: WorkbenchProjectedItem,
  snapshot: WorkbenchProjectionSnapshot,
  lookup: WorkbenchDetailLookup = {},
): WorkbenchGetResult {
  const { record } = item;
  if (record.ref.entity === 'run') {
    const run = lookup.runById?.(record.ref.runId);
    return { record, detail: buildRunDetail(item, run, snapshot, lookup) };
  }
  if (record.ref.entity === 'native') {
    return { record, detail: buildNativeDetail(item, snapshot, lookup) };
  }
  return {
    record,
    detail: {
      leases: [],
      executions: record.current ? [record.current] : [],
      children: [],
      prs: [],
    },
  };
}
