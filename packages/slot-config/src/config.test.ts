import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  farmslotRoot,
  getOrchestratorTaskRoot,
  getProjectField,
  invalidateProjectVarsCache,
  isHttpFetchForbiddenPort,
  isIgnoredPoolFile,
  isMockModeProject,
  loadProjectVars,
  normalizeRawProjectPrepare,
  normalizeRawRuntimeCapabilities,
  normalizeRawSlotSelection,
  normalizeSlotTaskRel,
  type RawProjectJson,
  resolveProjectRuntimeDir,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
  validateCommandEnvConfig,
  validateExecutionTemplatesConfig,
  validatePrepareConfig,
  validateRequiredSkillsConfig,
  validateRuntimeCapabilitiesConfig,
  validateScriptedConfig,
} from './config.js';

test('normalizeSlotTaskRel strips nested task-dir and TASK.md suffixes', () => {
  assert.equal(
    normalizeSlotTaskRel('fix/10294-0918-151416', 'temp/tasks'),
    'fix/10294-0918-151416',
  );
  assert.equal(
    normalizeSlotTaskRel('temp/tasks/fix/10294-0918-151416/TASK.md', 'temp/tasks'),
    'fix/10294-0918-151416',
  );
  assert.equal(
    normalizeSlotTaskRel('.task/feat/tat-3215-0622-110508/TASK.md', '.task'),
    'feat/tat-3215-0622-110508',
  );
  assert.equal(normalizeSlotTaskRel('temp/tasks/TASK.md', 'temp/tasks'), '');
});

test('prepare core and capability providers validate while legacy profiles remain valid', () => {
  const legacy: RawProjectJson = {
    prepare: { default: 'full', profiles: { full: { phases: ['git', 'deps'] } } },
  };
  assert.doesNotThrow(() => validatePrepareConfig(legacy, 'legacy-project.json'));

  const migrated: RawProjectJson = {
    prepare: {
      core: { phases: ['git', 'fixtures', 'deps'] },
      compatibility_profile: 'full',
      profiles: { full: { phases: ['git', 'fixtures', 'deps', 'preflight', 'health'] } },
    },
    slot_actions: {
      'browser-start': { label: 'start', command: 'start' },
      'browser-health': { label: 'health', command: 'health' },
      'browser-stop': { label: 'stop', command: 'stop' },
    },
    runtime_capabilities: {
      providers: {
        'browser-cdp': {
          label: 'Browser',
          version: '1',
          share_policy: 'exclusive',
          cost: {
            class: 'high',
            resources: [{ id: 'cdp-port', access: 'exclusive', kind: 'port' }],
          },
          actions: {
            acquire: { kind: 'slot-action', action_id: 'browser-start' },
            health: { kind: 'slot-action', action_id: 'browser-health' },
            release: { kind: 'slot-action', action_id: 'browser-stop' },
          },
          release_effects: ['stop browser'],
        },
      },
    },
  };
  assert.doesNotThrow(() => validatePrepareConfig(migrated, 'migrated-project.json'));
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(migrated, 'migrated-project.json'));
  assert.equal(
    normalizeRawRuntimeCapabilities(migrated.runtime_capabilities)?.providers['browser-cdp']
      ?.sharePolicy,
    'exclusive',
  );
});

test('a scripted command may declare a self-managed runtime and nothing else', () => {
  const withRuntime = (runtime: string) => ({
    scripted: { commands: { nightly: { command: 'true', runtime } } },
  });
  assert.doesNotThrow(() => validateScriptedConfig(withRuntime('self-managed'), 'project.json'));
  assert.throws(
    () => validateScriptedConfig(withRuntime('none'), 'project.json'),
    /scripted\.commands\.nightly\.runtime must be "self-managed"/,
  );
});

test('capability validation rejects unstable ids, missing actions, and dependency cycles', () => {
  const project = (providers: NonNullable<RawProjectJson['runtime_capabilities']>['providers']) =>
    ({ runtime_capabilities: { providers } }) as RawProjectJson;
  const provider = {
    label: 'Capability',
    version: '1',
    share_policy: 'shared',
    cost: { class: 'low', resources: [] },
    actions: {
      acquire: { kind: 'slot-action' as const, action_id: 'missing' },
      health: { kind: 'slot-action' as const, action_id: 'missing' },
      release: { kind: 'slot-action' as const, action_id: 'missing' },
    },
    release_effects: ['release'],
  };
  assert.throws(
    () => validateRuntimeCapabilitiesConfig(project({ Bad_ID: provider }), 'project.json'),
    /runtime capability id/,
  );
  assert.throws(
    () => validateRuntimeCapabilitiesConfig(project({ good: provider }), 'project.json'),
    /must name an existing slot action/,
  );

  const action = { label: 'action', command: 'true' };
  const cyclic = project({
    a: { ...provider, dependencies: ['b'] },
    b: { ...provider, dependencies: ['a'] },
  });
  cyclic.slot_actions = { missing: action };
  assert.throws(
    () => validateRuntimeCapabilitiesConfig(cyclic, 'project.json'),
    /dependency cycle/,
  );
});

