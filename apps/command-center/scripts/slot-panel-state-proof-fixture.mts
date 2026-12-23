// Seeds the private gateway of prove-slot-panel-state.mjs before it boots: a busy slot whose run is
// being worked on, and a slot whose run waits at the ready gate. Run in the gateway's environment.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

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
const createdAt = new Date().toISOString();

async function seed(slot: string, change: Parameters<typeof updateRun>[1]) {
  const repo = path.join(root, slot);
  const task = path.join(repo, '.task/dev/proof');
  mkdirSync(task, { recursive: true });
  writeFileSync(path.join(repo, 'README.md'), '# Panel state proof\n');
  writeFileSync(path.join(task, 'TASK.md'), '# Panel state proof\n\n- [ ] Inspect\n- [ ] Fix\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', 'README.md');
  git(
    ...['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false'],
    ...['commit', '-q', '-m', 'first'],
  );
  const { id } = createRun({
    flowType: 'dev',
    project: 'panel-proof',
    ticketOrPr: slot,
    mode: 'interactive',
  });
  updateRun(id, { slotId: slot, ...change });
  await persistRunNow(getRun(id)!, 'slot panel state proof seed');
  return { runId: id, taskFile: path.join(task, 'TASK.md') };
}

const busy = await seed('panel-busy', { status: 'monitoring' });
const gate = await seed('panel-gate', {
  status: 'human-gating',
  decisions: [
    {
      id: 'panel-proof-gate',
      type: 'engine_human_gate',
      title: 'Ready to publish',
      description: 'The worker finished.',
      createdAt,
      actions: [{ id: 'hold', label: 'Hold', style: 'secondary' }],
      payload: {
        kind: 'ready',
        branch: 'proof',
        repo: null,
        prNumber: null,
        diffStat: { filesChanged: 1, insertions: 2, deletions: 0 },
        workerReport: 'Panel state proof report',
      },
    },
  ],
});
const row = (slot: string, seeded: typeof busy, state: object) => ({
  slot,
  machine: process.env.PANEL_PROOF_MACHINE,
  project: 'panel-proof',
  repo: path.join(root, slot),
  session: slot,
  current_run_id: seeded.runId,
  task_file: seeded.taskFile,
  current_flow_type: 'dev',
  ...state,
});
writeFileSync(
  statusFile,
  JSON.stringify({
    slots: [
      row('panel-busy', busy, { lifecycle: 'busy', phase: 'working', agent: 'working' }),
      row('panel-gate', gate, { lifecycle: 'held' }),
    ],
  }),
);
writeFileSync(output, JSON.stringify({ busy: busy.runId, gate: gate.runId }));
process.exit(0);
