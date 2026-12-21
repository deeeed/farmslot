#!/usr/bin/env node
/**
 * Fast local Node 22 CI parity runner for CI contract checks (`checks-7` /
 * `ci-selection-contracts`) and dependency-affected Companion tsx tests,
 * catching Node 22 `tsx` async-loader timing regressions locally before pushing.
 *
 * Non-breaking when Node 22 is absent unless `--require` is passed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { compileCacheEnv } from './lib/compile-cache.mjs';
import { discoverNode22, envWithNodeBin, NODE22_BIN_ENV } from './lib/node22-runtime.mjs';
import { finish, isMainModule, renderTimingSummary, runTimedSteps } from './lib/step-timing.mjs';
import { readGraph, selectAffectedTests } from './affected-tests.mjs';
import { CI_SELECTION_CONTRACT_TESTS } from './pr-ci-plan.mjs';
import {
  affectedWorkspaceNames,
  isCiControlFile,
  runtimeImpactFiles,
  workspaceTestCatalog,
} from './workspace-test-targets.mjs';

const CHECKS7_PREFIXES = ['scripts/quality/', '.github/'];
const COMPANION_DIR_PREFIX = 'apps/companion/';

export function parseNode22Args(argv) {
  let checks7 = false;
  let companion = false;
  let all = false;
  let requireNode22 = false;
  let printBin = false;
  let command = null;
  const companionTargets = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      command = argv.slice(i + 1);
      break;
    }
    if (arg === '--checks7' || arg === '--ci-contracts') {
      checks7 = true;
      continue;
    }
    if (arg === '--companion') {
      companion = true;
      continue;
    }
    if (arg === '--all') {
      all = true;
      continue;
    }
    if (arg === '--require') {
      requireNode22 = true;
      continue;
    }
    if (arg === '--print-bin') {
      printBin = true;
      continue;
    }
    if (companion && !arg.startsWith('-')) {
      companionTargets.push(arg);
      continue;
    }
    throw new Error(
      `Unknown flag: ${arg}. Usage: check-node22-parity.mjs [--checks7] [--companion [paths...]] [--all] [--require] [--print-bin] [-- <cmd...>]`,
    );
  }
  if (command && command.length === 0) {
    throw new Error('-- requires a command to execute under Node 22');
  }
  return { checks7, companion, companionTargets, all, requireNode22, printBin, command };
}

function repoFiles(cwd) {
  const tracked = spawnSync('git', ['ls-files', '-z'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (tracked.status !== 0) return null;
  const untracked = spawnSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (untracked.status !== 0) return null;
  return [...new Set((tracked.stdout + untracked.stdout).split('\0').filter(Boolean))].filter(
    (file) => existsSync(path.join(cwd, file)),
  );
}

const COMPANION_WORKSPACE_NAME = '@farmslot/mobile';

function companionDependencyWorkspaces(workspaces) {
  const byName = new Map(workspaces.map((ws) => [ws.name, ws]));
  const kept = new Set();
  const stack = [COMPANION_WORKSPACE_NAME];
  while (stack.length > 0) {
    const name = stack.pop();
    if (kept.has(name)) continue;
    const ws = byName.get(name);
    if (!ws) continue;
    kept.add(name);
    for (const dep of ws.dependencies ?? []) stack.push(dep);
  }
  return workspaces.filter((ws) => kept.has(ws.name));
}

/**
 * Use PR CI's dependency-aware test selector to find every Companion `.test.ts`
 * file affected by `changedFiles` (direct edits, indirect imports, or upstream
 * workspace dependencies like `@farmslot/theme` / `@farmslot/review-dispatch`).
 * Scopes graph parsing to Companion and its transitive workspace dependencies
 * so non-Companion edits exit in milliseconds.
 */
export function selectAffectedCompanionRoots(changedFiles, cwd) {
  if (!changedFiles) return ['src'];
  if (changedFiles.length === 0) return [];
  const workspaces = workspaceTestCatalog(cwd);
  const impact = runtimeImpactFiles(changedFiles);
  const touchesCompanion =
    changedFiles.some((file) => file.startsWith(COMPANION_DIR_PREFIX) || isCiControlFile(file)) ||
    affectedWorkspaceNames(workspaces, impact).has(COMPANION_WORKSPACE_NAME);
  if (!touchesCompanion) return [];
  const files = repoFiles(cwd);
  if (!files) return ['src'];
  const scopedWorkspaces = companionDependencyWorkspaces(workspaces);
  const prefixes = scopedWorkspaces.map((ws) => `${ws.dir}/`);
  const scopedFiles = files.filter(
    (file) => prefixes.some((prefix) => file.startsWith(prefix)) || !file.includes('/'),
  );
  const graph = readGraph(cwd, scopedFiles, scopedWorkspaces);
  const selected = selectAffectedTests({
    files: scopedFiles,
    changed: changedFiles,
    workspaces: scopedWorkspaces,
    graph,
  });
  return selected
    .filter((file) => file.startsWith(COMPANION_DIR_PREFIX) && file.endsWith('.test.ts'))
    .map((file) => file.slice(COMPANION_DIR_PREFIX.length))
    .sort();
}