test('posture retention config validates, normalizes, and leaves keep_warm_ms-only projects valid', () => {
  const slotActions = {
    'browser-start': { label: 'start', command: 'start' },
    'browser-health': { label: 'health', command: 'health' },
    'browser-stop': { label: 'stop', command: 'stop' },
  };
  const provider = {
    label: 'Browser',
    version: '1',
    share_policy: 'exclusive' as const,
    cost: { class: 'high', resources: [{ id: 'cdp-port', access: 'exclusive' as const }] },
    actions: {
      acquire: { kind: 'slot-action' as const, action_id: 'browser-start' },
      health: { kind: 'slot-action' as const, action_id: 'browser-health' },
      release: { kind: 'slot-action' as const, action_id: 'browser-stop' },
    },
    release_effects: ['stop browser'],
  };
  const project = (runtime: NonNullable<RawProjectJson['runtime_capabilities']>) =>
    ({ slot_actions: slotActions, runtime_capabilities: runtime }) as RawProjectJson;

  // keep_warm_ms alone stays valid and normalizes without a posture block.
  const warmOnly = project({
    providers: { 'browser-cdp': { ...provider, keep_warm_ms: 600_000 } },
  });
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(warmOnly, 'project.json'));
  const warmOnlyNormalized = normalizeRawRuntimeCapabilities(warmOnly.runtime_capabilities);
  assert.equal(warmOnlyNormalized?.providers['browser-cdp']?.keepWarmMs, 600_000);
  assert.equal(warmOnlyNormalized?.providers['browser-cdp']?.retention, undefined);
  assert.equal(warmOnlyNormalized?.posture, undefined);

  const configured = project({
    providers: {
      'browser-cdp': { ...provider, retention: { 'operator-wait': 'warm', terminal: 'stop' } },
    },
    posture: { defaults: { 'operator-wait': 'stop' } },
  });
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(configured, 'project.json'));
  const normalized = normalizeRawRuntimeCapabilities(configured.runtime_capabilities);
  assert.deepEqual(normalized?.providers['browser-cdp']?.retention, {
    'operator-wait': 'warm',
    terminal: 'stop',
  });
  assert.deepEqual(normalized?.posture, { defaults: { 'operator-wait': 'stop' } });

  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({
          providers: { 'browser-cdp': provider },
          posture: { defaults: { parked: 'stop' } },
        }),
        'project.json',
      ),
    /is not a configurable posture/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({
          providers: { 'browser-cdp': { ...provider, retention: { 'operator-wait': 'keep' } } },
        }),
        'project.json',
      ),
    /must be retain, warm, stop/,
  );
  // Terminal always stops every run- and family-owned provider, bypassing
  // keep-warm, so neither retain nor warm is configurable there.
  for (const rejected of ['retain', 'warm']) {
    assert.throws(
      () =>
        validateRuntimeCapabilitiesConfig(
          project({
            providers: { 'browser-cdp': { ...provider, retention: { terminal: rejected } } },
          }),
          'project.json',
        ),
      /"terminal" must be stop/,
      `terminal: ${rejected} must be rejected`,
    );
  }
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({
          providers: { 'browser-cdp': provider },
          posture: { defaults: { terminal: 'warm' } },
        }),
        'project.json',
      ),
    /"terminal" must be stop/,
  );
});

test('slot_selection.physical_devices accepts any and on-request, defaults to any, rejects others', () => {
  assert.equal(normalizeRawSlotSelection(undefined, 'project.json'), undefined);
  assert.deepEqual(normalizeRawSlotSelection({}, 'project.json'), { physicalDevices: 'any' });
  for (const physicalDevices of ['any', 'on-request'] as const) {
    assert.deepEqual(
      normalizeRawSlotSelection({ physical_devices: physicalDevices }, 'project.json'),
      { physicalDevices },
    );
  }
  assert.throws(
    () => normalizeRawSlotSelection({ physical_devices: 'never' }, 'project.json'),
    /project\.json: slot_selection\.physical_devices must be one of: any, on-request/,
  );
  assert.throws(
    () => normalizeRawSlotSelection('on-request', 'project.json'),
    /project\.json: slot_selection must be an object/,
  );
});

test('isMockModeProject detects external mock_mode flag', () => {
  assert.equal(isMockModeProject({ external: { mock_mode: true } } as any), true);
  assert.equal(isMockModeProject({} as any), false);
});

test('loadProjectVars preserves QA skill inputs and rejects an invalid farm default', async (t) => {
  const qa = {
    default_profile: 'changes',
    profiles: [
      {
        id: 'changes',
        title: 'Validate changes',
        template_id: 'validation/shared',
        inputs: { scope: { kind: 'window', hours: 24 } },
      },
    ],
  };
  for (const invalid of [false, true]) {
    const project = `qa-config-${process.pid}-${invalid}`;
    const directory = path.join(farmslotRoot(), 'projects', project);
    await mkdir(directory, { recursive: true });
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(
      path.join(directory, 'project.json'),
      JSON.stringify({
        name: project,
        qa: { ...qa, default_profile: invalid ? 'missing' : 'changes' },
      }),
    );
    if (invalid) {
      await assert.rejects(() => loadProjectVars(project), /QA default preset does not exist/);
    } else {
      assert.deepEqual((await loadProjectVars(project)).projectJson.qa, qa);
    }
  }
});

test('execution-template config accepts portable sources/defaults and rejects unsafe roots', () => {
  const valid: RawProjectJson = {
    execution_templates: {
      sources: [
        {
          id: 'package:canonical',
          kind: 'package',
          root: { env: 'CANONICAL_ROOT' },
          subpath: 'references/templates',
        },
        {
          id: 'team:trading',
          kind: 'workspace',
          root: { projectPath: 'libraries/trading' },
          subpath: 'checklists',
          domains: ['trading'],
        },
      ],
      defaults: [
        {
          when: {
            flow: 'fix-bug',
            platform: 'mobile',
            runMode: 'autonomous',
            domain: 'trading',
          },
          templateId: 'fix-bug/autonomous.mobile',
        },
      ],
    },
  };
  assert.doesNotThrow(() => validateExecutionTemplatesConfig(valid, 'project.json'));

  assert.throws(
    () =>
      validateExecutionTemplatesConfig(
        {
          execution_templates: {
            sources: [
              {
                id: 'bad',
                kind: 'package',
                root: { projectPath: '../outside' },
              },
            ],
          },
        },
        'project.json',
      ),
    /safe relative path/,
  );
  assert.throws(
    () =>
      validateExecutionTemplatesConfig(
        {
          execution_templates: {
            sources: [{ id: 'bad', kind: 'project' as never, root: { env: 'ROOT' } }],
          },
        },
        'project.json',
      ),
    /kind must be/,
  );
});

test('command_env validates domain names and environment mutation shapes', () => {
  assert.doesNotThrow(() =>
    validateCommandEnvConfig(
      {
        command_env: {
          set: { SHARED: 'literal' },
          domains: { trading: { unset: ['OLD'], set: { LIBRARY: '{{repo}}' } } },
        },
      },
      'project.json',
    ),
  );
  assert.throws(
    () =>
      validateCommandEnvConfig(
        { command_env: { domains: { 'Bad Domain': { set: { VALUE: 'x' } } } } },
        'project.json',
      ),
    /domains key/,
  );
  assert.throws(
    () =>
      validateCommandEnvConfig(
        { command_env: { domains: { trading: { set: { 'BAD-NAME': 'x' } } } } },
        'project.json',
      ),
    /valid environment names/,
  );
});

