// ADR-080 Part A: `workbench.get` detail builder (full work links, rootPath, executions,
// archived runs, children, checklist/AC ledger, and foreign-principal redaction).
import {
  nativeSessionPrKey,
  type NativeSessionSummary,
  type Run,
  type WorkbenchAcLedgerItem,
  type WorkbenchChecklistItem,
  type WorkbenchChildSummary,
  type WorkbenchEntityDetail,
  type WorkbenchExecutionRef,
  type WorkbenchGetResult,
  type WorkbenchPrDetail,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import type { SessionLinksRecord } from '../native-control/session-links-store.js';

import type { WorkbenchProjectedItem, WorkbenchProjectionSnapshot } from './types.js';

export interface WorkbenchDetailLookup {
  runById?: (runId: string) => Run | undefined;
  linkRecordBySession?: (nodeId: string, sessionId: string) => SessionLinksRecord | undefined;
  liveSessionByKey?: (nodeId: string, sessionId: string) => NativeSessionSummary | undefined;
  slotRootPath?: (slotId: string) => string | undefined;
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
  const executions: WorkbenchExecutionRef[] = record.current ? [record.current] : [];
  for (const ctx of run?.agentContexts ?? []) {
    if (ctx.nativeSession) {
      executions.push({
        transport: 'native',
        executionNodeId: ctx.nativeSession.executionNodeId,
        sessionId: ctx.nativeSession.sessionId,
        ...(ctx.nativeSession.generation ? { generation: ctx.nativeSession.generation } : {}),
        state:
          ctx.status === 'working'
            ? 'active'
            : ctx.status === 'launching'
              ? 'starting'
              : ctx.status === 'waiting'
                ? 'idle'
                : ctx.status === 'failed'
                  ? 'failed'
                  : 'closed',
      });
    }
  }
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
  const rootPath = run?.slotId ? lookup.slotRootPath?.(run.slotId) : undefined;
  return {
    ...(rootPath ? { rootPath } : {}),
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
  const workLinks = linkRecord?.workLinks ?? live?.workLinks;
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
  return {
    ...(live?.cwd ? { rootPath: live.cwd } : {}),
    ...(workLinks ? { workLinks } : {}),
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
