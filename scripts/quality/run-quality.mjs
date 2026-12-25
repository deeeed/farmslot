#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

import { acquireHostLease } from './lib/host-lease.mjs';
import {
  buildTimingArtifact,
  finish,
  isMainModule,
  normalizeTimingsDir,
  renderTimingSummary,
  runTimedSteps,
  writeTimingArtifact,
} from './lib/step-timing.mjs';

export const TIMINGS_ARTIFACT_NAME = 'quality-steps.json';

export const STEPS = [
  [
    'full main CI contracts',
    [
      'node',
      '--test',
      'scripts/quality/full-ci-plan.test.mjs',
      'scripts/quality/full-ci-receipts.test.mjs',
      'scripts/quality/ci-build-state.test.mjs',
      'scripts/quality/ci-local.test.mjs',
      'scripts/quality/nightly-ci-alert.test.mjs',
    ],
  ],
  ['format', ['yarn', 'format:check']],
  ['format scope tests', ['node', '--test', 'scripts/quality/format.test.mjs']],
  ['ESLint cache guard tests', ['node', '--test', 'scripts/quality/check-eslint-ratchet.test.mjs']],
  ['lint', ['yarn', 'lint']],
  ['workspace structure', ['yarn', 'quality:structure']],
  ['workspace changelogs', ['yarn', 'quality:changelogs']],
  ['import boundaries', ['yarn', 'quality:imports']],
  ['cached panel reads', ['yarn', 'quality:cached-panel-reads']],
  [
    'cached panel read guard tests',
    ['node', '--test', 'scripts/quality/check-cached-panel-reads.test.mjs'],
  ],
  ['view-link contract', ['yarn', 'quality:view-links']],
  [
    'view-link contract guard tests',
    ['node', '--test', 'scripts/quality/check-view-link-contract.test.mjs'],
  ],
  ['large-file ratchet', ['yarn', 'quality:large-files']],
  ['type-escape lint', ['yarn', 'lint:type-escapes']],
  ['companion structure', ['yarn', '--cwd', 'apps/companion', 'quality:structure:ci']],
  ['swallowed exceptions', ['yarn', 'quality:swallowed-exceptions']],
  ['docs hygiene', ['yarn', 'quality:docs-hygiene']],
  ['orphan probes', ['yarn', 'quality:orphan-probes']],
  ['layer boundaries', ['yarn', 'quality:boundaries']],
  ['function complexity', ['yarn', 'quality:complexity']],
  ['cross-app clones', ['yarn', 'quality:clones']],
  [
    'deterministic ratchet tests',
    [
      'node',
      '--test',
      'scripts/quality/check-large-files.test.mjs',
      'scripts/quality/check-type-escape-ratchet.test.mjs',
      'scripts/quality/check-companion-structure.test.mjs',
      'scripts/quality/check-workspace-structure.test.mjs',
      'scripts/quality/check-swallowed-exceptions.test.mjs',
      'scripts/quality/check-docs-hygiene.test.mjs',
      'scripts/quality/check-orphan-probes.test.mjs',
      'scripts/quality/check-layer-boundaries.test.mjs',
      'scripts/quality/check-function-complexity.test.mjs',
      'scripts/quality/check-cross-app-clones.test.mjs',
      'scripts/quality/check-bundle-budget.test.mjs',
      'scripts/quality/count-loc-record.test.mjs',
      'scripts/quality/run-typecheck.test.mjs',
    ],
  ],
  ['review-loop validation contract', ['yarn', 'quality:review-loop']],
  // The model-transport CI job runs these same scripts with a pinned tmux.
  ['orchestration regression tests', ['yarn', 'test:orchestration']],
  ['model transport regression tests', ['yarn', 'test:model-transport']],
  ['model startup gate regression tests', ['yarn', 'test:model-startup-gate']],
  [
    'review artifact migration tests',
    [
      'node',
      '--test',
      'scripts/quality/check-review-loop-validation-contract.test.mjs',
      'scripts/validate-cross-review-loop-json.test.mjs',
    ],
  ],
  ['package/service workspace quality', ['yarn', 'quality:workspaces']],
  ['theme quality', ['yarn', 'workspace', '@farmslot/theme', 'quality']],
  ['recipe harness quality', ['yarn', 'workspace', '@farmslot/recipe-runner', 'quality']],
  ['protocol tests', ['yarn', 'test:protocol']],
  ['worker template contract', ['node', 'scripts/quality/worker-terminal-contract.test.cjs']],
  [
    'conventional commit guard tests',
    ['node', '--test', 'scripts/quality/check-conventional-commits.test.mjs'],
  ],
  [
    'package publisher guard tests',
    ['node', '--test', 'scripts/quality/check-farmslot-package-readiness.test.mjs'],
  ],
  [
    'CommonJS/ESM export guard tests',
    ['node', '--test', 'scripts/quality/check-cjs-esm-exports.test.mjs'],
  ],
  [
    'single-canonical worker scripts',
    ['node', '--test', 'scripts/quality/single-canonical-worker-scripts.test.mjs'],
  ],
  [
    'role template mark guard',
    ['node', '--test', 'scripts/quality/role-template-mark-guard.test.mjs'],
  ],
  ['no real tmux in tests', ['node', '--test', 'scripts/quality/no-real-tmux-in-tests.test.mjs']],
  [
    'quality gate instrumentation tests',
    ['node', '--test', 'scripts/quality/run-quality.test.mjs'],
  ],
  [
    'workspace quality instrumentation tests',
    ['node', '--test', 'scripts/quality/run-workspace-quality.test.mjs'],
  ],
  ['host lease tests', ['node', '--test', 'scripts/quality/host-lease.test.mjs']],
  ['step timing lib tests', ['node', '--test', 'scripts/quality/step-timing.test.mjs']],
  ['pre-push path filter tests', ['node', '--test', 'scripts/quality/prepush-quality.test.mjs']],
  [
    'tsx test partition tests',
    [
      'node',
      '--test',
      'scripts/quality/run-tsx-tests.test.mjs',
      'scripts/quality/gateway-ci-shards.test.mjs',
      'scripts/quality/check-node22-parity.test.mjs',
    ],
  ],
  ['worker template lint', ['node', 'scripts/quality/check-worker-template-contract.mjs']],
  ['template variable docs', ['node', 'scripts/quality/check-template-variables-docs.mjs']],
  ['generated gateway API docs', ['node', 'scripts/quality/check-gateway-api-docs.mjs']],
  ['shell script tests', ['bash', 'scripts/tests/run-shell-tests.sh']],
  ['project hook conformance tests', ['yarn', 'test:project-hooks']],
  [
    'runner observability installer tests',
    ['node', '--test', 'scripts/install-runner-observability.test.mjs'],
  ],
  ['recipe runner tests', ['yarn', 'test:recipe-runner']],
  ['ui tests', ['yarn', 'test:ui']],
  ['recipe operational gates', ['yarn', 'test:recipe-operational-gates']],
  ['companion tests', ['yarn', '--cwd', 'apps/companion', 'test:lib']],
  ['typecheck', ['yarn', 'typecheck']],
  ['package readiness', ['yarn', 'packages:publish:check']],
  ['docs build', ['yarn', 'docs:build']],
];

export function runQualitySteps(steps = STEPS, options = {}) {
  return runTimedSteps(steps, { prefix: 'quality', spawn: spawnSync, ...options });
}

export function qualitySummaryLines(records, failure) {
  return renderTimingSummary({ prefix: 'quality', records, failure });
}

export function qualityTimingArtifact(records, failure) {
  return buildTimingArtifact({ kind: 'quality-steps', records, failure });
}

function main() {
  // Pin the timings dir to one absolute path before spawning anything, so every
  // child writes to the same place regardless of its own cwd.
  normalizeTimingsDir();
  acquireHostLease();
  const { records, failure } = runQualitySteps();
  for (const line of qualitySummaryLines(records, failure)) console.log(line);
  const artifactPath = writeTimingArtifact(
    TIMINGS_ARTIFACT_NAME,
    qualityTimingArtifact(records, failure),
  );
  if (artifactPath) console.log(`[quality] timings artifact: ${artifactPath}`);
  finish(failure ? failure.status : 0);
}

if (isMainModule(import.meta.url)) main();