test('isHttpFetchForbiddenPort flags CDP ports that Node fetch refuses', () => {
  assert.equal(isHttpFetchForbiddenPort(6665), true);
  assert.equal(isHttpFetchForbiddenPort(6666), true);
  assert.equal(isHttpFetchForbiddenPort(7665), false);
  assert.equal(isHttpFetchForbiddenPort(7666), false);
});

test('getOrchestratorTaskRoot uses sandbox path for mock projects', () => {
  assert.equal(
    getOrchestratorTaskRoot('farmslot-farm', {
      external: { mock_mode: true },
      task_dir: '.sandbox/farmslot-farm/worker-task',
    } as any),
    path.join(farmslotRoot(), '.sandbox', 'farmslot-farm', 'tasks'),
  );
});

test('getOrchestratorTaskRoot uses projects path for normal projects', () => {
  assert.equal(
    getOrchestratorTaskRoot('example-mobile-farm', {} as any),
    path.join(farmslotRoot(), 'projects', 'example-mobile-farm', 'tasks'),
  );
});

test('resolveProjectTaskDirName prefers task_dir then paths.artifact_dir then default', () => {
  assert.equal(
    resolveProjectTaskDirName({
      task_dir: 'custom/tasks',
      paths: { artifact_dir: 'temp/tasks' },
    } as any),
    'custom/tasks',
  );
  assert.equal(
    resolveProjectTaskDirName({ paths: { artifact_dir: 'temp/tasks' } } as any),
    'temp/tasks',
  );
  assert.equal(resolveProjectTaskDirName({} as any), '.task');
});

test('resolveTaskRelDir derives task-relative directories from task roots', () => {
  assert.equal(
    resolveTaskRelDir(
      path.join(farmslotRoot(), 'projects', 'demo-project', 'tasks', 'feature', 'TASK.md'),
      path.join(farmslotRoot(), 'projects', 'demo-project', 'tasks'),
    ),
    'feature',
  );
});

test('resolveTaskRelDir rejects task files outside the task root', () => {
  assert.equal(
    resolveTaskRelDir(
      path.join(farmslotRoot(), 'projects', 'other-project', 'tasks', 'feature', 'TASK.md'),
      path.join(farmslotRoot(), 'projects', 'demo-project', 'tasks'),
    ),
    null,
  );
});

test('resolveTaskRelDir supports alternate task filenames when requested', () => {
  assert.equal(
    resolveTaskRelDir(
      path.join(farmslotRoot(), 'projects', 'demo-project', 'tasks', 'feature', 'REVIEW.md'),
      path.join(farmslotRoot(), 'projects', 'demo-project', 'tasks'),
      'REVIEW.md',
    ),
    'feature',
  );
});

test('loadProjectVars resolves documented recipe_dir default and rejects other placeholders in paths', async (t) => {
  const project = `paths-placeholder-config-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      paths: { runtime_dir: '.agent', recipe_dir: '{{runtime_dir}}/recipes' },
    }),
  );
  const pv = await loadProjectVars(project);
  assert.equal(pv.recipeDir, '.agent/recipes');

  for (const paths of [
    { runtime_dir: '{{smuggled}}/state' },
    { artifact_dir: 'x/{{smuggled}}' },
    { recipe_dir: '{{smuggled}}/recipes' },
  ]) {
    const invalidProject = `${project}-${Object.keys(paths)[0]}`;
    const invalidDir = path.join(farmslotRoot(), 'projects', invalidProject);
    await mkdir(invalidDir, { recursive: true });
    t.after(async () => {
      await rm(invalidDir, { recursive: true, force: true });
    });
    await writeFile(
      path.join(invalidDir, 'project.json'),
      JSON.stringify({ name: invalidProject, paths }),
    );
    await assert.rejects(
      () => loadProjectVars(invalidProject),
      /must not contain template placeholders.*\{\{smuggled\}\}/,
    );
  }
});

for (const [key, known, refused] of [
  ['privacy_tier', 'employer', ['Employer', 'public', null]],
  ['auto_failover', 'same-runner-only', ['Off', 'always', null]],
] as const)
  test(`loadProjectVars accepts a known ${key} and refuses any other value`, async (t) => {
    const project = `${key.replace('_', '-')}-config-${process.pid}`;
    const projectDir = path.join(farmslotRoot(), 'projects', project);
    await mkdir(projectDir, { recursive: true });
    t.after(() => rm(projectDir, { recursive: true, force: true }));
    const load = async (value: unknown) => {
      await writeFile(
        path.join(projectDir, 'project.json'),
        JSON.stringify({ name: project, [key]: value }),
      );
      invalidateProjectVarsCache(project);
      return (await loadProjectVars(project)).projectJson[key];
    };
    assert.equal(await load(known), known);
    assert.equal(await load(undefined), undefined);
    for (const value of refused)
      await assert.rejects(() => load(value), new RegExp(`${key} must be one of`));
  });

test('loadProjectVars validates auto_recovery disabled_patterns as string array', async (t) => {
  const project = `auto-recovery-config-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      auto_recovery: {
        enabled: true,
        maxAttempts: 1,
        allowedSteps: ['prepare'],
        allowedCategories: ['infra'],
        disabled_patterns: ['devserver-crashed'],
        llm: { enabled: false, dailyUsdCap: 0 },
      },
    }),
  );
  await assert.doesNotReject(() => loadProjectVars(project));
  const invalidProject = `${project}-invalid`;
  const invalidDir = path.join(farmslotRoot(), 'projects', invalidProject);
  await mkdir(invalidDir, { recursive: true });
  t.after(async () => {
    await rm(invalidDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(invalidDir, 'project.json'),
    JSON.stringify({ name: invalidProject, auto_recovery: { disabled_patterns: ['ok', 42] } }),
  );
  await assert.rejects(
    () => loadProjectVars(invalidProject),
    /auto_recovery\.disabled_patterns must be a string\[\]/,
  );
});

