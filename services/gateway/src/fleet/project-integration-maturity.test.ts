import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { PoolConfig } from '@farmslot/protocol';

import {
  inspectProjectIntegrationMaturity,
  inspectProjectsIntegrationMaturity,
  resolveLocalSlotRepoPath,
} from './project-integration-maturity.js';

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
}

function fullProjectJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'alpha',
    repo_url: 'https://github.com/example/alpha.git',
    default_branch: 'main',
    hooks: {
      setup: 'yarn install',
      preflight: 'yarn typecheck',
      health_check: 'echo ok',
      recipe_action_manifest: 'cat manifest.json',
      recipe_doctor: 'node recipe-doctor.mjs',
      recipe_run: 'node run-recipe.mjs',
    },
    paths: {
      runtime_dir: '.sandbox/agent',
      artifact_dir: '.sandbox/task',
      recipe_dir: 'recipes',
    },
    ci: {
      local_check: 'yarn ci:local',
      repo: 'example/alpha',
    },
    execution_templates: {
      sources: [],
      defaults: [{ when: { flow: 'dev', runMode: 'autonomous' }, templateId: 'dev/default' }],
    },
    worker_terminal: {
      requireSignal: true,
      acceptance: { require: true },
    },
    debrief: {
      prompt_file: 'templates/debrief.md',
      ask_on_clean: true,
    },
    vars: {
      knowledge_destination: {
        repo: 'git@github.com:example/skills.git',
        path: 'review/antipatterns.md',
      },
    },
    ...overrides,
  };
}

function workerTemplate(
  opts: { debrief?: boolean; learnings?: boolean; debriefPromptFile?: string } = {},
): string {
  const fmLines: string[] = [];
  if (opts.debrief) fmLines.push('postRunDebrief: true');
  if (opts.debriefPromptFile) fmLines.push(`debriefPromptFile: ${opts.debriefPromptFile}`);
  const fm = fmLines.length > 0 ? `---\n${fmLines.join('\n')}\n---\n\n` : '';
  const learningsLine = opts.learnings
    ? '- [ ] **2. Write learnings** — first line `# Learnings v1`.\n'
    : '- [ ] **2. Finish up**\n';
  return `${fm}# Worker checklist\n\n- [ ] **1. Implement**\n${learningsLine}`;
}

test('L5 full-loop farm with symlinked AGENTS.md/CLAUDE.md and @farmslot/skills reaches L5', async (t) => {
  const root = await createTempDir('fs-maturity-l5-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'alpha');
  const repoDir = path.join(root, 'repo-alpha');
  await writeJson(path.join(packRoot, 'project.json'), fullProjectJson());
  await writeText(path.join(packRoot, 'templates', 'debrief.md'), '# Debrief\n');
  for (const file of ['dev.md', 'fix-bug.md', 'pr-complete.md', 'qa.md']) {
    await writeText(
      path.join(packRoot, 'templates', 'worker', file),
      workerTemplate({ debrief: true, learnings: true }),
    );
  }
  await writeText(path.join(repoDir, 'AGENTS.md'), '# Agents\n');
  await symlink('AGENTS.md', path.join(repoDir, 'CLAUDE.md'));
  await writeJson(path.join(repoDir, 'package.json'), {
    name: 'alpha',
    devDependencies: { '@farmslot/skills': '^1.0.0' },
  });

  const result = await inspectProjectIntegrationMaturity({
    project: 'alpha',
    packRoot,
    boundSlots: [
      {
        slotId: 'alpha-1',
        machine: 'macpro',
        host: 'localhost',
        os: 'darwin',
        sshUser: 'dev',
        repo: repoDir,
        enabled: true,
        local: true,
      },
    ],
  });

  assert.equal(result.level, 5);
  assert.equal(result.levelLabel, 'L5 Full Loop');
  assert.equal(result.boundSlots, 1);
  assert.equal(result.enabledSlots, 1);
  assert.equal(result.localCheckoutsInspected, 1);
  assert.deepEqual(result.summary, { ready: 6, partial: 0, missing: 0, unknown: 0 });
  assert.deepEqual(result.nextSteps, []);

  const skillsCheck = result.checks.find((c) => c.id === 'skills-docs');
  assert.equal(skillsCheck?.status, 'ready');
  assert.ok(skillsCheck?.present.some((item) => item.includes('symlink parity')));
});

test('hosted recipe provider without legacy hooks satisfies L2 recipes', async (t) => {
  const root = await createTempDir('fs-maturity-hosted-recipe-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'hosted');
  await writeJson(
    path.join(packRoot, 'project.json'),
    fullProjectJson({
      name: 'hosted',
      hooks: {
        setup: 'yarn install',
        preflight: 'yarn typecheck',
        health_check: 'echo ok',
      },
      paths: { runtime_dir: '.sandbox/agent', artifact_dir: '.sandbox/task' },
      recipe: {
        provider: { module: './recipe-provider.mjs' },
        libraries: [{ name: 'core', source: './recipes', owner: 'team' }],
      },
    }),
  );
  await writeText(path.join(packRoot, 'templates', 'debrief.md'), '# Debrief\n');
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'dev.md'),
    workerTemplate({ debrief: true, learnings: true }),
  );

  const result = await inspectProjectIntegrationMaturity({
    project: 'hosted',
    packRoot,
    boundSlots: [
      {
        slotId: 'hosted-1',
        machine: 'remote',
        host: 'remote.local',
        os: 'linux',
        sshUser: 'dev',
        repo: '/remote/hosted',
        enabled: true,
        local: false,
      },
    ],
  });

  assert.equal(result.checks.find((c) => c.id === 'recipes')?.status, 'ready');
  assert.equal(result.level, 5);
});

