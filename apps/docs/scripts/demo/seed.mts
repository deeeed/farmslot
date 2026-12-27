// Seeds the demo gateway before it boots: one run whose recipe proves the speaker colors before and
// after, waiting for its review, the pull request it opened, and the plan the lanes belong to.
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import type { WorkGraphSnapshot, WorkNode } from '@farmslot/protocol';

import {
  ATTEMPT,
  type Criterion,
  newTask,
  outputReviewRun,
  type Shot,
  writePackage,
} from '../../../command-center/scripts/lib/evidence-run-fixture.mjs';
import {
  createBacklogItem,
  flushBacklogForTests,
  markBacklogItemReady,
} from '../../../../services/gateway/src/backlog/store.js';
import { stepsForFlow } from '../../../../services/gateway/src/runs/store/classification.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../../services/gateway/src/runs/store.js';

import { CRITERIA as STORY_CRITERIA, FLEET, LANES, MINI, PROJECT } from './story.mjs';

const output = process.argv[2]!;
const root = path.dirname(output);
const CRITERIA = STORY_CRITERIA as Criterion[];
const BASE = '4'.repeat(40);
const HEAD = '7'.repeat(40);
const TICKET = 'AUDIO-12';
const GRAPH = 'speaker-colors';
const now = new Date().toISOString();
const asset = (name: string) => readFile(new URL(`assets/${name}`, import.meta.url));

const stills = { before: await asset('before.png'), after: await asset('after.png') };
const shot = (role: 'before' | 'after', ac: number): Shot => ({
  file: `screenshots/ac${ac}-${role}.png`,
  bytes: stills[role],
  capture: { ac: `AC-${ac}`, role, sourceCommit: role === 'before' ? BASE : HEAD },
});

const task = await newTask(root, 'speaker-colors');
const baseline = path.join(root, 'speaker-colors-baseline');
await writePackage(CRITERIA, baseline, 'before', [shot('before', 1), shot('before', 2)]);
await writePackage(
  CRITERIA,
  path.join(task, 'artifacts', ATTEMPT),
  'after',
  [shot('after', 1), shot('after', 2)],
  { baseline },
);
const review = await outputReviewRun(TICKET, task, {
  project: PROJECT,
  qaSource: { baseSha: BASE, headSha: HEAD },
});
updateRun(review, {
  workGraphId: GRAPH,
  prNumber: 212,
  branch: 'speaker-colors',
  summary: 'Color each speaker',
});
await persistRunNow(getRun(review)!, 'docs demo seed');

// The second machine's credential: the store takes no changes once the gateway runs.
const credentials = new CredentialStoreWriter(new CredentialStoreRuntime(process.env), true);
const mini = credentials.createPrincipal(
  {
    type: 'node',
    displayName: `node-${MINI}`,
    machine: MINI,
    nativeOwnerPrincipalId: 'test-automation',
  },
  [],
);
writeFileSync(path.join(root, 'mini.secret'), credentials.issueCredential(mini.id, MINI).secret, {
  mode: 0o600,
});

// Work in progress on the two machines of the Fleet capture.
for (const [machine, slots] of Object.entries(FLEET))
  for (const { id, flow, ticket, summary, branch } of slots as Array<Record<string, string>>) {
    if (!flow) continue;
    const created = createRun({
      flowType: flow === 'qa' ? 'review-pr' : 'dev',
      project: PROJECT,
      ticketOrPr: ticket!,
    });
    // The steps before the worker are done, so the run holds its slot. None is running: the gateway
    // would look for that step's lease, which only a live run has.
    const steps = stepsForFlow(flow as 'qa' | 'dev');
    for (const step of steps.slice(
      0,
      steps.findIndex((entry) => entry.name === 'monitor'),
    ))
      step.status = 'done';
    updateRun(created.id, {
      status: 'monitoring',
      flowType: flow as 'qa' | 'dev',
      slotId: id,
      branch,
      summary,
      runner: machine === MINI ? 'codex' : 'claude',
      steps,
    });
    await persistRunNow(getRun(created.id)!, 'docs demo seed');
  }

const originator = { kind: 'principal', principalId: 'test-automation' } as const;
const steps: Array<[id: string, title: string, extra: Partial<WorkNode>]> = [
  ['colors', 'Color each speaker', { status: 'gated', latestRunId: review }],
  ['android', LANES.android.work.title, { status: 'waiting' }],
  ['docs', 'Document speakerColors', { status: 'waiting' }],
  ['release', 'Release audio-ui', { status: 'waiting' }],
  ['silence', 'Trim long silences', { status: 'ready' }],
];
const nodes: WorkNode[] = [];
for (const [id, title, extra] of steps) {
  const { item } = await createBacklogItem(
    { project: PROJECT, title, sourceKind: 'manual', flowType: 'dev' },
    originator,
  );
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

const edges = [
  ['colors', 'android'],
  ['colors', 'docs'],
  ['android', 'release'],
  ['docs', 'release'],
].map(([fromNodeId, toNodeId]): WorkGraphSnapshot['edges'][number] => ({
  id: `${fromNodeId}-${toNodeId}`,
  graphId: GRAPH,
  fromNodeId: fromNodeId!,
  toNodeId: toNodeId!,
  condition: { kind: 'merged' },
  required: true,
  status: 'pending',
  unlock: { kind: 'enqueue' },
}));
const graph: WorkGraphSnapshot = {
  graph: {
    id: GRAPH,
    version: 1,
    project: PROJECT,
    title: 'Speaker colors',
    source: { kind: 'manual' },
    status: 'active',
    defaultFailurePolicy: 'isolate',
    scheduler: {},
    createdAt: now,
    updatedAt: now,
  },
  nodes,
  edges,
  gates: [],
  ledger: [],
};
const graphs = process.env.FARMSLOT_WORK_GRAPH_DIR!;
mkdirSync(graphs, { recursive: true });
writeFileSync(path.join(graphs, `${GRAPH}.json`), JSON.stringify({ ...graph, originator }));

writeFileSync(output, JSON.stringify({ review, graph: GRAPH }));
process.exit(0);