test('loadProjectVars rejects unknown auto_recovery categories', async (t) => {
  const project = `auto-recovery-category-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({ name: project, auto_recovery: { allowedCategories: ['flaky'] } }),
  );
  await assert.rejects(
    () => loadProjectVars(project),
    /auto_recovery\.allowedCategories contains an unknown failure category/,
  );
});

test('loadProjectVars validates publication_review snake_case config', async (t) => {
  const project = `publication-review-config-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      publication_review: {
        dev: { minimum_reviews: 0 },
        'fix-bug': { minimum_reviews: 1 },
      },
    }),
  );
  await assert.doesNotReject(() => loadProjectVars(project));

  const invalidProject = `${project}-invalid`;
  const invalidDir = path.join(farmslotRoot(), 'projects', invalidProject);
  await mkdir(invalidDir, { recursive: true });
  t.after(async () => {
    await rm(invalidDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(invalidDir, 'project.json'),
    JSON.stringify({
      name: invalidProject,
      publication_review: { dev: { minimum_reviews: -1 } },
    }),
  );
  await assert.rejects(
    () => loadProjectVars(invalidProject),
    /publication_review\.dev\.minimum_reviews must be a non-negative integer/,
  );
});

test('loadProjectVars validates roadmap farmslot_command config', async (t) => {
  const project = `roadmap-config-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      roadmap: {
        farmslot_command: 'yarn workspace @farmslot/cli farmslot',
      },
    }),
  );
  const vars = await loadProjectVars(project);
  assert.equal(vars.roadmap?.farmslotCommand, 'yarn workspace @farmslot/cli farmslot');

  const invalidProject = `${project}-invalid`;
  const invalidDir = path.join(farmslotRoot(), 'projects', invalidProject);
  await mkdir(invalidDir, { recursive: true });
  t.after(async () => {
    await rm(invalidDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(invalidDir, 'project.json'),
    JSON.stringify({ name: invalidProject, roadmap: { farmslot_command: 42 } }),
  );
  await assert.rejects(
    () => loadProjectVars(invalidProject),
    /roadmap\.farmslot_command must be a string/,
  );
});

test('loadProjectVars validates debrief prompt_file and ask_on_clean config', async (t) => {
  const project = `debrief-config-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      debrief: {
        prompt_file: 'templates/debrief.md',
        ask_on_clean: true,
      },
    }),
  );
  const vars = await loadProjectVars(project);
  assert.deepEqual(vars.debrief, {
    promptFile: 'templates/debrief.md',
    askOnClean: true,
  });

  for (const [suffix, debrief, pattern] of [
    [
      'traversal',
      { prompt_file: '../escape.md' },
      /debrief\.prompt_file must be a project-relative \.md path/,
    ],
    [
      'absolute',
      { prompt_file: '/tmp/debrief.md' },
      /debrief\.prompt_file must be a project-relative \.md path/,
    ],
    [
      'non-md',
      { prompt_file: 'templates/debrief.txt' },
      /debrief\.prompt_file must be a project-relative \.md path/,
    ],
    ['ask-type', { ask_on_clean: 'yes' }, /debrief\.ask_on_clean must be a boolean/],
    ['unknown', { extra: true }, /unknown debrief key/],
  ] as const) {
    const badProject = `${project}-${suffix}`;
    const badDir = path.join(farmslotRoot(), 'projects', badProject);
    await mkdir(badDir, { recursive: true });
    t.after(async () => {
      await rm(badDir, { recursive: true, force: true });
    });
    await writeFile(
      path.join(badDir, 'project.json'),
      JSON.stringify({ name: badProject, debrief }),
    );
    await assert.rejects(() => loadProjectVars(badProject), pattern);
  }
});

const PREPARE_CONFIG_PATH = 'projects/test/project.json';

function prepareJson(prepare: unknown) {
  return { name: 'test', prepare } as Parameters<typeof validatePrepareConfig>[0];
}

test('validatePrepareConfig accepts a full profile set with fallback chain', () => {
  assert.doesNotThrow(() =>
    validatePrepareConfig(
      prepareJson({
        default: 'full',
        profiles: {
          full: { phases: ['git', 'fixtures', 'deps', 'preflight', 'health'] },
          relaunch: {
            label: 'Switch branch + relaunch app',
            phases: ['git', 'fixtures', 'preflight', 'health'],
            hooks: { preflight: 'bash relaunch.sh {{slot_id}}' },
            requires: ['deps_current', 'dev_server_up'],
            fallback: 'full',
          },
          attach: { phases: ['health'], requires: ['health_ok'], fallback: 'relaunch' },
        },
      }),
      PREPARE_CONFIG_PATH,
    ),
  );
});

// Pinned comparison runs (a comparison run with a startRef) select only from
// prepare.pinned_profiles, strictly. Each listed profile declares what it installs.
const PINNED_PROFILES = {
  runtime: { phases: ['git', 'deps', 'preflight'] },
  full: { phases: ['git', 'deps', 'preflight', 'health'], pinned_kind: 'source' },
  runway: {
    phases: ['git', 'deps', 'preflight'],
    requires: ['artifact_available'],
    fallback: 'runtime',
    pinned_kind: 'runway',
  },
};
const PLATFORMS = { ios: {}, android: {} };

function pinnedJson(pinned: unknown, extra: Record<string, unknown> = {}) {
  return {
    name: 'test',
    platforms: PLATFORMS,
    prepare: { default: 'runtime', profiles: PINNED_PROFILES, pinned_profiles: pinned, ...extra },
  } as Parameters<typeof validatePrepareConfig>[0];
}

test('prepare.pinned_profiles accepts a list or a per-platform object of pinned profiles', () => {
  assert.doesNotThrow(() =>
    validatePrepareConfig(pinnedJson(['runway', 'full']), PREPARE_CONFIG_PATH),
  );
  assert.doesNotThrow(() =>
    validatePrepareConfig(
      pinnedJson({ ios: ['runway', 'full'], android: ['full'] }),
      PREPARE_CONFIG_PATH,
    ),
  );
});

