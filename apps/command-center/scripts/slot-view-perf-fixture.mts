// Seeds prove-slot-view-perf.mjs: the slots of the workbench proof, then a workload the size of a
// busy farm on one of them: 180 finished runs, 120 committed and 80 uncommitted changed files.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const RUNS = 180;
const COMMITTED = 120;
const UNCOMMITTED = 80;

const output = process.argv[2]!;
execFileSync(
  process.execPath,
  ['--import', 'tsx', path.join(import.meta.dirname, 'slot-workbench-proof-fixture.mts'), output],
  { stdio: 'inherit' },
);

const repo = path.join(path.dirname(output), 'wb-chat');
const git = (...args: string[]) =>
  execFileSync(
    'git',
    [
      ...['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false'],
      ...args,
    ],
    { cwd: repo, stdio: 'pipe' },
  );
const source = (index: number) =>
  Array.from({ length: 200 }, (_, line) => `export const value${line} = ${index * line};`);
const file = (index: number) =>
  `packages/part-${index % 10}/src/module-${String(index).padStart(3, '0')}.ts`;
for (let index = 0; index < COMMITTED + UNCOMMITTED; index += 1) {
  const target = path.join(repo, file(index));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${source(index).join('\n')}\n`);
}
// Only these files are committed: the checkout keeps its own uncommitted change.
git('add', 'packages');
git('commit', '-q', '-m', 'many files', '--', 'packages');
for (let index = COMMITTED; index < COMMITTED + UNCOMMITTED; index += 1) {
  const lines = source(index);
  lines.splice(20, 3, '// changed by the worker');
  writeFileSync(path.join(repo, file(index)), `${lines.join('\n')}\n`);
}

const statuses: Run['status'][] = ['completed', 'failed', 'cancelled'];
for (let index = 0; index < RUNS; index += 1) {
  const { id } = createRun({
    flowType: 'dev',
    project: 'workbench-proof',
    ticketOrPr: `PERF-${1000 + index}`,
    mode: 'interactive',
    runner: 'codex',
    transport: 'tmux',
  });
  updateRun(id, {
    slotId: 'wb-chat',
    status: statuses[index % statuses.length]!,
    branch: `feat/perf-${1000 + index}`,
    summary: `Measured run ${index} with a summary as long as an operator usually writes`,
  });
  await persistRunNow(getRun(id)!, 'slot view perf seed');
}
process.exit(0);
