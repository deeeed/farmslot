import type {
  WorkbenchEntityDetail,
  WorkbenchInspectorPane,
  WorkbenchRecord,
} from '@farmslot/protocol';

import { leaseLabel } from './workbench-sessions';

const LINES_MAX = 12;

type SummaryPane = Exclude<WorkbenchInspectorPane, 'children'>;
type PaneLines = (record: WorkbenchRecord, detail: WorkbenchEntityDetail | undefined) => string[];

const executionLines: PaneLines = (record, detail) =>
  (detail?.executions ?? (record.current ? [record.current] : [])).map((execution) =>
    joined([
      execution.state,
      execution.executionNodeId,
      execution.tmuxSession ?? execution.sessionId,
    ]),
  );

/** Each layer from the row alone, then from its detail once read. */
const PANE_LINES: Readonly<Record<SummaryPane, PaneLines>> = {
  chat: executionLines,
  terminal: executionLines,
  pipeline: ({ layers: { run } }, detail) => [
    joined([run?.status, run?.stage, run?.gate && `gate ${run.gate}`]),
    ...(detail?.runDetail?.steps ?? []).map((step) =>
      joined([step.status, step.name, step.detail]),
    ),
  ],
  checklist: ({ layers: { task } }, detail) => [
    joined([`${task?.completedSteps ?? 0} of ${task?.totalSteps ?? 0} steps done`, task?.signal]),
    ...(detail?.checklist?.items ?? []).map((item) => `${item.checked ? '✓' : '○'} ${item.text}`),
  ],
  'ac-ledger': ({ layers: { task } }, detail) => {
    const ledger = detail?.acLedger ?? { proven: task?.acProven, total: task?.acTotal, items: [] };
    return [
      `${ledger.proven ?? 0} of ${ledger.total ?? 0} criteria proven`,
      ...ledger.items.map((item) => joined([item.status, `${item.id}: ${item.text}`])),
    ];
  },
  plan: ({ roles }, detail) => {
    const plan = detail?.planSummary ?? roles.lead;
    return [
      plan?.workGraphId ? `Work graph ${plan.workGraphId}` : 'No work graph',
      ...(plan?.afkEnvelopeId ? [`AFK envelope ${plan.afkEnvelopeId}`] : []),
      `${plan?.childCount ?? 0} children, ${plan?.descendantAttention ?? 0} need you`,
    ];
  },
  resources: (record, detail) =>
    (detail?.leases ?? record.leases).map((lease) =>
      joined([leaseLabel(lease), lease.manual && 'held by hand', `since ${lease.since}`]),
    ),
  device: (record, detail) =>
    (detail?.leases ?? record.leases)
      .filter((lease) => lease.claimId.startsWith('device:'))
      .map((lease) =>
        joined([leaseLabel(lease), lease.windowState !== 'quarantined' && lease.windowState]),
      ),
  'diff-prs': (record, detail) => {
    const diff = detail?.diffSummary ?? record.layers.passive.diff;
    const prs = detail?.prs ?? record.links.prs;
    return [
      ...(diff ? [`${diff.files} files, +${diff.added} -${diff.removed}`] : []),
      ...prs.map((pr) => joined([`${pr.repo}#${pr.number}`, pr.ci && `checks ${pr.ci}`])),
      ...(diff || prs.length ? [] : ['No diff or pull request']),
    ];
  },
};

/** A read-only summary of one attached layer; the entity's own screen has the rest. */
export function inspectorPaneLines(
  pane: SummaryPane,
  record: WorkbenchRecord,
  detail: WorkbenchEntityDetail | undefined,
): string[] {
  const lines = PANE_LINES[pane](record, detail);
  const hidden = lines.length - LINES_MAX;
  return hidden > 0 ? [...lines.slice(0, LINES_MAX), `${hidden} more`] : lines;
}

function joined(parts: ReadonlyArray<string | false | undefined>): string {
  return parts.filter(Boolean).join(' · ');
}
