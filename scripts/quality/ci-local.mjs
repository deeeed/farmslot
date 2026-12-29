#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { staleDists, workspacePackages } from '../build-dist-atomic.mjs';

import { compileCacheEnv } from './lib/compile-cache.mjs';
import { acquireHostLease } from './lib/host-lease.mjs';
import { isMainModule, renderTimingSummary, runTimedSteps } from './lib/step-timing.mjs';
import { formatCheckCommand } from './format.mjs';

/** The repository quality job and workers call this same check list. */
export const CI_PARITY_STEPS = [
  ['format', ['yarn', 'format:check']],
  ['lint', ['yarn', 'lint']],
  ['workspace structure', ['yarn', 'quality:structure']],
  ['workspace changelogs', ['yarn', 'quality:changelogs']],
  ['method matrix', ['yarn', 'quality:method-matrix']],
  ['authorization', ['yarn', 'quality:authorization']],
  ['retired scripts', ['yarn', 'quality:retired-scripts']],
  ['import boundaries', ['yarn', 'quality:imports']],
  ['offline-first reads', ['yarn', 'quality:cached-panel-reads']],
  [
    'offline-first read guard tests',
    ['node', '--test', 'scripts/quality/check-cached-panel-reads.test.mjs'],
  ],
  ['view-link contract', ['yarn', 'quality:view-links']],
  [
    'view-link contract guard tests',
    ['node', '--test', 'scripts/quality/check-view-link-contract.test.mjs'],
  ],
  [
    'model transport module load',
    [
      'env',
      'TSX_TSCONFIG_PATH=services/gateway/tsconfig.json',
      'node',
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "await import('./.agents/skills/tmux-model-driver/scripts/native-evidence.mjs')",
    ],
  ],
  [
    'canary outcome tests',
    [
      'env',
      'TSX_TSCONFIG_PATH=services/gateway/tsconfig.json',
      'node',
      '--import',
      'tsx',
      '--test',
      'scripts/runner-validation/canary/outcome.test.mts',
      'scripts/runner-validation/canary/perf-trend.test.mts',
      'scripts/runner-validation/canary/proofs.test.mts',
    ],
  ],
  ['large files', ['yarn', 'quality:large-files']],
  ['swallowed exceptions', ['yarn', 'quality:swallowed-exceptions']],
  ['docs hygiene', ['yarn', 'quality:docs-hygiene']],
  ['orphan probes', ['yarn', 'quality:orphan-probes']],
  ['layer boundaries', ['yarn', 'quality:boundaries']],
  ['function complexity', ['yarn', 'quality:complexity']],
  ['cross-app clones', ['yarn', 'quality:clones']],
  ['project hook conformance', ['yarn', 'test:project-hooks']],
];