test('prepare.pinned_profiles rejects lists a pinned run could not use', () => {
  const rejects = (pinned: unknown, pattern: RegExp, message: string) =>
    assert.throws(
      () => validatePrepareConfig(pinnedJson(pinned), PREPARE_CONFIG_PATH),
      pattern,
      message,
    );
  rejects([], /pinned_profiles must be a non-empty array/, 'empty');
  rejects('runway', /pinned_profiles must be an array or an object keyed by platform/, 'a string');
  rejects(['runway', 'runway'], /pinned_profiles contains duplicates/, 'duplicates');
  rejects(['missing'], /pinned_profiles names unknown profile "missing"/, 'unknown profile');
  // runtime declares no pinned_kind: strict selection would pass vacuously on it.
  rejects(['runtime'], /pinned_profiles lists "runtime", which declares no pinned_kind/, 'no kind');
  rejects({ ios: ['runway'], web: ['full'] }, /pinned_profiles\.web is not a platform/, 'platform');
  rejects({ ios: [] }, /pinned_profiles\.ios must be a non-empty array/, 'empty platform list');
  rejects({}, /pinned_profiles must name at least one platform/, 'empty object');
});

test('pinned_kind is runway or source, and only on named profiles', () => {
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git'], pinned_kind: 'cached' } } }),
        PREPARE_CONFIG_PATH,
      ),
    /prepare\.profiles\.full\.pinned_kind must be one of: runway, source/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({
          core: { phases: ['git'], pinned_kind: 'source' },
          profiles: { full: { phases: ['git'] } },
        }),
        PREPARE_CONFIG_PATH,
      ),
    /prepare\.core\.pinned_kind is not valid for core prepare/,
  );
});

test('normalizeRawProjectPrepare carries pinned_profiles and pinned_kind', () => {
  const listed = normalizeRawProjectPrepare(pinnedJson(['runway', 'full']).prepare);
  assert.deepEqual(listed?.pinnedProfiles, ['runway', 'full']);
  assert.equal(listed?.profiles?.runway?.pinnedKind, 'runway');
  assert.equal(listed?.profiles?.full?.pinnedKind, 'source');
  assert.equal(listed?.profiles?.runtime?.pinnedKind, undefined);
  const perPlatform = normalizeRawProjectPrepare(
    pinnedJson({ ios: ['runway', 'full'], android: ['full'] }).prepare,
  );
  assert.deepEqual(perPlatform?.pinnedProfiles, { ios: ['runway', 'full'], android: ['full'] });
});

test('validatePrepareConfig is a no-op without a prepare block', () => {
  assert.doesNotThrow(() => validatePrepareConfig({ name: 'test' }, PREPARE_CONFIG_PATH));
});

test('validatePrepareConfig rejects structural errors', () => {
  assert.throws(
    () => validatePrepareConfig(prepareJson([]), PREPARE_CONFIG_PATH),
    /prepare must be an object/,
  );
  assert.throws(
    () => validatePrepareConfig(prepareJson({}), PREPARE_CONFIG_PATH),
    /must define core or at least one profile/,
  );
  assert.throws(
    () => validatePrepareConfig(prepareJson({ profiles: {} }), PREPARE_CONFIG_PATH),
    /must define core or at least one profile/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { Bad_Name: { phases: ['git'] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /key "Bad_Name" is invalid/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({
          core: { phases: ['git'] },
          profiles: { core: { phases: ['git', 'deps'] } },
        }),
        PREPARE_CONFIG_PATH,
      ),
    /reserved profile "core"/,
  );
});

test('validatePrepareConfig rejects bad phases', () => {
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: [] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /phases must be a non-empty array/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git', 'compile'] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /unknown phase "compile"/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git', 'git'] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /phases contains duplicates/,
  );
});

test('validatePrepareConfig rejects bad requires and missing fallback', () => {
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git'], requires: ['cdp_up'] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /unknown check "cdp_up"/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git'], requires: ['health_ok'] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /declares requires but no fallback profile/,
  );
});

test('validatePrepareConfig accepts the artifact_available requirement with a fallback', () => {
  assert.doesNotThrow(() =>
    validatePrepareConfig(
      prepareJson({
        default: 'runway',
        profiles: {
          'ensure-js-runtime': { phases: ['git', 'deps'] },
          runway: {
            phases: ['git', 'preflight'],
            requires: ['artifact_available'],
            fallback: 'ensure-js-runtime',
          },
        },
      }),
      PREPARE_CONFIG_PATH,
    ),
  );
});

test('validatePrepareConfig rejects bad fallback references and cycles', () => {
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git'], fallback: 'missing' } } }),
        PREPARE_CONFIG_PATH,
      ),
    /fallback must name an existing profile/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ profiles: { full: { phases: ['git'], fallback: 'full' } } }),
        PREPARE_CONFIG_PATH,
      ),
    /fallback must not be itself/,
  );
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({
          profiles: {
            a: { phases: ['git'], requires: ['health_ok'], fallback: 'b' },
            b: { phases: ['git'], requires: ['health_ok'], fallback: 'a' },
          },
        }),
        PREPARE_CONFIG_PATH,
      ),
    /fallback chain from "a" contains a cycle/,
  );
});

test('validatePrepareConfig rejects unknown default profile', () => {
  assert.throws(
    () =>
      validatePrepareConfig(
        prepareJson({ default: 'fast', profiles: { full: { phases: ['git'] } } }),
        PREPARE_CONFIG_PATH,
      ),
    /prepare\.default must name an existing profile/,
  );
});

test('loadProjectVars validates the prepare block', async (t) => {
  const project = `prepare-config-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      prepare: { profiles: { full: { phases: ['git', 'health'], requires: ['health_ok'] } } },
    }),
  );
  await assert.rejects(() => loadProjectVars(project), /declares requires but no fallback profile/);
});

test('resolveProjectRuntimeDir reads paths.runtime_dir from project.json', async (t) => {
  const project = `runtime-dir-${process.pid}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      paths: { runtime_dir: 'temp/recipe/runtime' },
    }),
  );

  assert.equal(await resolveProjectRuntimeDir(project), 'temp/recipe/runtime');
  assert.equal(await resolveProjectRuntimeDir(null), '.agent');
  assert.equal(await resolveProjectRuntimeDir('missing-project-xyz'), '.agent');
});

