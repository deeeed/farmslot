import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  formatLockstepChangelogEntry,
  formatPublishCommands,
  maxBump,
  orderingDependenciesOf,
  resolveLockstepCohort,
  sortWorkspacesTopologically,
  workspaceDependenciesOf,
} from './lib/lockstep-cohort.mjs';
import { GATEWAY_API_DOC } from './lib/release-only.mjs';
import { loadWorkspacePackages } from './lib/workspace-utils.mjs';
import { buildProposal } from './curate-changelog.mjs';
import { applyCut, planCut, validateProposal } from './cut-release.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function makeChangelog(name, bullets = []) {
  const lines = [
    '# Changelog',
    '',
    `All notable changes to \`${name}\` are tracked here.`,
    '',
    '## Unreleased',
    '',
    ...(bullets.length > 0
      ? bullets.map((bullet) => `- ${bullet}`)
      : [
          '- Active-development baseline; add user-facing changes here before release or package publication.',
        ]),
    '',
  ];
  return lines.join('\n');
}

function createTempMonorepo(t, specs, { protocolVersion = '0.10.0' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-lockstep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'farmslot-fixture',
        private: true,
        workspaces: ['packages/*', 'services/*', 'apps/*', 'apps/command-center/ui'],
      },
      null,
      2,
    )}\n`,
  );

  for (const spec of specs) {
    const dir = path.join(root, spec.dir);
    mkdirSync(dir, { recursive: true });
    const manifest = {
      name: spec.name,
      version: spec.version ?? '0.1.0',
      ...(spec.private ? { private: true } : {}),
      ...(spec.dependencies ? { dependencies: spec.dependencies } : {}),
      ...(spec.peerDependencies ? { peerDependencies: spec.peerDependencies } : {}),
      ...(spec.optionalDependencies ? { optionalDependencies: spec.optionalDependencies } : {}),
      ...(spec.devDependencies ? { devDependencies: spec.devDependencies } : {}),
    };
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(path.join(dir, 'CHANGELOG.md'), makeChangelog(spec.name, spec.unreleased ?? []));
    for (const [fragmentName, content] of Object.entries(spec.fragments ?? {})) {
      mkdirSync(path.join(dir, '.changes'), { recursive: true });
      writeFileSync(path.join(dir, '.changes', fragmentName), content);
    }
  }

  if (specs.some((spec) => spec.dir === 'packages/protocol')) {
    mkdirSync(path.join(root, 'packages/protocol/src'), { recursive: true });
    writeFileSync(
      path.join(root, 'packages/protocol/src/version.ts'),
      `export const PROTOCOL_VERSION = '${protocolVersion}';\n`,
    );
    const gatewayDocPath = path.join(root, GATEWAY_API_DOC);
    mkdirSync(path.dirname(gatewayDocPath), { recursive: true });
    writeFileSync(gatewayDocPath, `# Gateway API\n\nProtocol version: \`${protocolVersion}\`\n`);
  }

  return root;
}

function assertTopologicalOrder(packages, orderedDirs) {
  const indexByName = new Map();
  orderedDirs.forEach((dir, index) => {
    const pkg = packages.get(dir);
    assert.ok(pkg, `missing package for ${dir}`);
    indexByName.set(pkg.name, index);
  });
  for (const dir of orderedDirs) {
    const pkg = packages.get(dir);
    const pkgIndex = indexByName.get(pkg.name);
    for (const depName of orderingDependenciesOf(pkg)) {
      if (!indexByName.has(depName)) continue;
      assert.ok(
        indexByName.get(depName) < pkgIndex,
        `${depName} (index ${indexByName.get(depName)}) must precede ${pkg.name} (index ${pkgIndex})`,
      );
    }
  }
}