/** Check every changed file in every workspace against the repository ignore rules. */
export function ciParitySteps(files, cwd) {
  const format = files ? formatCheckCommand(files, cwd) : CI_PARITY_STEPS[0][1];
  const affected = (prefixes) =>
    !files || files.some((file) => prefixes.some((prefix) => file.startsWith(prefix)));
  const reviewPolicy = affected([
    'services/gateway/src/review/',
    'services/gateway/src/review-workspaces/',
    'projects/farmslot-farm/templates/worker/',
    'templates/worker/',
  ])
    ? [
        [
          'static review execution guard',
          [
            'node',
            'scripts/quality/run-tsx-tests.mjs',
            '--cwd',
            'services/gateway',
            '--tsconfig',
            'tsconfig.json',
            'src/review/static-review-execution.test.ts',
          ],
        ],
      ]
    : [];
  const deterministic = affected([
    'packages/agent-runtime/scripts/worker-terminal-contract.cjs',
    'packages/agent-runtime/test/deterministic-checks',
    'packages/agent-runtime/test/git-fixtures',
    'services/gateway/src/tasks/worker-terminal-contract',
    'services/gateway/src/tasks/deterministic-checks',
    'services/gateway/src/tasks/acceptance-terminal-contract',
    'services/gateway/src/tasks/writer',
  ])
    ? [
        [
          'deterministic receipt guard',
          [
            'node',
            '--test',
            '--test-concurrency=2',
            'packages/agent-runtime/test/deterministic-checks*.test.cjs',
          ],
        ],
      ]
    : [];
  // The native host runs as a separate process, so no import ties its files to this test.
  const wireBudget = affected([
    'packages/agent-runtime/src/native/',
    'packages/protocol/src/',
    'scripts/runner-validation/fixtures/wire-budget-claude.cjs',
    'services/gateway/src/server',
    'services/gateway/src/resources/',
    'services/gateway/src/runners/native/',
  ])
    ? [
        [
          'wire budget',
          [
            'node',
            'scripts/quality/run-tsx-tests.mjs',
            '--cwd',
            'services/gateway',
            '--tsconfig',
            'tsconfig.json',
            'src/server/wire-budget.test.ts',
          ],
        ],
      ]
    : [];
  const formatSteps = format ? [['format', format]] : [];
  const offlineReadsChanged = affected([
    'apps/command-center/',
    'apps/companion/',
    'packages/protocol/src/',
    'packages/review-dispatch/src/',
    'scripts/quality/check-cached-panel-reads',
    'scripts/quality/offline-reads-baseline.json',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
  ]);
  const viewLinksChanged = affected([
    'apps/command-center/ui/src/',
    'apps/command-center-desktop/src/',
    'apps/companion/src/',
    'packages/protocol/src/surfaces/',
    'scripts/quality/check-view-link-contract',
  ]);
  const guards = CI_PARITY_STEPS.slice(1).filter(
    ([name]) =>
      (offlineReadsChanged ||
        (name !== 'offline-first reads' && name !== 'offline-first read guard tests')) &&
      (viewLinksChanged ||
        (name !== 'view-link contract' && name !== 'view-link contract guard tests')),
  );
  return [...formatSteps, ...reviewPolicy, ...deterministic, ...wireBudget, ...guards];
}

/**
 * Local-only checks that run before the parity guards. CI builds every dist/ fresh and checks
 * release notes on the pushed diff; a local checkout has neither, so:
 * - the branch's release notes, committed or not, against origin/main: a missing `.changes/`
 *   fragment fails here instead of at push or in CI;
 * - workspace packages whose dist/ was not built from their current inputs (after a merge or a
 *   source edit) are rebuilt with build-dist-atomic, so tests and typechecks that import them do
 *   not run against a stale or half-built dist/.
 */
export function localPreflightSteps(files, cwd) {
  const steps = [];
  if (files)
    steps.push([
      'branch release notes',
      ['node', 'scripts/quality/check-workspace-changelogs.mjs', '--pr-diff', '--working-tree'],
    ]);
  const built = [...workspacePackages(cwd)]
    .filter(([, { dir, pkg }]) => pkg.scripts?.build && existsSync(path.join(dir, 'dist')))
    .map(([name]) => name);
  const stale = staleDists(cwd, built);
  if (stale.length > 0)
    steps.push([
      'refresh stale workspace dist',
      ['node', 'scripts/build-dist-atomic.mjs', cwd, ...stale],
    ]);
  return steps;
}

function changedFiles(cwd) {
  const eventFile = process.env.GITHUB_EVENT_PATH;
  const event =
    eventFile && existsSync(eventFile) ? JSON.parse(readFileSync(eventFile, 'utf8')) : null;
  const base = process.env.FARMSLOT_CI_BASE_REF ?? event?.pull_request?.base?.sha ?? 'origin/main';
  const diff = spawnSync('git', ['diff', '--name-only', '-z', base], { cwd, encoding: 'utf8' });
  if (diff.status !== 0) return null; // Shallow/standalone checkouts get the full format guard.
  const untracked = spawnSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd,
    encoding: 'utf8',
  });
  if (untracked.status !== 0) throw new Error('Cannot enumerate local CI inputs');
  return [...new Set((diff.stdout + untracked.stdout).split('\0').filter(Boolean))];
}

if (isMainModule(import.meta.url)) {
  const cwd = process.cwd();
  Object.assign(process.env, compileCacheEnv());
  acquireHostLease();
  const files = changedFiles(cwd);
  const steps = [...localPreflightSteps(files, cwd), ...ciParitySteps(files, cwd)];
  const { records, failure } = runTimedSteps(steps, {
    prefix: 'ci-local',
    spawn: spawnSync,
    cwd,
  });
  for (const line of renderTimingSummary({ prefix: 'ci-local', records, failure }))
    console.log(line);
  process.exitCode = failure?.status ?? 0;
}
