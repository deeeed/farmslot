// Seeds the private gateway of prove-checklist-history.mjs before it boots: two slots whose workers
// fix the second review round of their run. Run in the gateway's environment.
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
const at = new Date().toISOString();
const model = 'localsparks/NemoChonk-Flash-422B-s1234';
const STEPS = ['Start the task', 'Read the findings', 'Reproduce', 'Fix', 'Test', 'Commit'];
const checklist = `# Review fix\n\n## Setup\n\n${[...STEPS, 'Push', 'Report']
  .map((name, index) => `- [ ] ${index + 1}. ${name}\n      Instructions for step ${index + 1}.\n`)
  .join('')}`;

async function seed(slot: string) {
  const repo = path.join(root, slot);
  const taskFile = '.task/dev/proof/REVIEW-FIX.md';
  mkdirSync(path.join(repo, '.task/dev/proof'), { recursive: true });
  writeFileSync(path.join(repo, 'README.md'), '# Checklist proof\n');
  writeFileSync(path.join(repo, '.task/dev/proof/TASK.md'), '# Proof\n\n- [x] 1. Work\n');
  writeFileSync(path.join(repo, taskFile), checklist);
  mkdirSync(path.join(repo, 'src/ui'), { recursive: true });
  writeFileSync(path.join(repo, 'src/ui/app.ts'), 'export const app = 1;\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', 'README.md', 'src');
  git(
    ...['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false'],
    ...['commit', '-q', '-m', 'first'],
  );
  const { id } = createRun({
    flowType: 'dev',
    project: 'checklist-proof',
    ticketOrPr: slot,
    mode: 'interactive',
    runner: 'pi',
    model,
  });
  updateRun(id, {
    slotId: slot,
    status: 'reviewing',
    taskFile: '.task/dev/proof/TASK.md',
    activeTaskFile: taskFile,
    steps: [
      { name: 'prepare', status: 'done', startedAt: at },
      { name: 'monitor', status: 'done', startedAt: at },
      {
        name: 'review',
        status: 'running',
        startedAt: at,
        detail: 'Reviewer found 2 issues',
      },
    ],
    agentContexts: [
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Worker fix',
        status: 'working',
        slotId: slot,
        runId: id,
        runner: 'pi',
        model,
        taskFile,
        startedAt: at,
        attemptStartedAt: at,
        updatedAt: at,
      },
    ],
  });
  await persistRunNow(getRun(id)!, 'checklist proof seed');
  return { slot, repo, taskFile, runId: id };
}

const seeded = [await seed('check-a'), await seed('check-b')];
writeFileSync(
  statusFile,
  JSON.stringify({
    slots: seeded.map(({ slot, repo, taskFile, runId }) => ({
      slot,
      machine: process.env.CHECKLIST_PROOF_MACHINE,
      project: 'checklist-proof',
      repo,
      session: slot,
      current_run_id: runId,
      task_file: taskFile,
      current_flow_type: 'dev',
      lifecycle: 'busy',
      phase: 'working',
      agent: 'working',
    })),
  }),
);
writeFileSync(output, JSON.stringify(Object.fromEntries(seeded.map((s) => [s.slot, s.runId]))));
process.exit(0);
