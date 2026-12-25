// Seeds the private gateway of prove-live-plan-panel.mjs before it boots: runs at a publish gate, in
// review and merged today, the PR monitors that watch them, and one plan whose follow-ups wait on
// an open PR. Run in the gateway's own environment.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  PRMonitorCheck,
  PRMonitorObservation,
  WorkGraphSnapshot,
  WorkNode,
} from '@farmslot/protocol';

import {
  createBacklogItem,
  flushBacklogForTests,
  markBacklogItemReady,
} from '../../../services/gateway/src/backlog/store.js';
import { PRMonitorStore } from '../../../services/gateway/src/pr-monitoring/store.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const OWNER = 'test-automation';
const PROJECT = 'demo-app-farm';
const GRAPH = 'wg_live_plan';
const now = new Date().toISOString();

async function seed(ticketOrPr: string, change: Parameters<typeof updateRun>[1]): Promise<string> {
  const { id } = createRun({ flowType: 'dev', project: PROJECT, ticketOrPr });
  updateRun(id, { workGraphId: GRAPH, ...change });
  await persistRunNow(getRun(id)!, 'live plan proof seed');
  return id;
}

const review = await seed('APP-14', {
  status: 'reviewing',
  prNumber: 14,
  reviewRoundAdmissions: ['first', 'second'],
  reviewRoundSettlements: {
    first: { kind: 'verdict', reason: 'issues', at: now },
    second: { kind: 'pending', reason: 'running', at: now },
  },
});
const gate = await seed('APP-12', {
  status: 'human-gating',
  prNumber: 12,
  decisions: [
    {
      id: 'proof-publish',
      type: 'engine_proof_gate',
      title: 'Approve publication',
      description: 'The change is ready.',
      actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
      createdAt: now,
    },
  ],
});
const merged = await seed('APP-9', {
  status: 'done',
  prNumber: 9,
  completedAt: now,
  mergedAt: now,
});

const monitors = await PRMonitorStore.load(
  path.join(process.env.FARMSLOT_ROOT!, '.pr-monitors.json'),
);
const checks = (...counts: Array<[PRMonitorCheck['status'], number]>): PRMonitorCheck[] =>
  counts.flatMap(([status, count]) =>
    Array.from({ length: count }, (_, index) => ({
      key: `${status}-${index}`,
      name: `${status} ${index}`,
      status,
      url: 'https://github.com/acme/app/actions',
    })),
  );
async function watch(
  repo: string,
  number: number,
  seen: Pick<PRMonitorObservation, 'state' | 'reviewDecision'> & { checks: PRMonitorCheck[] },
): Promise<void> {
  const monitor = await monitors.subscribe(OWNER, {
    pr: { host: 'github.com', repo, number },
    account: { host: 'github.com', login: 'proof' },
    ...(repo === 'acme/app' ? { project: PROJECT } : {}),
    policy: { mode: 'notify-only' },
    // The proof has no GitHub: the next check is far past its end.
    pollIntervalMs: 86_400_000,
    watchedChecks: [],
    automaticAttemptLimit: 1,
    cooldownMs: 300_000,
  });
  await monitors.observe(monitor.id, OWNER, monitor.revision, {
    observation: {
      checkedAt: now,
      headSha: 'a'.repeat(40),
      title: `Change ${number}`,
      author: 'proof',
      draft: false,
      mergeability: 'mergeable',
      signals: [],
      ...seen,
    },
  });
}
await watch('acme/app', 14, {
  state: 'open',
  reviewDecision: 'review-required',
  checks: checks(['passed', 28], ['failed', 1], ['pending', 1]),
});
await watch('acme/app', 21, {
  state: 'open',
  reviewDecision: 'approved',
  checks: checks(['passed', 30]),
});
await watch('acme/docs', 3, {
  state: 'merged',
  reviewDecision: 'approved',
  checks: checks(['passed', 4]),
});

const originator = { kind: 'principal', principalId: OWNER } as const;
const steps: Array<[id: string, title: string, extra: Partial<WorkNode>]> = [
  ['api', 'Add the export endpoint', { status: 'running', latestRunId: review }],
  ['ui', 'Show exports in Settings', { status: 'waiting' }],
  ['docs', 'Document exports', { status: 'waiting' }],
  ['cleanup', 'Remove the old report page', { status: 'ready' }],
];
const nodes: WorkNode[] = [];
for (const [id, title, extra] of steps) {
  const { item } = await createBacklogItem(
    { project: PROJECT, title, sourceKind: 'manual', flowType: 'dev' },
    originator,
  );
  // Only the free step can queue; the scheduler would dispatch the running one again.
  if (extra.status === 'ready') await markBacklogItemReady({ itemId: item.id }, originator);
  nodes.push({
    id,
    graphId: GRAPH,
    kind: 'backlog',
    backlogItemId: item.id,
    status: 'waiting',
    waitingOn: [],
    updatedAt: now,
    ...extra,
  });
}
await flushBacklogForTests();
const edge = (
  id: string,
  fromNodeId: string,
  toNodeId: string,
  kind: 'merged' | 'family-done',
): WorkGraphSnapshot['edges'][number] => ({
  id,
  graphId: GRAPH,
  fromNodeId,
  toNodeId,
  condition: { kind },
  required: true,
  status: 'pending',
  unlock: { kind: 'enqueue' },
});
const graph: WorkGraphSnapshot = {
  graph: {
    id: GRAPH,
    version: 1,
    project: PROJECT,
    title: 'Exports release',
    source: { kind: 'manual' },
    status: 'active',
    defaultFailurePolicy: 'isolate',
    scheduler: {},
    createdAt: now,
    updatedAt: now,
  },
  nodes,
  edges: [edge('e1', 'api', 'ui', 'merged'), edge('e2', 'ui', 'docs', 'family-done')],
  gates: [],
  ledger: [],
};
const graphs = process.env.FARMSLOT_WORK_GRAPH_DIR!;
mkdirSync(graphs, { recursive: true });
writeFileSync(path.join(graphs, `${GRAPH}.json`), JSON.stringify({ ...graph, originator }));

writeFileSync(process.argv[2]!, JSON.stringify({ review, gate, merged }));
process.exit(0);
