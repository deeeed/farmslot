// The single changed-file selector shared by the pre-push gate and its tests.
// Mirrors the path filters in .github/workflows/farmslot-quality.yml — do not
// add a second selector elsewhere; extend this table instead.

export const PATH_FILTERS = {
  repo: ['**'],
  command_center: [
    '.github/workflows/farmslot-quality.yml',
    '.prettierrc.json',
    'eslint.config.mjs',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'apps/command-center/**',
    'packages/cli/**',
    'packages/protocol/**',
    'packages/recipe-runner/**',
    'packages/theme/**',
    'services/gateway/**',
    'services/node/**',
  ],
  desktop: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'apps/command-center-desktop/**',
    'apps/command-center/ui/**',
    'packages/protocol/**',
    'packages/theme/**',
  ],
  companion: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'scripts/quality/check-companion-structure.mjs',
    'apps/companion/**',
    'packages/adapter-rn/**',
    'packages/protocol/**',
    'packages/recipe-runner/**',
    'packages/theme/**',
  ],
  docs: [
    '.github/workflows/farmslot-quality.yml',
    '.github/workflows/docs-quality.yml',
    '.prettierrc.json',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'apps/docs/**',
    'docs/reference/**',
    'docs/operations/onboarding.md',
    'packages/protocol/**',
    'scripts/docs/**',
    'scripts/quality/check-gateway-api-docs.mjs',
    'services/gateway/**',
  ],
  cli: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/cli/**',
    'packages/protocol/**',
    'packages/recipe-runner/**',
  ],
  adapter_rn: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/adapter-rn/**',
    'packages/protocol/**',
    'packages/recipe-runner/**',
  ],
  protocol: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
  ],
  recipe_runner: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
    'packages/recipe-runner/**',
  ],
  recipe_cli: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'examples/recipe-library-hello/**',
    'packages/adapter-sdk/**',
    'packages/evidence-viewer/**',
    'packages/protocol/**',
    'packages/recipe-cli/**',
    'packages/recipe-runner/**',
  ],
  evidence_viewer: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
    'packages/adapter-sdk/**',
    'packages/evidence-viewer/**',
    'packages/recipe-runner/**',
  ],
  adapter_sdk: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
    'packages/adapter-sdk/**',
    'packages/recipe-runner/**',
  ],
  adapter_node: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
    'packages/adapter-node/**',
    'packages/adapter-sdk/**',
    'packages/recipe-runner/**',
  ],
  adapter_web: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    // adapter-web's tsconfig extends it.
    'apps/command-center/tsconfig.base.json',
    'packages/adapter-web/**',
  ],
  skills: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/skills/**',
  ],
  theme: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/theme/**',
  ],
  gateway: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
    'services/gateway/**',
  ],
  node: [
    '.github/workflows/farmslot-quality.yml',
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'packages/protocol/**',
    'services/node/**',
  ],
};

// The fast default pre-push lane: the cheap, push-specific meta gates only. It
// deliberately omits repo-wide `format:check` (~40s) and `lint` (~65s) — those
// dominate the wall time and are already covered by pre-commit (eslint --fix +
// prettier on changed files at every commit) and by CI on the PR. Full mode
// (FARMSLOT_FULL_PREPUSH=1) runs the complete `repo` target below.
export const FAST_REPO_STEPS = [
  ['workspace structure', ['yarn', 'quality:structure']],
  ['workspace changelogs', ['yarn', 'quality:changelogs']],
  ['import boundaries', ['yarn', 'quality:imports']],
  ['large-file ratchet', ['yarn', 'quality:large-files']],
  ['swallowed exceptions', ['yarn', 'quality:swallowed-exceptions']],
  ['docs hygiene', ['yarn', 'quality:docs-hygiene']],
  ['orphan probes', ['yarn', 'quality:orphan-probes']],
  ['layer boundaries', ['yarn', 'quality:boundaries']],
  ['function complexity', ['yarn', 'quality:complexity']],
  ['cross-app clones', ['yarn', 'quality:clones']],
  ['loc advisory', ['yarn', 'quality:loc:advisory']],
];

export const TARGET_STEPS = {
  repo: [
    ['format check', ['yarn', 'format:check']],
    ['eslint ratchet', ['yarn', 'lint']],
    ['workspace structure', ['yarn', 'quality:structure']],
    ['workspace changelogs', ['yarn', 'quality:changelogs']],
    ['import boundaries', ['yarn', 'quality:imports']],
    ['large-file ratchet', ['yarn', 'quality:large-files']],
    ['swallowed exceptions', ['yarn', 'quality:swallowed-exceptions']],
    ['docs hygiene', ['yarn', 'quality:docs-hygiene']],
    ['orphan probes', ['yarn', 'quality:orphan-probes']],
    ['layer boundaries', ['yarn', 'quality:boundaries']],
    ['function complexity', ['yarn', 'quality:complexity']],
    ['cross-app clones', ['yarn', 'quality:clones']],
    ['loc advisory', ['yarn', 'quality:loc:advisory']],
  ],
  command_center: [
    ['recipe-runner build', ['yarn', 'workspace', '@farmslot/recipe-runner', 'build']],
    ['command-center quality', ['yarn', '--cwd', 'apps/command-center', 'quality']],
  ],
  desktop: [
    ['desktop tests', ['yarn', 'workspace', '@farmslot/command-center-desktop', 'test']],
    ['desktop UI build', ['yarn', 'workspace', '@farmslot/command-center-desktop', 'build']],
  ],
  companion: [['companion quality', ['yarn', '--cwd', 'apps/companion', 'quality']]],
  docs: [
    ['docs quality', ['yarn', '--cwd', 'apps/docs', 'quality']],
    ['generated gateway API docs', ['yarn', 'quality:gateway-api-docs']],
  ],
  cli: [['cli quality', ['yarn', 'workspace', '@farmslot/cli', 'quality']]],
  adapter_rn: [['adapter-rn quality', ['yarn', 'workspace', '@farmslot/adapter-rn', 'quality']]],
  protocol: [['protocol quality', ['yarn', 'workspace', '@farmslot/protocol', 'quality']]],
  recipe_runner: [
    ['recipe-runner quality', ['yarn', 'workspace', '@farmslot/recipe-runner', 'quality']],
  ],
  recipe_cli: [['recipe-cli quality', ['yarn', 'workspace', '@farmslot/recipe-cli', 'quality']]],
  evidence_viewer: [
    ['evidence-viewer quality', ['yarn', 'workspace', '@farmslot/evidence-viewer', 'quality']],
  ],
  adapter_sdk: [['adapter-sdk quality', ['yarn', 'workspace', '@farmslot/adapter-sdk', 'quality']]],
  adapter_node: [
    ['adapter-node quality', ['yarn', 'workspace', '@farmslot/adapter-node', 'quality']],
  ],
  adapter_web: [['adapter-web quality', ['yarn', 'workspace', '@farmslot/adapter-web', 'quality']]],
  skills: [['skills quality', ['yarn', 'workspace', '@farmslot/skills', 'quality']]],
  theme: [['theme quality', ['yarn', 'workspace', '@farmslot/theme', 'quality']]],
  gateway: [['gateway quality', ['yarn', 'workspace', '@farmslot/gateway', 'quality']]],
  node: [['node quality', ['yarn', 'workspace', '@farmslot/node', 'quality']]],
};

// Pre-push must be a fast pass, not a minutes-long CI mirror. By default run only
// the cheap repo-wide meta gates (structure, changelogs, imports, large-file +
// loc advisories — see FAST_REPO_STEPS); repo-wide format/lint and the
// per-workspace `<ws> quality` (typecheck + tests + build) are deferred. Those
// are CI's job (.github/workflows/farmslot-quality.yml runs the same matrix on
// the PR) and the per-workspace tests also carry a known git-isolation leak;
// format/lint are already enforced per-commit on changed files. Opt into the
// full local mirror with FARMSLOT_FULL_PREPUSH=1.
export const FAST_TARGETS = new Set(['repo']);

export function pathMatches(file, pattern) {
  if (pattern === '**') return true;
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return file === prefix || file.startsWith(`${prefix}/`);
  }
  const regex = new RegExp(
    `^${pattern.replaceAll('/', '\\/').replaceAll('**', '.*').replaceAll('*', '[^/]*')}$`,
  );
  return regex.test(file);
}

export function filterMatches(changedFiles, patterns) {
  return changedFiles.some((file) => patterns.some((pattern) => pathMatches(file, pattern)));
}

/**
 * Deterministic target selection for a changed-file set. Declaration order of
 * PATH_FILTERS is the output order, so repeated calls with the same input
 * always produce the same plan.
 */
export function selectTargets(changedFiles, { full = false } = {}) {
  const matched = Object.entries(PATH_FILTERS)
    .filter(([, patterns]) => filterMatches(changedFiles, patterns))
    .map(([target]) => target);
  const active = full ? matched : matched.filter((target) => FAST_TARGETS.has(target));
  const skipped = full ? [] : matched.filter((target) => !FAST_TARGETS.has(target));
  return { matched, active, skipped };
}

/** In fast mode the repo target runs only the cheap meta gates. */
export function stepsForTarget(target, { full = false } = {}) {
  if (!full && target === 'repo') return FAST_REPO_STEPS;
  return TARGET_STEPS[target] ?? [];
}