test('single-package protocol bump propagates transitively across real Farmslot publishable packages', () => {
  const packages = loadWorkspacePackages(repoRoot);
  const cohort = resolveLockstepCohort(packages, new Map([['packages/protocol', 'minor']]));

  const expectedCohort = [
    'packages/protocol',
    'packages/recipe-runner',
    'packages/adapter-sdk',
    'packages/adapter-node',
    'packages/agent-runtime',
    'packages/adapter-rn',
    'packages/adapter-web',
    'packages/capabilities',
    'packages/handoff',
    'packages/recipe-cli',
    'packages/review-dispatch',
    'packages/skills',
  ];

  assert.deepEqual([...cohort.orderedDirs].sort(), [...expectedCohort].sort());
  assert.equal(cohort.bumpsByDir.get('packages/protocol'), 'minor');
  for (const dir of expectedCohort) {
    if (dir === 'packages/protocol') continue;
    assert.equal(cohort.bumpsByDir.get(dir), 'patch', `${dir} should get a lockstep patch bump`);
    assert.ok(cohort.propagatedDirs.has(dir), `${dir} should be marked as propagated`);
  }

  // Unrelated publishable packages and all private packages stay out of the cohort.
  for (const excluded of [
    'packages/capture-helper',
    'packages/pi-extension',
    'packages/cli',
    'packages/credential-store',
    'packages/local-store',
    'packages/run-bundle',
    'packages/slot-config',
    'packages/theme',
    'services/gateway',
    'apps/command-center',
    'apps/command-center/ui',
    'apps/companion',
  ]) {
    assert.ok(!cohort.orderedDirs.includes(excluded), `${excluded} must not be in cohort`);
    assert.ok(!cohort.publishOrder.includes(excluded), `${excluded} must not be in publishOrder`);
  }

  assertTopologicalOrder(packages, cohort.orderedDirs);
  assertTopologicalOrder(packages, cohort.publishOrder);
});

test('bundled skills and their runtime scripts stay in one release cohort', () => {
  const packages = loadWorkspacePackages(repoRoot);
  const runtime = packages.get('packages/agent-runtime');
  assert.ok(workspaceDependenciesOf(runtime).includes('@farmslot/skills'));
  const cohort = resolveLockstepCohort(packages, new Map([['packages/skills', 'patch']]));
  assert.equal(cohort.bumpsByDir.get('packages/agent-runtime'), 'patch');
  assert.ok(
    cohort.publishOrder.indexOf('packages/agent-runtime') <
      cohort.publishOrder.indexOf('packages/skills'),
  );
});

test('mid-graph bump propagates only to transitive publishable dependents', () => {
  const packages = loadWorkspacePackages(repoRoot);
  const cohort = resolveLockstepCohort(packages, new Map([['packages/adapter-sdk', 'patch']]));

  const expected = [
    'packages/adapter-sdk',
    'packages/adapter-node',
    'packages/agent-runtime',
    'packages/adapter-rn',
    'packages/adapter-web',
    'packages/recipe-cli',
    'packages/review-dispatch',
    'packages/skills',
  ];
  assert.deepEqual([...cohort.orderedDirs].sort(), [...expected].sort());
  for (const untouched of [
    'packages/protocol',
    'packages/recipe-runner',
    'packages/capabilities',
    'packages/handoff',
    'packages/capture-helper',
    'packages/pi-extension',
  ]) {
    assert.ok(!cohort.orderedDirs.includes(untouched), `${untouched} should not be bumped`);
  }
  assertTopologicalOrder(packages, cohort.orderedDirs);
});