test('isIgnoredPoolFile hides the demo pool unless FARMSLOT_DEMO_POOL=1', () => {
  const prev = process.env.FARMSLOT_DEMO_POOL;
  try {
    delete process.env.FARMSLOT_DEMO_POOL;
    assert.equal(isIgnoredPoolFile('example.json'), true);
    assert.equal(isIgnoredPoolFile('notes.md'), true);
    assert.equal(isIgnoredPoolFile('agent-contexts-12345.json'), true);
    assert.equal(isIgnoredPoolFile('farmslot-demo.json'), true);
    assert.equal(isIgnoredPoolFile('macbook.json'), false);
    process.env.FARMSLOT_DEMO_POOL = '1';
    assert.equal(isIgnoredPoolFile('farmslot-demo.json'), false);
  } finally {
    if (prev === undefined) delete process.env.FARMSLOT_DEMO_POOL;
    else process.env.FARMSLOT_DEMO_POOL = prev;
  }
});

test('numeric and boolean project fields reach shell callers', () => {
  // These are read via `farmslot internal project-field` and then folded into
  // `${VAR:-<default>}`. Returning '' for a number meant every configured
  // numeric value silently lost to the hardcoded default —
  // metamask-extension-farm sets timeouts.build_manifest_s=600 and preflight
  // used 180 for every build, then reported the resulting timeout as "a real
  // source/build error".
  const projectJson = {
    name: 'demo-farm',
    timeouts: { build_manifest_s: 600, zero_s: 0 },
    flags: { enabled: true, disabled: false },
    nested: { obj: { a: 1 }, list: [1, 2] },
  } as unknown as Parameters<typeof getProjectField>[0];

  assert.equal(getProjectField(projectJson, 'timeouts.build_manifest_s'), '600');
  assert.equal(getProjectField(projectJson, 'timeouts.zero_s'), '0');
  assert.equal(getProjectField(projectJson, 'flags.enabled'), 'true');
  assert.equal(getProjectField(projectJson, 'flags.disabled'), 'false');
  assert.equal(getProjectField(projectJson, 'name'), 'demo-farm');

  // Objects and arrays have no single shell value and stay empty.
  assert.equal(getProjectField(projectJson, 'nested.obj'), '');
  assert.equal(getProjectField(projectJson, 'nested.list'), '');
  assert.equal(getProjectField(projectJson, 'missing.path'), '');
});

test('affected-resource metadata validates, defaults, and keeps absent distinct from empty', () => {
  const slotActions = {
    'browser-start': { label: 'start', command: 'start' },
    'browser-health': { label: 'health', command: 'health' },
    'browser-stop': { label: 'stop', command: 'stop' },
  };
  const resources = {
    'browser-cdp': {
      label: 'Browser',
      type: 'browser' as const,
      hooks: { boot: 'boot', health: 'health', shutdown: 'stop' },
    },
  };
  const provider = {
    label: 'Browser',
    version: '1',
    share_policy: 'exclusive' as const,
    cost: { class: 'high', resources: [{ id: 'cdp-port', access: 'exclusive' as const }] },
    actions: {
      acquire: { kind: 'slot-action' as const, action_id: 'browser-start' },
      health: { kind: 'slot-action' as const, action_id: 'browser-health' },
      release: { kind: 'slot-action' as const, action_id: 'browser-stop' },
    },
    release_effects: ['stop browser'],
  };
  const project = (affected?: unknown) =>
    ({
      slot_actions: slotActions,
      resources,
      runtime_capabilities: {
        providers: {
          'browser-cdp': {
            ...provider,
            ...(affected === undefined ? {} : { affected_resources: affected }),
          },
        },
      },
    }) as RawProjectJson;

  // Absent stays absent so the parking resolver still derives the claim.
  const absent = project();
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(absent, 'project.json'));
  assert.equal(
    normalizeRawRuntimeCapabilities(absent.runtime_capabilities)?.providers['browser-cdp']
      ?.affectedResources,
    undefined,
  );

  // An empty array survives normalization as the explicit "touches nothing" claim.
  const empty = project([]);
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(empty, 'project.json'));
  assert.deepEqual(
    normalizeRawRuntimeCapabilities(empty.runtime_capabilities)?.providers['browser-cdp']
      ?.affectedResources,
    [],
  );

  // Omitted ownership and release_effect take the documented defaults.
  const defaulted = project([{ resource_id: 'browser-cdp' }]);
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(defaulted, 'project.json'));
  assert.deepEqual(
    normalizeRawRuntimeCapabilities(defaulted.runtime_capabilities)?.providers['browser-cdp']
      ?.affectedResources,
    [{ resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'stop' }],
  );

  const declared = project([
    { resource_id: 'browser-cdp', ownership: 'slot-lifecycle', release_effect: 'retain' },
  ]);
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(declared, 'project.json'));
  assert.deepEqual(
    normalizeRawRuntimeCapabilities(declared.runtime_capabilities)?.providers['browser-cdp']
      ?.affectedResources,
    [{ resourceId: 'browser-cdp', ownership: 'slot-lifecycle', releaseEffect: 'retain' }],
  );

  assert.throws(
    () => validateRuntimeCapabilitiesConfig(project([{ resource_id: 'nope' }]), 'project.json'),
    /affected_resources\.0\.resource_id must name an existing resource/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project([{ resource_id: 'browser-cdp', ownership: 'slot' }]),
        'project.json',
      ),
    /affected_resources\.0\.ownership must be capability or slot-lifecycle/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project([{ resource_id: 'browser-cdp', release_effect: 'keep' }]),
        'project.json',
      ),
    /affected_resources\.0\.release_effect must be stop or retain/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project([{ resource_id: 'browser-cdp' }, { resource_id: 'browser-cdp' }]),
        'project.json',
      ),
    /affected_resources\.1\.resource_id is declared twice/,
  );
  assert.throws(
    () => validateRuntimeCapabilitiesConfig(project('all'), 'project.json'),
    /affected_resources must be an array/,
  );

  // An inherited key is not a resource. A plain index check accepted these.
  for (const inherited of ['constructor', 'toString', '__proto__']) {
    assert.throws(
      () =>
        validateRuntimeCapabilitiesConfig(project([{ resource_id: inherited }]), 'project.json'),
      /resource_id must name an existing resource/,
      `${inherited} must not pass as a resource id`,
    );
  }
});

