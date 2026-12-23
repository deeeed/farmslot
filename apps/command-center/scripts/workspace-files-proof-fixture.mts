// Seeds the workspaces of prove-workspace-files.mjs: a 50,000-file repository with a run in it, a
// plain directory, and a repository that only the second machine's node serves.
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
const LINES = `${Array.from({ length: 200 }, (_, index) => `line ${index + 1};`).join('\n')}\n`;

function write(repo: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), content);
  }
}
function commit(repo: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git(
    ...['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false'],
    ...['commit', '-q', '-m', 'first'],
  );
}

const big = path.join(root, 'files-git');
for (let folder = 0; folder < 500; folder++) {
  const at = path.join(big, `src/part-${folder}`);
  mkdirSync(at, { recursive: true });
  for (let file = 0; file < 100; file++) writeFileSync(path.join(at, `module-${file}.ts`), '');
}
write(big, {
  '.gitignore': '.task/\n',
  'docs/slot-guide.md': LINES,
  'src/slot-view-data.ts': LINES,
  'src/unsaved-file.ts': LINES,
});
commit(big);
write(big, { '.task/dev/proof/TASK.md': '# Proof\n\n- [ ] Look\n' });

const plain = path.join(root, 'files-plain');
write(plain, { 'notes/plain-note.md': LINES, 'node_modules/dep/index.js': '' });
const remote = path.join(root, 'files-remote');
write(remote, { 'src/remote-module.ts': LINES });
commit(remote);

const { id } = createRun({
  flowType: 'dev',
  project: 'files-proof',
  ticketOrPr: 'files-git',
  mode: 'interactive',
});
updateRun(id, { slotId: 'files-git', status: 'monitoring' });
await persistRunNow(getRun(id)!, 'workspace files proof seed');
writeFileSync(
  statusFile,
  JSON.stringify({
    slots: [
      {
        slot: 'files-git',
        machine: process.env.FILES_PROOF_MACHINE,
        project: 'files-proof',
        repo: big,
        session: 'files-git',
        current_run_id: id,
        task_file: path.join(big, '.task/dev/proof/TASK.md'),
        current_flow_type: 'dev',
        lifecycle: 'busy',
        phase: 'working',
        agent: 'working',
      },
    ],
  }),
);
writeFileSync(output, JSON.stringify({ run: id }));
process.exit(0);