test('unresolved execution_templates.defaults and invalid/empty debrief prompts are caught', async (t) => {
  const root = await createTempDir('fs-maturity-strict-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'strict');
  await writeJson(
    path.join(packRoot, 'project.json'),
    fullProjectJson({
      name: 'strict',
      execution_templates: {
        sources: [],
        defaults: [{ when: { flow: 'dev' }, templateId: 'dev/nonexistent' }],
      },
    }),
  );
  // Empty debrief prompt should be rejected just like resolveTaskDebriefPrompt()
  await writeText(path.join(packRoot, 'templates', 'debrief.md'), '   \n');
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'dev.md'),
    workerTemplate({ debrief: true, learnings: true }),
  );

  const result = await inspectProjectIntegrationMaturity({
    project: 'strict',
    packRoot,
    boundSlots: [
      {
        slotId: 'strict-1',
        machine: 'remote',
        host: 'remote.local',
        os: 'linux',
        sshUser: 'dev',
        repo: '/remote/strict',
        enabled: true,
        local: false,
      },
    ],
  });

  assert.equal(result.level, 2);
  const templatesCheck = result.checks.find((c) => c.id === 'templates-gate');
  assert.equal(templatesCheck?.status, 'partial');
  assert.ok(templatesCheck?.missing.some((item) => item.includes('dev/nonexistent')));

  const debriefCheck = result.checks.find((c) => c.id === 'debrief-retros');
  assert.equal(debriefCheck?.status, 'partial');
  assert.ok(debriefCheck?.missing.some((item) => /empty/i.test(item)));
});

test('template-level debriefPromptFile override satisfies L4 debrief check', async (t) => {
  const root = await createTempDir('fs-maturity-tpl-debrief-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'tpldebrief');
  const json = fullProjectJson({ name: 'tpldebrief' });
  delete json.debrief;
  await writeJson(path.join(packRoot, 'project.json'), json);
  await writeText(path.join(packRoot, 'templates', 'custom-debrief.md'), '# Custom Debrief\n');
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'dev.md'),
    workerTemplate({
      debrief: true,
      learnings: true,
      debriefPromptFile: 'templates/custom-debrief.md',
    }),
  );

  const result = await inspectProjectIntegrationMaturity({
    project: 'tpldebrief',
    packRoot,
    boundSlots: [
      {
        slotId: 'tpl-1',
        machine: 'remote',
        host: 'remote.local',
        os: 'linux',
        sshUser: 'dev',
        repo: '/remote/tpl',
        enabled: true,
        local: false,
      },
    ],
  });

  assert.equal(result.checks.find((c) => c.id === 'debrief-retros')?.status, 'ready');
  assert.equal(result.level, 5);
});