test('a release_effect claim must match the hooks its resource actually has', () => {
  const slotActions = {
    'browser-start': { label: 'start', command: 'start' },
    'browser-health': { label: 'health', command: 'health' },
    'browser-stop': { label: 'stop', command: 'stop' },
  };
  const provider = {
    label: 'Browser',
    version: '1',
    share_policy: 'exclusive' as const,
    cost: { class: 'high', resources: [{ id: 'cdp-port', access: 'exclusive' as const }] },
    actions: {
      acquire: { kind: 'slot-action' as const, action_id: 'browser-start' },
      health: { kind: 'slot-action' as const, action_id: 'browser-health' },
      release: { kind: 'slot-action' as const, action_id: 'browser-stop' },
    },
    release_effects: ['stop browser'],
  };
  const project = (resources: unknown, affected: unknown) =>
    ({
      slot_actions: slotActions,
      resources,
      runtime_capabilities: {
        providers: { 'browser-cdp': { ...provider, affected_resources: affected } },
      },
    }) as RawProjectJson;

  const full = {
    device: {
      label: 'Device',
      type: 'device' as const,
      hooks: { boot: 'boot', health: 'health', shutdown: 'stop' },
    },
  };
  const noBoot = {
    device: {
      label: 'Device',
      type: 'device' as const,
      hooks: { health: 'health', shutdown: 'true' },
    },
  };
  const opaque = {
    device: { label: 'Device', type: 'device' as const, hooks: { shutdown: 'true' } },
  };
  const watchOnly = {
    device: {
      label: 'Device',
      type: 'device' as const,
      watch: { type: 'port-listen', port: '9323' },
      hooks: { shutdown: 'true' },
    },
  };

  // A device with no boot hook cannot honour a `stop` claim, but `retain` is
  // exactly what it can honour, so long as it can be health-checked.
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project(noBoot, [{ resource_id: 'device', release_effect: 'stop' }]),
        'project.json',
      ),
    /lacks boot and shutdown hooks/,
  );
  assert.doesNotThrow(() =>
    validateRuntimeCapabilitiesConfig(
      project(noBoot, [{ resource_id: 'device', release_effect: 'retain' }]),
      'project.json',
    ),
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project(opaque, [{ resource_id: 'device', release_effect: 'retain' }]),
        'project.json',
      ),
    /no health hook to prove it stayed running/,
  );
  // A watch is not a health signal: polling reports a resource with no health
  // hook as `unknown`, so restore could never verify a watch-only resource.
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project(watchOnly, [{ resource_id: 'device', release_effect: 'retain' }]),
        'project.json',
      ),
    /no health hook to prove it stayed running/,
  );
  // An omitted release_effect defaults to `stop` and is held to the same bar.
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project(noBoot, [{ resource_id: 'device' }]),
        'project.json',
      ),
    /lacks boot and shutdown hooks/,
  );
  assert.doesNotThrow(() =>
    validateRuntimeCapabilitiesConfig(project(full, [{ resource_id: 'device' }]), 'project.json'),
  );
});

test('resource claim scope defaults to slot and rejects an unknown value', () => {
  const project = (scope?: unknown) =>
    ({
      slot_actions: {
        'browser-start': { label: 'Start', command: 'start' },
        'browser-health': { label: 'Health', command: 'health' },
        'browser-stop': { label: 'Stop', command: 'stop' },
      },
      runtime_capabilities: {
        providers: {
          'browser-cdp': {
            label: 'Browser',
            version: '1',
            share_policy: 'exclusive' as const,
            cost: {
              class: 'high',
              resources: [
                {
                  id: 'cdp-port',
                  access: 'exclusive' as const,
                  ...(scope === undefined ? {} : { scope }),
                },
              ],
            },
            actions: {
              acquire: { kind: 'slot-action' as const, action_id: 'browser-start' },
              health: { kind: 'slot-action' as const, action_id: 'browser-health' },
              release: { kind: 'slot-action' as const, action_id: 'browser-stop' },
            },
            release_effects: ['stop browser'],
          },
        },
      },
    }) as RawProjectJson;

  const implicit = project();
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(implicit, 'project.json'));
  assert.deepEqual(
    normalizeRawRuntimeCapabilities(implicit.runtime_capabilities)?.providers['browser-cdp']?.cost
      .resources,
    [{ id: 'cdp-port', access: 'exclusive', scope: 'slot' }],
  );

  const fleet = project('fleet');
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(fleet, 'project.json'));
  assert.equal(
    normalizeRawRuntimeCapabilities(fleet.runtime_capabilities)?.providers['browser-cdp']?.cost
      .resources[0]?.scope,
    'fleet',
  );

  assert.throws(
    () => validateRuntimeCapabilitiesConfig(project('cluster'), 'project.json'),
    /cost\.resources\.0\.scope must be slot, machine, or fleet/,
  );
});

test('shared claim capacity is validated and survives normalization', () => {
  const project = (capacity: number, access = 'shared'): RawProjectJson => ({
    slot_actions: { permit: { label: 'Permit', command: 'true' } },
    runtime_capabilities: {
      providers: {
        permit: {
          label: 'Permit',
          version: '1',
          share_policy: 'exclusive',
          cost: { class: 'low', resources: [{ id: 'network', access, scope: 'fleet', capacity }] },
          actions: {
            acquire: { kind: 'slot-action', action_id: 'permit' },
            health: { kind: 'slot-action', action_id: 'permit' },
            release: { kind: 'slot-action', action_id: 'permit' },
          },
          affected_resources: [],
          release_effects: ['Release permit'],
        },
      },
    },
  });
  const configured = project(2);
  validateRuntimeCapabilitiesConfig(configured, 'project.json');
  assert.equal(
    normalizeRawRuntimeCapabilities(configured.runtime_capabilities)?.providers.permit?.cost
      .resources[0]?.capacity,
    2,
  );
  for (const capacity of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () => validateRuntimeCapabilitiesConfig(project(capacity), 'project.json'),
      /capacity must be a positive integer/,
    );
  assert.throws(
    () => validateRuntimeCapabilitiesConfig(project(2, 'exclusive'), 'project.json'),
    /shared claim/,
  );
});

