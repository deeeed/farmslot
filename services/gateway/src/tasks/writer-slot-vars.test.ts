// @farmslot:serial — writes a task dir under the repo's .sandbox/farmslot-farm/tasks like
// writer-split.test.ts. Slot `vars` from the pool render in the task document over the
// project var of the same name, and never replace a value the writer derives for the run.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Run } from '@farmslot/protocol';

import { writeTaskFixture } from './writer.test-support.js';

// Set before slot-config loads (it resolves these at module evaluation): hence the
// dynamic import of nothing else and the fixture write below.
process.env.FARMSLOT_DEMO_POOL = '1';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-writer-slot-vars-'));
const projectsDir = path.join(root, 'projects');
const poolDir = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = projectsDir;
process.env.FARMSLOT_POOL_DIR = poolDir;

const project = path.join(projectsDir, 'farmslot-farm');
await mkdir(path.join(project, 'templates', 'worker'), { recursive: true });
await mkdir(poolDir, { recursive: true });
const projectJson = JSON.parse(
  await readFile(path.join(repoRoot, 'projects', 'farmslot-farm', 'project.json'), 'utf-8'),
) as Record<string, unknown>;
projectJson.execution_templates = { sources: [] };
projectJson.vars = { wallet_label: 'shared-wallet', network: 'testnet' };
await writeFile(path.join(project, 'project.json'), JSON.stringify(projectJson, null, 2));
await writeFile(
  path.join(project, 'templates', 'worker', 'fix-bug.md'),
  '# Fixture checklist\n\n- [ ] 1. Run `./mark complete --mark-last`.\n',
);
await writeFile(
  path.join(project, 'templates', 'task-document.md'),
  '## Wallet\n\nwallet={{wallet_label}} upper={{WALLET_LABEL}} network={{network}} url=[{{TICKET_URL}}]\n',
);
const pool = JSON.parse(await readFile(path.join(repoRoot, 'pool', 'farmslot-demo.json'), 'utf-8'));
const slot = pool.slots.find((candidate: { id: string }) => candidate.id === 'demo-ff-1');
// ticket_url is not in the loader's reserved list, but the writer derives TICKET_URL itself.
slot.vars = { wallet_label: 'hl-trader-2', ticket_url: 'https://spoofed.invalid' };
await writeFile(path.join(poolDir, 'farmslot-demo.json'), JSON.stringify(pool, null, 2));

function run(ticket: string): Run {
  return {
    id: 'run-slot-vars',
    familyId: 'family-slot-vars',
    parentRunId: null,
    familyRootTicketOrPr: ticket,
    lane: 'comparison',
    variant: 'slot-vars',
    flowType: 'fix-bug',
    mode: 'autonomous',
    status: 'writing-task',
    project: 'farmslot-farm',
    ticketOrPr: ticket,
    slotId: 'demo-ff-1',
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'sonnet',
      runner: 'fake',
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ticketData: {
      source: 'manual',
      title: 'Slot vars reach the task document',
      description: '',
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
  };
}

test('slot vars win over project vars in task templates and leave derived run values alone', async (t) => {
  let taskFile = '';
  t.after(async () => {
    if (taskFile) await rm(path.dirname(taskFile), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  taskFile = await writeTaskFixture(run(`SLOTVARS-${Date.now()}`));
  assert.match(
    await readFile(taskFile, 'utf-8'),
    /^wallet=hl-trader-2 upper=hl-trader-2 network=testnet url=\[\]$/m,
  );
});