test('L4 farm with # Learnings v1 in templates but no vars.knowledge_destination reports learnings partial', async (t) => {
  const root = await createTempDir('fs-maturity-l4-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'beta');
  await writeJson(path.join(packRoot, 'project.json'), fullProjectJson({ name: 'beta', vars: {} }));
  await writeText(path.join(packRoot, 'templates', 'debrief.md'), '# Debrief\n');
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'dev.md'),
    workerTemplate({ debrief: true, learnings: true }),
  );
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'fix-bug.md'),
    workerTemplate({ debrief: true, learnings: true }),
  );

  const result = await inspectProjectIntegrationMaturity({
    project: 'beta',
    packRoot,
    boundSlots: [
      {
        slotId: 'beta-1',
        machine: 'remote-box',
        host: 'remote-box.local',
        os: 'darwin',
        sshUser: 'dev',
        repo: '/remote/repo',
        enabled: true,
        local: false,
      },
    ],
  });

  assert.equal(result.level, 4);
  assert.equal(result.levelLabel, 'L4 Retros');
  const learningsCheck = result.checks.find((c) => c.id === 'learnings');
  assert.equal(learningsCheck?.status, 'partial');
  assert.deepEqual(learningsCheck?.missing, ['vars.knowledge_destination']);

  const skillsCheck = result.checks.find((c) => c.id === 'skills-docs');
  assert.equal(skillsCheck?.status, 'unknown');
  assert.equal(result.localCheckoutsInspected, 0);
  assert.equal(result.nextSteps.length, 1);
  assert.match(result.nextSteps[0]!, /vars\.knowledge_destination/);
});

test('debrief configured in project.json without postRunDebrief frontmatter marks debrief-retros partial', async (t) => {
  const root = await createTempDir('fs-maturity-l3-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'gamma');
  await writeJson(path.join(packRoot, 'project.json'), fullProjectJson({ name: 'gamma' }));
  await writeText(path.join(packRoot, 'templates', 'debrief.md'), '# Debrief\n');
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'dev.md'),
    workerTemplate({ debrief: false, learnings: true }),
  );
  await writeText(
    path.join(packRoot, 'templates', 'worker', 'fix-bug.md'),
    workerTemplate({ debrief: false, learnings: true }),
  );

  const result = await inspectProjectIntegrationMaturity({
    project: 'gamma',
    packRoot,
    boundSlots: [
      {
        slotId: 'gamma-1',
        machine: 'remote-box',
        host: 'remote-box.local',
        os: 'darwin',
        sshUser: 'dev',
        repo: '/remote/gamma',
        enabled: true,
        local: false,
      },
    ],
  });

  assert.equal(result.level, 3);
  assert.equal(result.levelLabel, 'L3 Templates');
  const debriefCheck = result.checks.find((c) => c.id === 'debrief-retros');
  assert.equal(debriefCheck?.status, 'partial');
  assert.match(debriefCheck?.summary ?? '', /postRunDebrief: true/);
});