/** Build the Node 22 parity steps for explicit flags or changed files. */
export function buildNode22Steps(
  { checks7, companion, companionTargets = [], all, command },
  changedFiles,
  nodeBin,
  { cwd = process.cwd(), selectCompanion = selectAffectedCompanionRoots } = {},
) {
  if (command) return [['custom Node 22 command', command]];
  const explicit = all || checks7 || companion;
  const touchesChecks7 =
    changedFiles === null ||
    changedFiles.some((file) => CHECKS7_PREFIXES.some((prefix) => file.startsWith(prefix)));

  const runChecks7 = all || checks7 || (!explicit && touchesChecks7);
  const companionRoots =
    companionTargets.length > 0
      ? companionTargets
      : all || companion
        ? ['src']
        : selectCompanion(changedFiles, cwd);

  const steps = [];
  if (runChecks7) {
    steps.push([
      'checks-7 CI contracts (Node 22)',
      [nodeBin, '--test', ...CI_SELECTION_CONTRACT_TESTS],
    ]);
  }
  if (companionRoots.length > 0) {
    steps.push([
      'companion tsx suite (Node 22)',
      [
        'env',
        'METRO_PORT=41234',
        nodeBin,
        'scripts/quality/run-tsx-tests.mjs',
        '--cwd',
        'apps/companion',
        '--tsconfig',
        'tsconfig.json',
        '--workers',
        '4',
        ...companionRoots,
      ],
    ]);
  }
  return steps;
}

function changedFilesFromBase(cwd) {
  const eventFile = process.env.GITHUB_EVENT_PATH;
  const event =
    eventFile && existsSync(eventFile) ? JSON.parse(readFileSync(eventFile, 'utf8')) : null;
  const base = process.env.FARMSLOT_CI_BASE_REF ?? event?.pull_request?.base?.sha ?? 'origin/main';
  const diff = spawnSync('git', ['diff', '--name-only', '-z', base], { cwd, encoding: 'utf8' });
  if (diff.status !== 0) return null;
  const untracked = spawnSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd,
    encoding: 'utf8',
  });
  if (untracked.status !== 0) return null;
  return [...new Set((diff.stdout + untracked.stdout).split('\0').filter(Boolean))];
}

function main() {
  let options;
  let runtime;
  try {
    options = parseNode22Args(process.argv.slice(2));
    runtime = discoverNode22(process.env);
  } catch (error) {
    console.error(`[node22-parity] ${error instanceof Error ? error.message : String(error)}`);
    finish(1);
    return;
  }

  if (!runtime) {
    if (options.printBin) {
      finish(options.requireNode22 ? 1 : 0);
      return;
    }
    const msg = `[node22-parity] Node 22 not found (set ${NODE22_BIN_ENV} or install Node 22 via asdf); ${options.requireNode22 ? 'failing because --require was set.' : 'skipping.'}`;
    if (options.requireNode22) console.error(msg);
    else console.log(msg);
    finish(options.requireNode22 ? 1 : 0);
    return;
  }

  if (options.printBin) {
    console.log(runtime.nodeBin);
    finish(0);
    return;
  }

  const cwd = process.cwd();
  const explicit = options.all || options.checks7 || options.companion || Boolean(options.command);
  const changed = explicit ? [] : changedFilesFromBase(cwd);
  const steps = buildNode22Steps(options, changed, runtime.nodeBin, { cwd });
  if (steps.length === 0) {
    console.log(
      '[node22-parity] No Companion or CI-contract changes detected; pass --companion, --checks7, --all, or -- <cmd>.',
    );
    finish(0);
    return;
  }

  const env = envWithNodeBin({ ...process.env, ...compileCacheEnv() }, runtime);
  console.log(
    `[node22-parity] using ${runtime.nodeBin} (v${runtime.version}, source=${runtime.source})`,
  );
  const { records, failure } = runTimedSteps(steps, {
    prefix: 'node22-parity',
    spawn: (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env }),
    cwd,
  });
  for (const line of renderTimingSummary({ prefix: 'node22-parity', records, failure })) {
    console.log(line);
  }
  finish(failure?.status ?? 0);
}

if (isMainModule(import.meta.url)) main();