test('propagates across dependencies, peerDependencies, and optionalDependencies with workspace: ranges only', () => {
  const packages = new Map([
    ['packages/core', { name: '@farmslot/core', version: '1.0.0' }],
    [
      'packages/dep-star',
      {
        name: '@farmslot/dep-star',
        version: '1.0.0',
        dependencies: { '@farmslot/core': 'workspace:*' },
      },
    ],
    [
      'packages/peer-caret',
      {
        name: '@farmslot/peer-caret',
        version: '1.0.0',
        peerDependencies: { '@farmslot/dep-star': 'workspace:^' },
      },
    ],
    [
      'packages/opt-tilde',
      {
        name: '@farmslot/opt-tilde',
        version: '1.0.0',
        optionalDependencies: { '@farmslot/peer-caret': 'workspace:~' },
      },
    ],
    [
      'packages/dev-only',
      {
        name: '@farmslot/dev-only',
        version: '1.0.0',
        devDependencies: { '@farmslot/core': 'workspace:*' },
      },
    ],
    [
      'packages/pinned-semver',
      {
        name: '@farmslot/pinned-semver',
        version: '1.0.0',
        dependencies: { '@farmslot/core': '^1.0.0' },
      },
    ],
    [
      'packages/private-consumer',
      {
        name: '@farmslot/private-consumer',
        version: '1.0.0',
        private: true,
        dependencies: { '@farmslot/core': 'workspace:*', '@farmslot/opt-tilde': 'workspace:*' },
      },
    ],
  ]);

  const cohort = resolveLockstepCohort(packages, new Map([['packages/core', 'patch']]));
  assert.deepEqual(cohort.orderedDirs, [
    'packages/core',
    'packages/dep-star',
    'packages/peer-caret',
    'packages/opt-tilde',
  ]);
  assert.ok(!cohort.orderedDirs.includes('packages/dev-only'));
  assert.ok(!cohort.orderedDirs.includes('packages/pinned-semver'));
  assert.ok(!cohort.orderedDirs.includes('packages/private-consumer'));
  assert.deepEqual(formatPublishCommands(packages, cohort.publishOrder), [
    'yarn workspace @farmslot/core npm publish',
    'yarn workspace @farmslot/dep-star npm publish',
    'yarn workspace @farmslot/peer-caret npm publish',
    'yarn workspace @farmslot/opt-tilde npm publish',
  ]);
});

test('explicit minor and major bumps on dependents are never downgraded to patch', () => {
  assert.equal(maxBump('minor', 'patch'), 'minor');
  assert.equal(maxBump('major', 'patch'), 'major');
  assert.equal(maxBump('patch', 'minor'), 'minor');
  assert.equal(maxBump('patch', 'major'), 'major');

  const packages = new Map([
    ['packages/protocol', { name: '@farmslot/protocol', version: '0.95.0' }],
    [
      'packages/adapter-sdk',
      {
        name: '@farmslot/adapter-sdk',
        version: '0.31.8',
        dependencies: { '@farmslot/protocol': 'workspace:*' },
      },
    ],
    [
      'packages/agent-runtime',
      {
        name: '@farmslot/agent-runtime',
        version: '0.53.0',
        dependencies: {
          '@farmslot/protocol': 'workspace:*',
          '@farmslot/adapter-sdk': 'workspace:*',
        },
      },
    ],
    [
      'packages/skills',
      {
        name: '@farmslot/skills',
        version: '0.15.0',
        dependencies: { '@farmslot/agent-runtime': 'workspace:*' },
      },
    ],
  ]);

  const cohort = resolveLockstepCohort(
    packages,
    new Map([
      ['packages/protocol', 'patch'],
      ['packages/adapter-sdk', 'minor'],
      ['packages/agent-runtime', 'major'],
    ]),
  );

  assert.equal(cohort.bumpsByDir.get('packages/protocol'), 'patch');
  assert.equal(cohort.bumpsByDir.get('packages/adapter-sdk'), 'minor');
  assert.equal(cohort.bumpsByDir.get('packages/agent-runtime'), 'major');
  assert.equal(cohort.bumpsByDir.get('packages/skills'), 'patch');
  assert.deepEqual([...cohort.propagatedDirs], ['packages/skills']);
  assert.deepEqual(cohort.orderedDirs, [
    'packages/protocol',
    'packages/adapter-sdk',
    'packages/agent-runtime',
    'packages/skills',
  ]);
});

test('sortWorkspacesTopologically orders dependencies first even on subsets and rejects cycles', () => {
  const packages = new Map([
    ['packages/a', { name: '@farmslot/a', version: '0.1.0' }],
    [
      'packages/b',
      { name: '@farmslot/b', version: '0.1.0', dependencies: { '@farmslot/a': 'workspace:*' } },
    ],
    [
      'packages/c',
      { name: '@farmslot/c', version: '0.1.0', peerDependencies: { '@farmslot/b': 'workspace:*' } },
    ],
  ]);

  assert.deepEqual(sortWorkspacesTopologically(packages, ['packages/c', 'packages/a']), [
    'packages/a',
    'packages/c',
  ]);

  const cyclic = new Map([
    [
      'packages/x',
      { name: '@farmslot/x', version: '0.1.0', dependencies: { '@farmslot/y': 'workspace:*' } },
    ],
    [
      'packages/y',
      {
        name: '@farmslot/y',
        version: '0.1.0',
        optionalDependencies: { '@farmslot/x': 'workspace:*' },
      },
    ],
  ]);
  assert.throws(
    () => sortWorkspacesTopologically(cyclic, ['packages/x', 'packages/y']),
    /dependency cycle through @farmslot\/(x|y)/,
  );
});