function recordingProject(): RawProjectJson {
  return {
    slot_actions: { record: { label: 'Record', command: 'record' } },
    runtime_capabilities: {
      providers: {
        recording: {
          label: 'Recording',
          version: '1',
          share_policy: 'exclusive',
          cost: {
            class: 'low',
            resources: [
              {
                id: 'recorder',
                access: 'exclusive',
                scope: 'machine',
                binding: 'recording-target',
              },
            ],
          },
          parameters: {
            type: 'object',
            required: ['recording'],
            additionalProperties: false,
            properties: {
              recording: {
                type: 'object',
                required: ['backend', 'target'],
                additionalProperties: false,
                properties: {
                  backend: { const: 'cdp-video' },
                  target: {
                    type: 'object',
                    required: ['kind', 'host', 'port', 'targetId'],
                    additionalProperties: false,
                    properties: {
                      kind: { const: 'cdp-page' },
                      host: { type: 'string', minLength: 1 },
                      port: { type: 'integer', minimum: 1, maximum: 65535 },
                      targetId: { type: 'string', minLength: 1 },
                    },
                  },
                },
              },
            },
          },
          actions: {
            acquire: { kind: 'slot-action', action_id: 'record' },
            health: { kind: 'slot-action', action_id: 'record' },
            release: { kind: 'slot-action', action_id: 'record' },
          },
          release_effects: ['stop recording'],
        },
      },
    },
  };
}

test('recording target binding and provider parameter restrictions survive normalization', () => {
  const config = recordingProject();
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(config, 'project.json'));
  const raw = config.runtime_capabilities!.providers!.recording!;
  const normalized = normalizeRawRuntimeCapabilities(config.runtime_capabilities)!.providers
    .recording!;
  assert.deepEqual(normalized.cost.resources, raw.cost!.resources);
  assert.deepEqual(normalized.parameters, raw.parameters);
  assert.equal(normalized.cost.resources[0]!.binding, 'recording-target');
});

test('recording bindings require known binding, exclusive access, explicit target scope and parameters', () => {
  for (const changes of [
    { binding: 'recording' },
    { binding: null },
    { access: 'shared' },
    { scope: undefined },
    { scope: 'slot' },
  ]) {
    const config = recordingProject();
    Object.assign(config.runtime_capabilities!.providers!.recording!.cost!.resources![0]!, changes);
    assert.throws(
      () => validateRuntimeCapabilitiesConfig(config, 'project.json'),
      /binding|recording-target/,
    );
  }
  for (const parameters of [undefined, null, []]) {
    const config = recordingProject();
    Object.assign(config.runtime_capabilities!.providers!.recording!, { parameters });
    assert.throws(() => validateRuntimeCapabilitiesConfig(config, 'project.json'), /parameters/);
  }
  const fleet = recordingProject();
  fleet.runtime_capabilities!.providers!.recording!.cost!.resources![0]!.scope = 'fleet';
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(fleet, 'project.json'));
});

test('host-pressure admission is opt-in, validated, and normalized', () => {
  const slotActions = {
    'browser-start': { label: 'Start browser', command: 'start' },
    'browser-health': { label: 'Check browser', command: 'health' },
    'browser-stop': { label: 'Stop browser', command: 'stop' },
  };
  const provider = {
    label: 'Browser CDP',
    version: '1.0.0',
    share_policy: 'exclusive' as const,
    cost: { class: 'medium' as const, resources: [] },
    actions: {
      acquire: { kind: 'slot-action' as const, action_id: 'browser-start' },
      health: { kind: 'slot-action' as const, action_id: 'browser-health' },
      release: { kind: 'slot-action' as const, action_id: 'browser-stop' },
    },
    release_effects: ['stop browser'],
  };
  const project = (runtime: NonNullable<RawProjectJson['runtime_capabilities']>) =>
    ({ slot_actions: slotActions, runtime_capabilities: runtime }) as RawProjectJson;
  const providers = { 'browser-cdp': provider };

  // Absent block: nothing normalized, so the gateway applies its own `off`.
  const absent = project({ providers });
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(absent, 'project.json'));
  assert.equal(
    normalizeRawRuntimeCapabilities(absent.runtime_capabilities)?.hostPressureAdmission,
    undefined,
  );

  const opted = project({
    providers,
    host_pressure_admission: {
      mode: 'queue',
      load1_critical_multiplier: 2.5,
      cpu_critical_percent: 95,
    },
  });
  assert.doesNotThrow(() => validateRuntimeCapabilitiesConfig(opted, 'project.json'));
  assert.deepEqual(
    normalizeRawRuntimeCapabilities(opted.runtime_capabilities)?.hostPressureAdmission,
    { mode: 'queue', load1CriticalMultiplier: 2.5, cpuCriticalPercent: 95 },
  );

  // An unknown mode is rejected rather than silently treated as enforcing.
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({ providers, host_pressure_admission: { mode: 'enabled' } }),
        'project.json',
      ),
    /host_pressure_admission\.mode must be off, refuse, queue/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({ providers, host_pressure_admission: {} }),
        'project.json',
      ),
    /host_pressure_admission\.mode is required/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({
          providers,
          host_pressure_admission: { mode: 'refuse', cpu_critical_percent: 0 },
        }),
        'project.json',
      ),
    /cpu_critical_percent must be a number greater than 0 and at most 100/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({
          providers,
          host_pressure_admission: { mode: 'refuse', disk_critical_percent: 101 },
        }),
        'project.json',
      ),
    /disk_critical_percent must be a number greater than 0 and at most 100/,
  );
  assert.throws(
    () =>
      validateRuntimeCapabilitiesConfig(
        project({
          providers,
          host_pressure_admission: { mode: 'refuse', load1_critical_multiplier: -1 },
        }),
        'project.json',
      ),
    /load1_critical_multiplier must be a positive number/,
  );
});

test('required_skills is optional and validated with the pack path', () => {
  assert.doesNotThrow(() => validateRequiredSkillsConfig({}, 'project.json'));
  assert.doesNotThrow(() =>
    validateRequiredSkillsConfig(
      {
        required_skills: {
          root: '.agents/skills',
          rules: [
            {
              id: 'mobile-testing',
              when: { flows: ['dev', 'fix-bug'] },
              skills: [{ name: 'mms-mobile-testing', files: ['SKILL.md'] }],
            },
          ],
        },
      },
      'project.json',
    ),
  );
  assert.throws(
    () =>
      validateRequiredSkillsConfig(
        { required_skills: { root: '.agents/skills', rules: [{ id: 'x', skills: [] }] } },
        'project.json',
      ),
    /project.json: required_skills.rules\[0\].skills must be a non-empty array/,
  );
});
