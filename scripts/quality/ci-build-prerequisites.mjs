import { spawnSync } from 'node:child_process';
import { globSync, rmSync } from 'node:fs';
import path from 'node:path';

import {
  BUILD_RECEIPT,
  buildProjects,
  reusableProjects,
  writeBuildReceipt,
} from './ci-build-state.mjs';

// CI orders package compilers once, rather than recursively invoking build scripts.
const root = process.cwd();
const projects = buildProjects(root);
const reusable = reusableProjects(root, projects);
// A build that fails half-way must not leave a receipt for the output it replaced.
rmSync(path.join(root, BUILD_RECEIPT), { force: true });
// A restored cache can hold dist/ of a package that no longer exists or no longer builds.
// Clear all invalid outputs before compiling so no project can read stale declarations.
const keep = new Set(
  projects
    .filter((project) => reusable.has(project.name))
    .map((project) => path.join(project.dir, 'dist')),
);
for (const dist of globSync('packages/*/dist', { cwd: root }))
  if (!keep.has(dist)) rmSync(path.join(root, dist), { recursive: true, force: true });
for (const project of projects) {
  if (reusable.has(project.name)) {
    console.log(`[ci-build] ${project.name}: reused`);
    continue;
  }
  console.log(`[ci-build] ${project.name}: building`);
  const result = spawnSync('yarn', ['exec', 'tsc', '--project', project.config], {
    cwd: path.join(root, project.dir),
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  if (project.finish) {
    const finishArgs = [
      '../../scripts/finish-dist-build.mjs',
      ...(project.assets ? ['--assets'] : []),
    ];
    const finished = spawnSync(process.execPath, finishArgs, {
      cwd: path.join(root, project.dir),
      stdio: 'inherit',
    });
    if (finished.error) throw finished.error;
    if (finished.status !== 0) process.exit(finished.status ?? 1);
  }
}
writeBuildReceipt(root, projects);
