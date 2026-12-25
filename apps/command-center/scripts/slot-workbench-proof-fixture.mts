// Seeds the private gateway of prove-slot-workbench.mjs before it boots: slots whose worker is a
// structured chat (one at work, two at a ready gate, two at a review gate) and one plain tmux slot.
// Run in the gateway's environment.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { NATIVE_WORKER_ENSURE, NATIVE_WORKER_SEND } from '@farmslot/agent-runtime/native';
import type { NativeSessionInfo, NativeSessionReadResult, Run } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { routeNativeExecution } from '../../../services/gateway/src/runners/native/node.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const output = process.argv[2]!;
const root = path.dirname(output);
const { statusFile } = currentFarmPaths('gateway').state;
if (!statusFile.startsWith(`${root}${path.sep}`))
  throw new Error(`Refusing to seed slot status outside the proof: ${statusFile}`);
const owner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID!;
const createdAt = new Date().toISOString();

/** A checkout with one committed change on its branch and one that is not committed. */
function checkout(slot: string) {
  const repo = path.join(root, slot);
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false'],
        ...args,
      ],
      { cwd: repo, stdio: 'pipe', encoding: 'utf8' },
    ).trim();
  const lines = (name: string) =>
    Array.from({ length: 60 }, (_, index) => `export const ${name}${index + 1} = ${index + 1};`);
  write('README.md', '# Workbench proof\n');
  write('src/app.ts', `${lines('app').join('\n')}\n`);
  write('src/committed.ts', `${lines('committed').join('\n')}\n`);
  git('init', '-q', '-b', 'main');
  write('.git/info/exclude', '.task/\n.reply.md\nnative-*.json\ninputs\neffects\ndescendant\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'proof');
  write('src/committed.ts', `// committed on the branch\n${lines('committed').join('\n')}\n`);
  git('commit', '-qam', 'second');
  write('src/app.ts', `// changed by the worker\n${lines('app').join('\n')}\n`);
  write('.task/dev/proof/TASK.md', '# Workbench proof\n\n- [ ] Inspect\n- [ ] Fix\n');
  return { repo, git, taskFile: 'dev/proof/TASK.md' };
}

/** A worker the native host really runs, bound to the run as a dispatch would bind it. */
async function startWorker(runId: string, slot: string, repo: string) {
  const target = { sessionId: randomUUID(), executionNodeId: 'local' };
  const leaseId = randomUUID();
  const commandId = randomUUID();
  const { session } = (await routeNativeExecution(owner, NATIVE_WORKER_ENSURE, {
    ...target,
    runner: 'codex',
    cwd: repo,
    launch: {
      leaseId,
      executable: process.env.WORKBENCH_PROOF_RUNNER,
      environment: { set: {}, unset: [] },
      safetyTier: 'dangerous',
    },
  })) as { session: NativeSessionInfo };
  const { generation } = session;
  const send = { ...target, generation, leaseId, commandId, text: 'start the task' };
  await routeNativeExecution(owner, NATIVE_WORKER_SEND, send);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const read = (await routeNativeExecution(
      owner,
      Methods.NATIVE_SESSION_READ,
      target,
    )) as NativeSessionReadResult;
    if (read.commands.some((command) => command.commandId === commandId && command.accepted)) break;
    if (Date.now() > deadline) throw new Error(`${slot}: the worker never took its task`);
    await delay(100);
  }
  return {
    id: 'primary',
    role: 'primary' as const,
    label: 'Worker',
    status: 'working' as const,
    slotId: slot,
    runId,
    runner: 'codex',
    startedAt: createdAt,
    updatedAt: createdAt,
    nativeSession: {
      ...target,
      generation,
      leaseId,
      commandId,
      ownerPrincipalId: owner,
      acceptedAt: createdAt,
      launchRequestedAt: createdAt,
    },
  };
}

async function seed(slot: string, chat: boolean, change: (git: Git) => Partial<Run>) {
  const { repo, git, taskFile } = checkout(slot);
  const { id } = createRun(
    {
      flowType: 'dev',
      project: 'workbench-proof',
      ticketOrPr: slot,
      mode: 'interactive',
      runner: 'codex',
      transport: chat ? 'native' : 'tmux',
    },
    chat ? { nativeOwnerPrincipalId: owner } : {},
  );
  updateRun(id, { slotId: slot, ...change(git) });
  if (chat) updateRun(id, { agentContexts: [await startWorker(id, slot, repo)] });
  await persistRunNow(getRun(id)!, 'slot workbench proof seed');
  return { slot, repo, taskFile, runId: id };
}
type Git = ReturnType<typeof checkout>['git'];

const steps: Run['steps'] = [
  { name: 'prepare', status: 'completed', detail: 'Prepared', startedAt: createdAt },
  { name: 'monitor', status: 'running', detail: 'Proof step output', startedAt: createdAt },
];
const decision = (id: string, title: string) => ({ id, title, description: '', createdAt });
const readyGate = (slot: string) =>
  seed(slot, true, () => ({
    status: 'human-gating',
    steps,
    decisions: [
      {
        ...decision('proof-ready', 'Ready to publish'),
        type: 'engine_human_gate',
        actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
        payload: {
          kind: 'ready',
          branch: 'proof',
          repo: null,
          prNumber: null,
          diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
          workerReport: 'Workbench proof report',
        },
      },
    ],
  }));
const reviewGate = (slot: string) =>
  seed(slot, true, () => ({
    status: 'human-gating',
    flowType: 'review-pr',
    steps,
    decisions: [
      {
        ...decision('proof-review', 'Review ready'),
        type: 'engine_review_gate',
        actions: [{ id: 'dismiss', label: 'Dismiss', style: 'secondary' }],
        payload: {
          kind: 'review',
          prNumber: null,
          repo: null,
          recommendation: 'COMMENT',
          reviewMd: 'Workbench proof review',
          lineComments: [],
        },
      },
    ],
  }));
const slots: Record<string, (slot: string) => ReturnType<typeof seed>> = {
  'wb-chat': (slot) => seed(slot, true, () => ({ status: 'monitoring', steps })),
  'wb-ready': readyGate,
  'wb-ready-phone': readyGate,
  'wb-review': reviewGate,
  'wb-review-phone': reviewGate,
  'wb-tmux': (slot) => seed(slot, false, () => ({ status: 'monitoring', steps })),
};
/** A proof that needs fewer slots names them, and starts fewer workers. */
const wanted = process.env.WORKBENCH_PROOF_SLOTS?.split(',') ?? Object.keys(slots);
const seeded = [];
for (const slot of wanted) seeded.push(await slots[slot]!(slot));
writeFileSync(
  statusFile,
  JSON.stringify({
    slots: seeded.map(({ slot, repo, taskFile, runId }) => ({
      slot,
      machine: process.env.WORKBENCH_PROOF_MACHINE,
      project: 'workbench-proof',
      platform: 'ios',
      repo,
      branch: 'proof',
      session: slot,
      current_run_id: runId,
      task_file: taskFile,
      current_flow_type: 'dev',
      ...(/^wb-re/.test(slot)
        ? { lifecycle: 'held' }
        : { lifecycle: 'busy', phase: 'working', agent: 'working' }),
    })),
  }),
);
writeFileSync(output, JSON.stringify(Object.fromEntries(seeded.map((s) => [s.slot, s.runId]))));
process.exit(0);