test('planCut and applyCut propagate lockstep patch bumps, preserve higher bumps, keep private packages out, and print topological publish commands', (t) => {
  const root = createTempMonorepo(
    t,
    [
      {
        dir: 'packages/protocol',
        name: '@farmslot/protocol',
        version: '0.10.0',
        fragments: { 'feat-wire.md': '- feat(protocol): add wire header.\n' },
      },
      {
        dir: 'packages/adapter-sdk',
        name: '@farmslot/adapter-sdk',
        version: '0.5.0',
        dependencies: { '@farmslot/protocol': 'workspace:*' },
        unreleased: ['feat(adapter-sdk): expose adapter capability flag.'],
      },
      {
        dir: 'packages/adapter-web',
        name: '@farmslot/adapter-web',
        version: '0.3.0',
        dependencies: {
          '@farmslot/adapter-sdk': 'workspace:*',
          '@farmslot/protocol': 'workspace:*',
        },
      },
      {
        dir: 'packages/handoff',
        name: '@farmslot/handoff',
        version: '0.2.0',
        peerDependencies: { '@farmslot/protocol': 'workspace:*' },
        unreleased: ['chore(handoff): keep deferred until next feature.'],
      },
      {
        dir: 'packages/standalone',
        name: '@farmslot/standalone',
        version: '0.4.0',
      },
      {
        dir: 'packages/cli',
        name: '@farmslot/cli',
        version: '0.1.0',
        private: true,
        dependencies: {
          '@farmslot/protocol': 'workspace:*',
          '@farmslot/adapter-web': 'workspace:*',
        },
      },
    ],
    { protocolVersion: '0.10.0' },
  );

  // Supply workspace keys in reverse order to prove topological ordering is enforced.
  const proposal = {
    group: 'npm',
    bump: 'minor',
    workspaces: {
      'packages/standalone': { include: [], defer: [], operatorSummary: [] },
      'packages/handoff': {
        include: [],
        defer: ['chore(handoff): keep deferred until next feature.'],
        operatorSummary: [],
      },
      'packages/adapter-web': { include: [], defer: [], operatorSummary: [] },
      'packages/adapter-sdk': {
        include: ['feat(adapter-sdk): expose adapter capability flag.'],
        defer: [],
        operatorSummary: [],
        bump: 'major',
      },
      'packages/protocol': {
        include: ['feat(protocol): add wire header.'],
        defer: [],
        operatorSummary: [],
      },
    },
  };

  const dryRunLogs = [];
  const dryResult = applyCut(proposal, true, {
    repoRoot: root,
    date: '2026-12-08',
    log: (line) => dryRunLogs.push(line),
  });

  // Dry run must not mutate files.
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/protocol/package.json'), 'utf8')).version,
    '0.10.0',
  );
  assert.deepEqual(
    dryResult.plannedPackages.map((item) => [
      item.name,
      item.nextVersion,
      item.bump,
      item.lockstep,
    ]),
    [
      ['@farmslot/protocol', '0.11.0', 'minor', false],
      ['@farmslot/adapter-sdk', '1.0.0', 'major', false],
      ['@farmslot/adapter-web', '0.3.1', 'patch', true],
      ['@farmslot/handoff', '0.2.1', 'patch', true],
    ],
  );
  assert.deepEqual(dryResult.publishCommands, [
    'yarn workspace @farmslot/protocol npm publish',
    'yarn workspace @farmslot/adapter-sdk npm publish',
    'yarn workspace @farmslot/adapter-web npm publish',
    'yarn workspace @farmslot/handoff npm publish',
  ]);
  assert.ok(dryRunLogs.includes('\nPublish order (topological):'));
  assert.ok(dryRunLogs.includes('  yarn workspace @farmslot/adapter-web npm publish'));
  assert.ok(!dryRunLogs.some((line) => line.includes('@farmslot/cli')));
  assert.ok(!dryRunLogs.some((line) => line.includes('@farmslot/standalone npm publish')));

  // Execute the cut and inspect generated manifests and changelogs.
  applyCut(proposal, false, { repoRoot: root, date: '2026-12-08', log: () => {} });

  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/protocol/package.json'), 'utf8')).version,
    '0.11.0',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/adapter-sdk/package.json'), 'utf8')).version,
    '1.0.0',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/adapter-web/package.json'), 'utf8')).version,
    '0.3.1',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/handoff/package.json'), 'utf8')).version,
    '0.2.1',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/standalone/package.json'), 'utf8')).version,
    '0.4.0',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8')).version,
    '0.1.0',
  );

  const webChangelog = readFileSync(path.join(root, 'packages/adapter-web/CHANGELOG.md'), 'utf8');
  assert.match(webChangelog, /## 0\.3\.1 - 2026-12-08/);
  assert.ok(
    webChangelog.includes(
      formatLockstepChangelogEntry([
        { name: '@farmslot/adapter-sdk', version: '1.0.0' },
        { name: '@farmslot/protocol', version: '0.11.0' },
      ]),
    ),
  );

  const handoffChangelog = readFileSync(path.join(root, 'packages/handoff/CHANGELOG.md'), 'utf8');
  assert.match(handoffChangelog, /## 0\.2\.1 - 2026-12-08/);
  assert.ok(
    handoffChangelog.includes(
      'Align workspace dependency ranges with the @farmslot/protocol@0.11.0 release cohort.',
    ),
  );
  // Deferred bullet remains in Unreleased.
  assert.match(
    handoffChangelog,
    /## Unreleased\n\n- chore\(handoff\): keep deferred until next feature\./,
  );

  // Re-running with the same proposal is idempotent (no double bumps).
  const rerunLogs = [];
  const rerun = applyCut(proposal, false, {
    repoRoot: root,
    date: '2026-12-08',
    log: (line) => rerunLogs.push(line),
  });
  assert.equal(rerun.plannedPackages.length, 0);
  assert.equal(rerun.publishCommands.length, 0);
  assert.ok(rerunLogs.includes('\nNo release changes planned.'));
});

