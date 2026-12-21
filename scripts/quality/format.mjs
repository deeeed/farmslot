#!/usr/bin/env node
/**
 * The one Prettier entry point: `yarn format`, `yarn format:check`, the pre-push gate and CI all
 * run it from the repository root, against the root `.prettierignore`.
 *
 *   node scripts/quality/format.mjs --check            every file git does not ignore
 *   node scripts/quality/format.mjs --check <file...>  those files only
 *   node scripts/quality/format.mjs --write            rewrite instead of check
 */
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule } from './lib/step-timing.mjs';

const FORMAT_SCRIPT = 'scripts/quality/format.mjs';
/** Files below which a second Prettier process costs more than it saves. */
const MIN_FILES_PER_PROCESS = 100;
const MAX_PROCESSES = 4;

/**
 * Deleted files have nothing to check, and Prettier exits 2 on a symlink argument. A file below a
 * symlinked directory, or outside `root`, is left out too: it is not a file of this checkout.
 */
function formattableFiles(files, root) {
  const resolvedRoot = path.resolve(root);
  const linked = new Map([[resolvedRoot, false]]);
  const isLinked = (dir) => {
    if (!linked.has(dir)) {
      const own = lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
      linked.set(dir, isLinked(path.dirname(dir)) || own);
    }
    return linked.get(dir);
  };
  return files.filter((file) => {
    const absolute = path.resolve(resolvedRoot, file);
    const rel = path.relative(resolvedRoot, absolute);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
      return false;
    return (
      !isLinked(path.dirname(absolute)) && lstatSync(absolute, { throwIfNoEntry: false })?.isFile()
    );
  });
}

/**
 * The check CI and the pre-push gate run on changed files; null when there is nothing to check.
 * Paths are absolute: the PR planner reads a repo-relative test file in a command as a test it runs.
 */
export function formatCheckCommand(files, root) {
  const formattable = formattableFiles(files, root);
  if (!formattable.length) return null;
  return ['node', FORMAT_SCRIPT, '--check', ...formattable.map((file) => path.resolve(root, file))];
}

/** Tracked files plus new ones: git leaves out dist/ and other ignored output. */
function repositoryFiles(root) {
  const listed = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0)
    throw new Error(`Cannot list repository files: ${listed.stderr || listed.error?.message}`);
  return [...new Set(listed.stdout.split('\0').filter(Boolean))];
}

function runPrettier(prettier, args, root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [prettier, ...args], { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main(argv, root) {
  const [mode, ...requested] = argv;
  if (mode !== '--check' && mode !== '--write')
    throw new Error(`Usage: node ${FORMAT_SCRIPT} --check|--write [file...]`);
  const files = formattableFiles(requested.length ? requested : repositoryFiles(root), root);
  const commandCenter = fileURLToPath(
    new URL('../../apps/command-center/package.json', import.meta.url),
  );
  const prettier = createRequire(commandCenter).resolve('prettier/bin/prettier.cjs');
  const processes = Math.min(
    MAX_PROCESSES,
    availableParallelism(),
    Math.ceil(files.length / MIN_FILES_PER_PROCESS),
  );
  const options = [mode, '--ignore-unknown', '--log-level', 'warn'];
  options.push('--ignore-path', path.join(root, '.prettierignore'));
  const statuses = await Promise.all(
    Array.from({ length: processes }, (_, index) => {
      const share = files.filter((_file, position) => position % processes === index);
      return runPrettier(prettier, [...options, '--', ...share], root);
    }),
  );
  const status = Math.max(0, ...statuses);
  if (status === 0) console.log(`[format] ${files.length} file(s) passed prettier ${mode}`);
  else console.error('[format] failed; `yarn format` rewrites unformatted files');
  return status;
}

if (isMainModule(import.meta.url))
  process.exitCode = await main(process.argv.slice(2), process.cwd());