test('minimal L1 farm caps nextSteps at 3 and resolves relative local checkout paths', async (t) => {
  const root = await createTempDir('fs-maturity-l1-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packRoot = path.join(root, 'projects', 'delta');
  const repoDir = path.join(root, 'repo-delta');
  await writeJson(path.join(packRoot, 'project.json'), {
    name: 'delta',
    hooks: { setup: 'npm ci' },
  });
  await writeText(path.join(repoDir, 'AGENTS.md'), '# Agents\n');
  await writeText(path.join(repoDir, 'CLAUDE.md'), '# Claude\n');
  await writeText(path.join(repoDir, '.agents', 'skills', 'demo', 'SKILL.md'), '# Skill\n');

  assert.equal(
    resolveLocalSlotRepoPath({ repo: '~/dev/app', os: 'darwin', sshUser: 'dev' }, root),
    path.join(os.homedir(), 'dev/app'),
  );
  assert.equal(
    resolveLocalSlotRepoPath({ repo: './repo-delta', os: 'darwin', sshUser: 'dev' }, root),
    repoDir,
  );

  const result = await inspectProjectIntegrationMaturity({
    project: 'delta',
    packRoot,
    farmRoot: root,
    boundSlots: [
      {
        slotId: 'delta-1',
        machine: 'macpro',
        host: 'localhost',
        os: 'darwin',
        sshUser: 'dev',
        repo: './repo-delta',
        enabled: true,
        local: true,
      },
    ],
  });

  assert.equal(result.level, 1);
  assert.equal(result.levelLabel, 'L1 Basic');
  assert.equal(result.checks.find((c) => c.id === 'hooks-slots')?.status, 'partial');
  assert.equal(result.checks.find((c) => c.id === 'recipes')?.status, 'missing');
  assert.equal(result.checks.find((c) => c.id === 'learnings')?.status, 'missing');
  assert.equal(result.nextSteps.length, 3);

  const skillsCheck = result.checks.find((c) => c.id === 'skills-docs');
  assert.equal(skillsCheck?.status, 'ready');
  assert.match(skillsCheck?.detail ?? '', /separate files/);
});

test('inspectProjectsIntegrationMaturity discovers symlinked packs and isolates malformed catalogs', async (t) => {
  const root = await createTempDir('fs-maturity-multi-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectsDir = path.join(root, 'projects');
  const externalPack = path.join(root, 'external-linked-pack');
  await writeJson(path.join(externalPack, 'project.json'), fullProjectJson({ name: 'linked' }));
  await writeText(path.join(externalPack, 'templates', 'debrief.md'), '# Debrief\n');
  await writeText(
    path.join(externalPack, 'templates', 'worker', 'dev.md'),
    workerTemplate({ debrief: true, learnings: true }),
  );
  await mkdir(projectsDir, { recursive: true });
  await symlink(externalPack, path.join(projectsDir, 'linked'));

  // Malformed execution_templates.sources (object instead of array) must NOT crash sibling farms
  await writeJson(
    path.join(projectsDir, 'bad-catalog', 'project.json'),
    fullProjectJson({
      name: 'bad-catalog',
      execution_templates: { sources: { invalid: true } },
    }),
  );
  await writeText(path.join(projectsDir, 'broken', 'project.json'), '{not-json');

  const pools: PoolConfig[] = [
    {
      machine: 'mini',
      project: 'linked',
      platform: 'cli',
      os: 'darwin',
      host: 'mini.local',
      sshUser: 'dev',
      slots: [
        {
          id: 'linked-1',
          enabled: true,
          mode: 'dispatch',
          project: 'linked',
          repo: '/remote/linked',
          session: 'linked-1',
        },
      ],
    },
  ];

  const all = await inspectProjectsIntegrationMaturity({
    projectsDir,
    pools,
    declaredProjects: null,
    resolveObservedPackRoot: (_name, legacyRoot) => legacyRoot,
    readRuntimeSettings: async () => undefined,
    isLocalPool: () => false,
    now: () => new Date('2026-12-03T00:00:00.000Z'),
  });

  assert.equal(all.generatedAt, '2026-12-03T00:00:00.000Z');
  assert.equal(all.summary.totalProjects, 3);
  assert.deepEqual(
    all.projects.map((p) => p.project),
    ['bad-catalog', 'broken', 'linked'],
  );
  assert.equal(all.projects[2]?.level, 5);
  assert.ok(all.projects[1]?.packError);
  assert.ok(
    all.projects[0]?.checks
      .find((c) => c.id === 'templates-gate')
      ?.missing.some((item) => item.includes('execution_templates.sources')),
  );

  // Declared source-managed project with no observed pack root reports packError without materializing
  const unloaded = await inspectProjectsIntegrationMaturity({
    projectsDir,
    pools: [],
    declaredProjects: ['unloaded-pack'],
    resolveObservedPackRoot: () => undefined,
    readRuntimeSettings: async () => undefined,
    isLocalPool: () => false,
  });
  assert.equal(unloaded.projects.length, 1);
  assert.match(unloaded.projects[0]?.packError ?? '', /no loaded config/);

  await assert.rejects(
    () =>
      inspectProjectsIntegrationMaturity({
        project: '../escape',
        projectsDir,
        pools,
        declaredProjects: null,
      }),
    /Invalid project selector/,
  );

  await assert.rejects(
    () =>
      inspectProjectsIntegrationMaturity({
        project: 'nonexistent',
        projectsDir,
        pools,
        declaredProjects: null,
      }),
    /Project not found/,
  );
});

test('inspects the real projects/farmslot-farm pack deterministically', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const packRoot = path.join(repoRoot, 'projects', 'farmslot-farm');

  const result = await inspectProjectIntegrationMaturity({
    project: 'farmslot-farm',
    packRoot,
    farmRoot: repoRoot,
    boundSlots: [
      {
        slotId: 'ff-1',
        machine: 'macpro',
        host: 'localhost',
        os: 'darwin',
        sshUser: 'dev',
        repo: repoRoot,
        enabled: true,
        local: true,
      },
    ],
  });

  assert.equal(result.packError, undefined);
  assert.equal(result.checks.find((c) => c.id === 'hooks-slots')?.status, 'ready');
  assert.equal(result.checks.find((c) => c.id === 'recipes')?.status, 'ready');
  assert.equal(result.checks.find((c) => c.id === 'templates-gate')?.status, 'ready');
  assert.equal(result.checks.find((c) => c.id === 'debrief-retros')?.status, 'ready');
  assert.equal(result.checks.find((c) => c.id === 'learnings')?.status, 'partial');
  assert.equal(result.level, 4);
  assert.equal(result.levelLabel, 'L4 Retros');
});

test('strips embedded credentials from knowledge_destination and tolerates scalar hooks/vars', async (t) => {
  const root = await createTempDir('fs-maturity-sanitize-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const packCreds = path.join(root, 'projects', 'creds');
  await writeJson(
    path.join(packCreds, 'project.json'),
    fullProjectJson({
      name: 'creds',
      vars: {
        knowledge_destination: {
          repo: 'https://bot:ghp_supersecret123@github.com/example/skills.git',
          path: 'review/antipatterns.md',
        },
      },
    }),
  );
  await writeText(path.join(packCreds, 'templates', 'debrief.md'), '# Debrief\n');
  await writeText(
    path.join(packCreds, 'templates', 'worker', 'dev.md'),
    workerTemplate({ debrief: true, learnings: true }),
  );

  const credsResult = await inspectProjectIntegrationMaturity({
    project: 'creds',
    packRoot: packCreds,
    boundSlots: [],
  });
  const learnings = credsResult.checks.find((c) => c.id === 'learnings');
  assert.equal(learnings?.status, 'ready');
  assert.doesNotMatch(learnings?.summary ?? '', /ghp_supersecret123/);
  assert.match(learnings?.summary ?? '', /https:\/\/github\.com\/example\/skills\.git/);

  // Scalar hooks/vars/worker_terminal must not throw
  const packScalar = path.join(root, 'projects', 'scalar');
  await writeJson(path.join(packScalar, 'project.json'), {
    name: 'scalar',
    hooks: 'invalid-scalar',
    vars: 'invalid-scalar',
    worker_terminal: 'invalid-scalar',
  });
  const scalarResult = await inspectProjectIntegrationMaturity({
    project: 'scalar',
    packRoot: packScalar,
    boundSlots: [],
  });
  assert.equal(scalarResult.level, 1);

  // Template debriefPromptFile pointing to a missing file overrides project debrief.prompt_file and fails L4
  const packBadOverride = path.join(root, 'projects', 'badoverride');
  await writeJson(
    path.join(packBadOverride, 'project.json'),
    fullProjectJson({ name: 'badoverride' }),
  );
  await writeText(
    path.join(packBadOverride, 'templates', 'debrief.md'),
    '# Valid Project Debrief\n',
  );
  await writeText(
    path.join(packBadOverride, 'templates', 'worker', 'dev.md'),
    workerTemplate({
      debrief: true,
      learnings: true,
      debriefPromptFile: 'templates/does-not-exist.md',
    }),
  );
  const badOverrideResult = await inspectProjectIntegrationMaturity({
    project: 'badoverride',
    packRoot: packBadOverride,
    boundSlots: [
      {
        slotId: 'bo-1',
        machine: 'remote',
        host: 'remote.local',
        os: 'linux',
        sshUser: 'dev',
        repo: '/remote/bo',
        enabled: true,
        local: false,
      },
    ],
  });
  assert.equal(badOverrideResult.checks.find((c) => c.id === 'debrief-retros')?.status, 'partial');
  assert.equal(badOverrideResult.level, 3);
});

test('L5 learnings accepts domain-aware vars.knowledge_destination and recipe.libraries[].knowledge_path', async (t) => {
  const root = await createTempDir('fs-maturity-domain-kd-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const remoteSlot = {
    slotId: 'dom-1',
    machine: 'remote',
    host: 'remote.local',
    os: 'linux',
    sshUser: 'dev',
    repo: '/remote/repo',
    enabled: true,
    local: false,
  };

  async function writeBasePack(
    name: string,
    projectJson: Record<string, unknown>,
  ): Promise<string> {
    const packDir = path.join(root, 'projects', name);
    await writeJson(path.join(packDir, 'project.json'), projectJson);
    await writeText(path.join(packDir, 'templates', 'debrief.md'), '# Debrief\n');
    await writeText(
      path.join(packDir, 'templates', 'worker', 'dev.md'),
      workerTemplate({ debrief: true, learnings: true }),
    );
    return packDir;
  }

  // 1. Domain-aware vars.knowledge_destination with by_domain + default (and credential sanitization)
  const packByDomain = await writeBasePack(
    'domain-map',
    fullProjectJson({
      name: 'domain-map',
      vars: {
        knowledge_destination: {
          by_domain: {
            payments: {
              repo: 'https://bot:secret_pay@github.com/example/payments-rules.git',
              path: 'review/payments.md',
            },
            checkout: {
              repo: 'git@github.com:example/checkout-rules.git',
              path: 'review/checkout.md',
            },
          },
          default: {
            repo: 'https://bot:secret_default@github.com/example/shared-rules.git',
            path: 'review/default.md',
          },
        },
      },
    }),
  );
  const byDomainResult = await inspectProjectIntegrationMaturity({
    project: 'domain-map',
    packRoot: packByDomain,
    boundSlots: [remoteSlot],
  });
  const byDomainLearnings = byDomainResult.checks.find((c) => c.id === 'learnings');
  assert.equal(byDomainResult.level, 5);
  assert.equal(byDomainLearnings?.status, 'ready');
  assert.match(byDomainLearnings?.summary ?? '', /2 domains \(checkout, payments\) \+ default/);
  assert.doesNotMatch(byDomainLearnings?.summary ?? '', /secret_default|secret_pay/);

  // 2. Domain library recipe.libraries[].knowledge_path (2 libraries)
  const packLibraries = await writeBasePack(
    'recipe-libs',
    fullProjectJson({
      name: 'recipe-libs',
      vars: {},
      recipe: {
        provider: { module: './provider.mjs' },
        libraries: [
          {
            name: 'payments',
            source: './libraries/payments',
            owner: 'payments-team',
            domains: ['payments'],
            repo: 'git@github.com:example/payments-recipes.git',
            knowledge_path: 'review/antipatterns.md',
          },
          {
            name: 'checkout',
            source: './libraries/checkout',
            owner: 'checkout-team',
            domains: ['checkout'],
            repo: 'git@github.com:example/checkout-recipes.git',
            knowledge_path: 'review/antipatterns.md',
          },
        ],
      },
    }),
  );
  const librariesResult = await inspectProjectIntegrationMaturity({
    project: 'recipe-libs',
    packRoot: packLibraries,
    boundSlots: [remoteSlot],
  });
  const librariesLearnings = librariesResult.checks.find((c) => c.id === 'learnings');
  assert.equal(librariesResult.level, 5);
  assert.equal(librariesLearnings?.status, 'ready');
  assert.match(librariesLearnings?.summary ?? '', /recipe\.libraries \(2 libraries\)/);
});

test('L5 learnings flags malformed domain-aware knowledge_destination and recipe.libraries[].knowledge_path', async (t) => {
  const root = await createTempDir('fs-maturity-bad-kd-');
  t.after(() => rm(root, { recursive: true, force: true }));

  const remoteSlot = {
    slotId: 'bad-1',
    machine: 'remote',
    host: 'remote.local',
    os: 'linux',
    sshUser: 'dev',
    repo: '/remote/repo',
    enabled: true,
    local: false,
  };

  const malformedCases: Array<{
    name: string;
    overrides: Record<string, unknown>;
    expectedLevel: number;
    match: RegExp;
  }> = [
    {
      name: 'empty-by-domain',
      overrides: { vars: { knowledge_destination: { by_domain: {} } } },
      expectedLevel: 4,
      match: /valid vars\.knowledge_destination/,
    },
    {
      name: 'traversal-by-domain',
      overrides: {
        vars: {
          knowledge_destination: {
            by_domain: {
              payments: { repo: 'git@github.com:example/payments.git', path: '../escape.md' },
            },
          },
        },
      },
      expectedLevel: 4,
      match: /valid vars\.knowledge_destination/,
    },
    {
      name: 'mixed-bad-by-domain',
      overrides: {
        vars: {
          knowledge_destination: {
            by_domain: {
              payments: { repo: 'git@github.com:example/payments.git', path: 'review/ok.md' },
              checkout: { repo: '', path: 'review/bad.md' },
            },
          },
        },
      },
      expectedLevel: 4,
      match: /valid vars\.knowledge_destination/,
    },
    {
      name: 'library-missing-repo',
      overrides: {
        vars: {},
        recipe: {
          provider: { module: './provider.mjs' },
          libraries: [
            {
              name: 'payments',
              source: './libraries/payments',
              owner: 'payments-team',
              domains: ['payments'],
              knowledge_path: 'review/antipatterns.md',
            },
          ],
        },
      },
      expectedLevel: 4,
      match: /valid recipe\.libraries\[\]\.knowledge_path/,
    },
    {
      name: 'library-traversal-path',
      overrides: {
        vars: {},
        recipe: {
          provider: { module: './provider.mjs' },
          libraries: [
            {
              name: 'payments',
              source: './libraries/payments',
              owner: 'payments-team',
              domains: ['payments'],
              repo: 'git@github.com:example/payments.git',
              knowledge_path: '/abs/escape.md',
            },
          ],
        },
      },
      // Invalid knowledge_path also fails L2 validateProjectRecipeConfig, capping level at 1.
      expectedLevel: 1,
      match: /valid recipe\.libraries\[\]\.knowledge_path/,
    },
  ];

  for (const testCase of malformedCases) {
    const packDir = path.join(root, 'projects', testCase.name);
    await writeJson(
      path.join(packDir, 'project.json'),
      fullProjectJson({ name: testCase.name, ...testCase.overrides }),
    );
    await writeText(path.join(packDir, 'templates', 'debrief.md'), '# Debrief\n');
    await writeText(
      path.join(packDir, 'templates', 'worker', 'dev.md'),
      workerTemplate({ debrief: true, learnings: true }),
    );
    const result = await inspectProjectIntegrationMaturity({
      project: testCase.name,
      packRoot: packDir,
      boundSlots: [remoteSlot],
    });
    const learnings = result.checks.find((c) => c.id === 'learnings');
    assert.equal(result.level, testCase.expectedLevel, `${testCase.name} must not pass L5`);
    assert.equal(learnings?.status, 'partial', `${testCase.name} should be partial`);
    assert.ok(
      learnings?.missing.some((item) => testCase.match.test(item)),
      `${testCase.name} missing should match ${testCase.match}: ${JSON.stringify(learnings?.missing)}`,
    );
  }
});