test('cohortSeeds propagates from an already-cut protocol without double-bumping it and is idempotent', (t) => {
  const root = createTempMonorepo(
    t,
    [
      { dir: 'packages/protocol', name: '@farmslot/protocol', version: '0.95.0' },
      {
        dir: 'packages/capabilities',
        name: '@farmslot/capabilities',
        version: '0.7.14',
        dependencies: { '@farmslot/protocol': 'workspace:*' },
      },
      {
        dir: 'packages/handoff',
        name: '@farmslot/handoff',
        version: '0.4.18',
        dependencies: { '@farmslot/protocol': 'workspace:*' },
      },
    ],
    { protocolVersion: '0.95.0' },
  );

  const proposal = {
    group: 'npm',
    bump: 'patch',
    cohortSeeds: ['packages/protocol'],
    workspaces: {
      'packages/protocol': { include: [], defer: [], operatorSummary: [] },
      'packages/capabilities': { include: [], defer: [], operatorSummary: [] },
      'packages/handoff': { include: [], defer: [], operatorSummary: [] },
    },
  };

  validateProposal(proposal, 'npm', { repoRoot: root });
  const first = applyCut(proposal, false, { repoRoot: root, date: '2026-12-08', log: () => {} });

  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/protocol/package.json'), 'utf8')).version,
    '0.95.0',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/capabilities/package.json'), 'utf8')).version,
    '0.7.15',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'packages/handoff/package.json'), 'utf8')).version,
    '0.4.19',
  );
  assert.deepEqual(first.publishCommands, [
    'yarn workspace @farmslot/protocol npm publish',
    'yarn workspace @farmslot/capabilities npm publish',
    'yarn workspace @farmslot/handoff npm publish',
  ]);

  // Re-running must recognize lockstep alignment is already cut.
  const second = applyCut(proposal, false, { repoRoot: root, date: '2026-12-08', log: () => {} });
  assert.equal(second.plannedPackages.length, 0);
  assert.equal(second.publishCommands.length, 0);
});

test('planCut refuses to drop an uncovered Unreleased bullet on a lockstep dependent', (t) => {
  const root = createTempMonorepo(
    t,
    [
      {
        dir: 'packages/protocol',
        name: '@farmslot/protocol',
        version: '0.10.0',
        unreleased: ['feat(protocol): add event.'],
      },
      {
        dir: 'packages/capabilities',
        name: '@farmslot/capabilities',
        version: '0.1.0',
        dependencies: { '@farmslot/protocol': 'workspace:*' },
        fragments: { 'new-pr.md': '- fix(capabilities): merged after curation.\n' },
      },
    ],
    { protocolVersion: '0.10.0' },
  );

  const proposal = {
    group: 'npm',
    bump: 'patch',
    workspaces: {
      'packages/protocol': {
        include: ['feat(protocol): add event.'],
        defer: [],
        operatorSummary: [],
      },
      'packages/capabilities': { include: [], defer: [], operatorSummary: [] },
    },
  };

  assert.throws(
    () => planCut(proposal, { repoRoot: root, date: '2026-12-08', log: () => {} }),
    /does not cover every Unreleased bullet/,
  );
});

test('buildProposal annotates lockstep dependents for npm group', (t) => {
  const root = createTempMonorepo(
    t,
    [
      {
        dir: 'packages/protocol',
        name: '@farmslot/protocol',
        version: '0.10.0',
        unreleased: ['feat(protocol): add field.'],
      },
      {
        dir: 'packages/adapter-sdk',
        name: '@farmslot/adapter-sdk',
        version: '0.1.0',
        dependencies: { '@farmslot/protocol': 'workspace:*' },
      },
      {
        dir: 'packages/adapter-web',
        name: '@farmslot/adapter-web',
        version: '0.1.0',
        dependencies: { '@farmslot/adapter-sdk': 'workspace:*' },
      },
      {
        dir: 'packages/standalone',
        name: '@farmslot/standalone',
        version: '0.1.0',
      },
    ],
    { protocolVersion: '0.10.0' },
  );

  const proposal = buildProposal({ groupId: 'npm', bump: 'minor', repoRoot: root });
  assert.equal(proposal.workspaces['packages/protocol'].lockstep, undefined);
  assert.deepEqual(proposal.workspaces['packages/adapter-sdk'].lockstep, {
    bump: 'patch',
    dependsOn: ['@farmslot/protocol'],
  });
  assert.deepEqual(proposal.workspaces['packages/adapter-web'].lockstep, {
    bump: 'patch',
    dependsOn: ['@farmslot/adapter-sdk'],
  });
  assert.equal(proposal.workspaces['packages/standalone'].lockstep, undefined);
});

test('validateProposal rejects invalid per-workspace bump and unknown cohortSeeds', (t) => {
  const root = createTempMonorepo(
    t,
    [
      { dir: 'packages/protocol', name: '@farmslot/protocol', version: '0.10.0' },
      { dir: 'packages/handoff', name: '@farmslot/handoff', version: '0.1.0' },
    ],
    { protocolVersion: '0.10.0' },
  );

  assert.throws(
    () =>
      validateProposal(
        {
          group: 'npm',
          bump: 'patch',
          workspaces: {
            'packages/protocol': { include: [], defer: [], operatorSummary: [], bump: 'bogus' },
            'packages/handoff': { include: [], defer: [], operatorSummary: [] },
          },
        },
        'npm',
        { repoRoot: root },
      ),
    /must be patch, minor, or major/,
  );

  assert.throws(
    () =>
      validateProposal(
        {
          group: 'npm',
          bump: 'patch',
          cohortSeeds: ['packages/cli'],
          workspaces: {
            'packages/protocol': { include: [], defer: [], operatorSummary: [] },
            'packages/handoff': { include: [], defer: [], operatorSummary: [] },
          },
        },
        'npm',
        { repoRoot: root },
      ),
    /cohortSeeds \[packages\/cli\] are not in release group 'npm'/,
  );
});
