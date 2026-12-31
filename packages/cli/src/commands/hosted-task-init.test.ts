import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  candidateExecutionTemplate,
  EXECUTION_TEMPLATE_CATALOG_DIR,
  EXECUTION_TEMPLATE_CATALOG_FILE,
  type ExecutionTemplateCatalogSnapshot,
} from '@farmslot/agent-runtime';
import {
  EVAL_REVIEW_COMMENTS,
  EVAL_REVIEW_REPORT,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import { fixture } from '../../test/helpers/project-doctor.js';

import {
  hostedRequiredSkills,
  type HostedTaskInitRequest,
  hostedTaskRecipeHostOptions,
  type HostedTaskTemplateCatalog,
  hostedTerminalPolicy,
  parseHostedTaskInitRequest,
  runHostedTaskInit,
  selectHostedTaskTemplate,
} from './hosted-task-init.js';

function request(): HostedTaskInitRequest {
  return {
    version: 1,
    slotId: 'fixture-core-1',
    binding: 'static',
    task: {
      taskDir: '/fixture/checkout/tasks/dev/proof',
      flow: 'dev',
      platform: 'core',
      task: { title: 'Retained task', sourceKind: 'text' },
      handoff: { surface: 'farmslot', project: 'fixture', attemptId: 'run-fixture' },
    },
    template: {
      sourceId: 'project:fixture',
      id: 'dev',
      sha256: 'a'.repeat(64),
      selectionReason: 'configured-default',
    },
  };
}

test('private request accepts the declared grammar and rejects executable or gate authority', () => {
  const valid = request();
  assert.deepEqual(parseHostedTaskInitRequest(valid), valid);
  const scripted = { ...valid, runner: 'scripted' };
  assert.deepEqual(parseHostedTaskInitRequest(scripted), scripted);
  assert.throws(() => parseHostedTaskInitRequest({ ...valid, runner: 1 }), /invalid or forbidden/);
  for (const forbidden of [
    { execution: {} },
    { markCommand: 'unfrozen mark' },
    { template: { sources: [] } },
  ])
    assert.throws(
      () => parseHostedTaskInitRequest({ ...valid, task: { ...valid.task, ...forbidden } }),
      /invalid or forbidden/,
    );
  assert.throws(
    () => parseHostedTaskInitRequest({ ...valid, authorizedProviders: ['arbitrary'] }),
    /invalid or forbidden/,
  );
  assert.throws(
    () =>
      parseHostedTaskInitRequest({
        ...valid,
        template: { ...valid.template, selectionReason: 'invented' },
      }),
    /invalid or forbidden/,
  );
});

test('a library selection is part of the request grammar, so a node cannot ignore it', () => {
  const selected = { ...request(), recipeLibraries: { names: ['core'], path: '' } };
  assert.deepEqual(parseHostedTaskInitRequest(selected), selected);
  for (const recipeLibraries of [['core'], { names: [1], path: '' }, { names: ['core'] }])
    assert.throws(
      () => parseHostedTaskInitRequest({ ...request(), recipeLibraries }),
      /invalid or forbidden/,
    );
});

// A run that recorded no base declares none, and the guardrails say so. The
// gateway used to send the prose placeholder `selected reference/base` instead,
// which a worker then searched git history for (eval run 9317844e).
test('a replay that declares no base is accepted', () => {
  const valid = request();
  const parsed = parseHostedTaskInitRequest({
    ...valid,
    task: { ...valid.task, artifactOnlyReplay: { ignoredPaths: ['scripts/**'] } },
  });
  assert.equal(parsed.task.artifactOnlyReplay?.base, undefined);
});

test('private requests validate replay and authored data instead of asserting its type', () => {
  const valid = request();
  assert.throws(
    () =>
      parseHostedTaskInitRequest({
        ...valid,
        task: { ...valid.task, artifactOnlyReplay: { base: 7 } },
      }),
    /invalid or forbidden/,
  );
  assert.throws(
    () =>
      parseHostedTaskInitRequest({
        ...valid,
        task: {
          ...valid.task,
          authored: { taskMarkdown: '# Authored', checklistMarkdown: null, handoff: {} },
        },
      }),
    /invalid or forbidden/,
  );
});

test('temporary request is removed on refusal and ordinary user files are preserved', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-init-wire-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requestFile = path.join(root, `.task-init-${randomUUID()}.json`);
  fs.writeFileSync(requestFile, '{"version":0}');
  await assert.rejects(runHostedTaskInit(requestFile), /invalid or forbidden/);
  assert.equal(fs.existsSync(requestFile), false);
  const userFile = path.join(root, 'project.json');
  fs.writeFileSync(userFile, '{}');
  await assert.rejects(runHostedTaskInit(userFile), /Only owned temporary/);
  assert.equal(fs.readFileSync(userFile, 'utf8'), '{}');
});

test('oversized requests refuse before reading and remove their owned transport file', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-init-bound-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requestFile = path.join(root, `.task-init-${randomUUID()}.json`);
  fs.writeFileSync(requestFile, '');
  fs.truncateSync(requestFile, 8 * 1024 * 1024 + 1);
  await assert.rejects(runHostedTaskInit(requestFile), /at most 8 MiB/);
  assert.equal(fs.existsSync(requestFile), false);
});

/** A pack whose QA template lives in an environment-rooted package source, like the MetaMask packs. */
function qaCatalog(
  t: TestContext,
  rootInMachineEnv: boolean,
): {
  catalog: HostedTaskTemplateCatalog;
  request: Pick<HostedTaskInitRequest, 'task' | 'template'>;
} {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-qa-template-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const template = path.join(root, 'cook/references/templates/qa/default.md');
  fs.mkdirSync(path.dirname(template), { recursive: true });
  fs.writeFileSync(template, '---\nplatforms: [core]\n---\n# QA\n\n- [ ] Observe\n');
  fs.mkdirSync(path.join(root, 'pack/templates'), { recursive: true });
  return {
    catalog: {
      project: {
        projectName: 'fixture',
        projectConfig: path.join(root, 'pack/project.json'),
        projectTemplatesDir: path.join(root, 'pack/templates'),
        projectJson: {
          execution_templates: {
            sources: [
              {
                id: 'package:fixture-cook',
                kind: 'package',
                root: { env: 'FIXTURE_COOK_ROOT' },
                subpath: 'references/templates',
              },
            ],
          },
          qa: { profiles: [{ id: 'release', title: 'Release QA', template_id: 'qa/default' }] },
        },
      },
      slot: {
        platform: 'core',
        machineEnv: rootInMachineEnv ? { FIXTURE_COOK_ROOT: path.join(root, 'cook') } : {},
      },
    },
    request: {
      task: { ...request().task, flow: 'qa' },
      template: {
        sourceId: 'package:fixture-cook',
        id: 'qa/default',
        sha256: createHash('sha256').update(fs.readFileSync(template)).digest('hex'),
        selectionReason: 'explicit',
      },
    },
  };
}

test('QA task selects qa/default from a template root in the slot machine environment', (t) => {
  assert.equal(process.env.FIXTURE_COOK_ROOT, undefined);
  const { catalog, request: qa } = qaCatalog(t, true);
  const { selected, sources } = selectHostedTaskTemplate(catalog, qa);
  assert.equal(selected.entry.id, 'qa/default');
  assert.equal(selected.entry.flow, 'qa');
  assert.equal(selected.entry.sourceId, 'package:fixture-cook');
  assert.equal(selected.entry.sha256, qa.template.sha256);
  assert.deepEqual(
    sources.map((source) => source.id),
    ['project:fixture', 'package:fixture-cook'],
  );
});

test('task-init template drift names the supported pre-launch write-task replay', (t) => {
  const { catalog, request: qa } = qaCatalog(t, true);
  const template = path.join(
    catalog.slot.machineEnv!.FIXTURE_COOK_ROOT,
    'references/templates/qa/default.md',
  );
  fs.appendFileSync(template, '\nChanged after task selection.\n');
  assert.throws(
    () => selectHostedTaskTemplate(catalog, qa),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'TASK_TEMPLATE_CHANGED' &&
      'userAction' in error &&
      typeof error.userAction === 'string' &&
      error.userAction.includes('run.replayStep') &&
      error.userAction.includes('write-task'),
  );
});

test('hosted init uses the selected support catalog outside an installed layout-2 pack and still checks SHA', (t) => {
  const { catalog, request: qa } = qaCatalog(t, true);
  const support = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-support-catalog-')),
  );
  const previous = process.env.FARMSLOT_TASK_SUPPORT_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_TASK_SUPPORT_DIR;
    else process.env.FARMSLOT_TASK_SUPPORT_DIR = previous;
    fs.rmSync(support, { recursive: true, force: true });
  });
  const declaration = catalog.project.projectJson.execution_templates?.sources?.[0];
  assert(declaration);
  const installed = path.join(
    catalog.slot.machineEnv!.FIXTURE_COOK_ROOT,
    'references/templates/qa/default.md',
  );
  const bytes = fs.readFileSync(installed, 'utf8');
  const project = path.join(support, 'projects', catalog.project.projectName);
  const relativeRoot = `${EXECUTION_TEMPLATE_CATALOG_DIR}/cook`;
  const frozen = path.join(project, relativeRoot, 'qa/default.md');
  fs.mkdirSync(path.dirname(frozen), { recursive: true });
  fs.writeFileSync(frozen, bytes);
  const snapshot: ExecutionTemplateCatalogSnapshot = {
    version: 1,
    sources: [{ declaration, relativeRoot, sourceRevision: 'f'.repeat(40), sourceDirty: false }],
  };
  fs.writeFileSync(path.join(project, EXECUTION_TEMPLATE_CATALOG_FILE), JSON.stringify(snapshot));
  fs.appendFileSync(installed, '\nUpdated independently on the node.\n');
  assert.throws(() => selectHostedTaskTemplate(catalog, qa), { code: 'TASK_TEMPLATE_CHANGED' });
  process.env.FARMSLOT_TASK_SUPPORT_DIR = support;
  const selected = selectHostedTaskTemplate(catalog, qa).selected;
  assert.equal(selected.entry.sha256, qa.template.sha256);
  assert.equal(selected.entry.sourceRevision, 'f'.repeat(40));
  assert.equal(selected.entry.sourceDirty, false);
  assert(selected.entry.path.startsWith(project));
  fs.appendFileSync(frozen, '\nTampered shipped template.\n');
  assert.throws(() => selectHostedTaskTemplate(catalog, qa), { code: 'TASK_TEMPLATE_CHANGED' });
});

test('a template source whose root only the gateway has refuses with its name and variable', (t) => {
  const { catalog, request: qa } = qaCatalog(t, false);
  assert.throws(
    () => selectHostedTaskTemplate(catalog, qa),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'TASK_TEMPLATE_SOURCE_UNAVAILABLE' &&
      error.message ===
        'Execution-template source "package:fixture-cook" is unavailable on this node (missing-environment); set FIXTURE_COOK_ROOT in the slot machine environment.',
  );
});

test('hosted task host options let the slot select its adapter, not its device platform', async (t) => {
  // A real pack and provider (adapter "headless") on a slot whose pool platform
  // is a device kind, like the Extension pack's chrome-extension slots.
  const { root } = fixture(t);
  const registry = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-slot-adapter-')));
  t.after(() => fs.rmSync(registry, { recursive: true, force: true }));
  const pack = path.join(registry, 'projects/example');
  fs.cpSync(root, pack, { recursive: true });
  fs.mkdirSync(path.join(registry, 'pool'));
  fs.writeFileSync(
    path.join(registry, 'pool/local.json'),
    JSON.stringify({
      host: 'localhost',
      project: 'example',
      slots: [{ id: 'fixture-ext-1', repo: pack, platform: 'chrome-extension' }],
    }),
  );
  const keys = [
    'FARMSLOT_ROOT',
    'FARMSLOT_WORKSPACE',
    'FARMSLOT_POOL_DIR',
    'FARMSLOT_PROJECTS_DIR',
  ];
  const previous = keys.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.FARMSLOT_ROOT;
  delete process.env.FARMSLOT_WORKSPACE;
  process.env.FARMSLOT_POOL_DIR = path.join(registry, 'pool');
  process.env.FARMSLOT_PROJECTS_DIR = path.join(registry, 'projects');

  const host = await hostedTaskRecipeHostOptions({
    remoteRepo: pack,
    projectName: 'example',
    slotId: 'fixture-ext-1',
    platform: 'chrome-extension',
    resourceVars: {},
  });
  assert.deepEqual(host.tokens, [
    '--target',
    pack,
    '--project',
    'example',
    '--slot',
    'fixture-ext-1',
  ]);
  const shared = await import('@farmslot/recipe-cli/harness');
  const selected = await shared.withProjectRecipeHost(host, async ({ context }) => ({
    adapter: context.adapter?.value,
    slot: context.slot?.value,
  }));
  assert.deepEqual(selected, { adapter: 'headless', slot: 'fixture-ext-1' });
  // Forwarding the pool platform as a flag selected it as the adapter. This
  // single-runtime provider refuses it as incompatible; MetaMask's registry
  // refused it as an unknown adapter on release QA.
  await assert.rejects(
    shared.withProjectRecipeHost(
      { ...host, tokens: [...host.tokens, '--platform', 'chrome-extension'] },
      async () => undefined,
    ),
    /does not support chrome-extension/,
  );
});

test('a native slot keeps selecting its provider family by device platform', async () => {
  for (const platform of ['ios', 'android']) {
    const host = await hostedTaskRecipeHostOptions({
      remoteRepo: '/fixture/checkout',
      projectName: 'example',
      slotId: `fixture-${platform}-1`,
      platform,
      resourceVars: {},
    });
    assert.deepEqual(host.tokens, [
      '--target',
      '/fixture/checkout',
      '--project',
      'example',
      '--platform',
      platform,
      '--slot',
      `fixture-${platform}-1`,
    ]);
    assert.equal(host.domain, undefined);
  }
});

test('hostedTaskRecipeHostOptions forwards the task domain to scope recipe libraries', async () => {
  const host = await hostedTaskRecipeHostOptions(
    {
      remoteRepo: '/fixture/checkout',
      projectName: 'example',
      slotId: 'fixture-ext-1',
      platform: 'chrome-extension',
      resourceVars: {},
    },
    'confirmations',
  );
  assert.equal(host.domain, 'confirmations');
  assert.equal(host.options?.domain, 'confirmations');
});

test("a library selection replaces the node's own library path", async (t) => {
  const inherited = process.env.RECIPE_LIBRARY_PATH;
  process.env.RECIPE_LIBRARY_PATH = 'assets=/node/assets';
  t.after(() => {
    if (inherited === undefined) delete process.env.RECIPE_LIBRARY_PATH;
    else process.env.RECIPE_LIBRARY_PATH = inherited;
  });
  const slot = {
    remoteRepo: '/fixture/checkout',
    projectName: 'example',
    slotId: 'fixture-1',
    platform: 'cli',
    resourceVars: {},
  };
  const selected = await hostedTaskRecipeHostOptions(slot, 'assets', {
    names: ['core', 'notes'],
    path: 'notes=/pack/notes',
  });
  assert.deepEqual(selected.recipeLibraries, ['core', 'notes']);
  assert.equal(selected.load?.env?.RECIPE_LIBRARY_PATH, 'notes=/pack/notes');
  assert.equal('recipeLibraries' in (await hostedTaskRecipeHostOptions(slot)), false);
});

test('normal hosted tasks cannot weaken configured terminal gates', async () => {
  const { builtinTerminalContract } = await import('@farmslot/agent-runtime');
  const { hostedTerminalPolicy } = await import('./hosted-task-init.js');
  const configured = { ...builtinTerminalContract('dev'), acceptance: { require: true } };
  const weakened = { ...configured, acceptance: { require: false } };
  assert.throws(
    () => hostedTerminalPolicy({ ...request().task, terminalContract: weakened }, configured),
    /differs from the node configuration/,
  );
  const projected = hostedTerminalPolicy(
    {
      ...request().task,
      terminalContract: {
        ...configured,
        claimReviewGate: true,
        publicationReview: true,
        recordedEvidenceContractVersion: 1,
      },
    },
    configured,
  );
  assert.equal(projected.claimReviewGate, true);
  assert.equal(projected.publicationReview, true);
  assert.deepEqual(projected.acceptance, { require: true });
});

test('hosted tasks without derived acceptance keep their configured policies', async () => {
  const { builtinTerminalContract } = await import('@farmslot/agent-runtime');
  const { hostedTerminalPolicy } = await import('./hosted-task-init.js');
  for (const flow of ['dev', 'fix-bug', 'review', 'update-branch', 'ci-fix', 'pr-complete']) {
    const configured = builtinTerminalContract(flow);
    const projected = hostedTerminalPolicy(
      { ...request().task, flow, terminalContract: configured },
      configured,
    );
    assert.equal(projected.acceptanceContractVersion, undefined);
    assert.equal(projected.requireSignal, configured.requireSignal);
    assert.deepEqual(projected.commands, configured.commands);
  }
});

// Live blocker on run b7acd46b (TAT-4277, fix-bug/core, normal slot): prepare
// refused with TASK_INIT_POLICY_CHANGED. `unattendedCompletion` is stamped by
// the gateway from `engineState.evalExperiment.review === false`, so it can
// never appear in the node's configured contract; comparing it as policy makes
// every unattended run unlaunchable. It is a run projection like the gates
// beside it, and it has to survive the projection or the node writes a contract
// without the stamp and the refusal-ends-the-run behaviour silently disappears.
test('an unattended run projection launches and keeps its stamp', async () => {
  const { builtinTerminalContract } = await import('@farmslot/agent-runtime');
  const { hostedTerminalPolicy } = await import('./hosted-task-init.js');
  const stamped = (uncommittedOutput: unknown) => {
    const valid = request();
    const terminalContract = { ...builtinTerminalContract('dev'), uncommittedOutput };
    return () =>
      parseHostedTaskInitRequest({ ...valid, task: { ...valid.task, terminalContract } });
  };
  assert.doesNotThrow(stamped(true));
  assert.throws(stamped('false'), /invalid or forbidden/, 'a stamp is a boolean');
  for (const flow of ['dev', 'fix-bug', 'review', 'ci-fix', 'pr-complete']) {
    const configured = builtinTerminalContract(flow);
    const task = {
      ...request().task,
      flow,
      terminalContract: { ...configured, unattendedCompletion: true, uncommittedOutput: true },
    };
    const projected = hostedTerminalPolicy(task, configured);
    assert.equal(projected.unattendedCompletion, true, `${flow}: the stamp must survive`);
    assert.equal(projected.uncommittedOutput, true, `${flow}: the stamp must survive`);
    assert.equal(projected.requireSignal, configured.requireSignal);
    assert.deepEqual(projected.commands, configured.commands);
  }
  // An attended run is unchanged: absent stays absent rather than becoming false.
  const configured = builtinTerminalContract('fix-bug');
  const attended = hostedTerminalPolicy(
    { ...request().task, flow: 'fix-bug', terminalContract: configured },
    configured,
  );
  assert.equal('unattendedCompletion' in attended, false);
  assert.equal('uncommittedOutput' in attended, false);
  // The field is still not a door into the node's gates: a weakened policy
  // alongside the stamp is refused exactly as before.
  assert.throws(
    () =>
      hostedTerminalPolicy(
        {
          ...request().task,
          flow: 'fix-bug',
          terminalContract: { ...configured, unattendedCompletion: true, requireSignal: false },
        },
        configured,
      ),
    /differs from the node configuration/,
  );
});

test('hosted PR completion preserves run acceptance projections without weakening policy', async () => {
  const { builtinTerminalContract } = await import('@farmslot/agent-runtime');
  const { hostedTerminalPolicy } = await import('./hosted-task-init.js');
  const configured = builtinTerminalContract('pr-complete');
  {
    const terminalContract = {
      ...configured,
      acceptanceContractVersion: 1 as const,
    };
    const task = { ...request().task, flow: 'pr-complete', terminalContract };
    const projected = hostedTerminalPolicy(
      parseHostedTaskInitRequest({ ...request(), task }).task,
      configured,
    );
    assert.equal(projected.acceptanceContractVersion, 1);
    assert.equal(projected.requireSignal, configured.requireSignal);
    assert.deepEqual(projected.commands, configured.commands);
    assert.throws(
      () =>
        hostedTerminalPolicy(
          { ...task, terminalContract: { ...terminalContract, requireSignal: false } },
          configured,
        ),
      /differs from the node configuration/,
    );
  }
  for (const invalid of [{ acceptanceContractVersion: 2 }]) {
    assert.throws(
      () =>
        parseHostedTaskInitRequest({
          ...request(),
          task: { ...request().task, terminalContract: { ...configured, ...invalid } },
        }),
      /invalid or forbidden/,
    );
  }
});

test('hosted task init freezes the pack required skill set or refuses a missing one', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-required-skills-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const projectJson = {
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
  };
  const task = { flow: 'dev', platform: 'ios', domain: 'perps' };
  assert.equal(hostedRequiredSkills({}, repo, task), undefined);
  assert.throws(
    () => hostedRequiredSkills(projectJson, repo, task),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { code?: string }).code === 'REQUIRED_SKILL_MISSING' &&
      /Required skill mms-mobile-testing \(rule mobile-testing\) is not installed: missing \.agents\/skills\/mms-mobile-testing\/SKILL\.md/.test(
        error.message,
      ),
  );
  fs.mkdirSync(path.join(repo, '.agents/skills/mms-mobile-testing'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents/skills/mms-mobile-testing/SKILL.md'), '# testing\n');
  const frozen = hostedRequiredSkills(projectJson, repo, task);
  assert.deepEqual(frozen?.rules, ['mobile-testing']);
  assert.deepEqual(frozen?.selection, { flow: 'dev', platform: 'ios', domain: 'perps' });
  assert.deepEqual(
    hostedRequiredSkills(projectJson, repo, { ...task, flow: 'ci-fix' })?.skills,
    [],
  );
});

test('only a scripted-runner request may ask for the scripted-command contract', () => {
  const scripted = { ...request(), runner: 'scripted', scriptedCommand: true as const };
  assert.deepEqual(parseHostedTaskInitRequest(scripted), scripted);
  for (const invalid of [
    { ...request(), scriptedCommand: true },
    { ...request(), runner: 'codex', scriptedCommand: true },
    { ...request(), runner: 'scripted', scriptedCommand: false },
  ])
    assert.throws(() => parseHostedTaskInitRequest(invalid), /invalid or forbidden/);
});

test('a worker task cannot claim the scripted-command contract to drop its gates', async () => {
  const { hostedTerminalPolicy } = await import('./hosted-task-init.js');
  const { resolveWorkerTerminalContract } = createRequire(import.meta.url)(
    '@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs',
  ) as {
    resolveWorkerTerminalContract: (
      config: unknown,
      flow: string,
      options: { scriptedCommand?: true },
    ) => import('@farmslot/protocol').WorkerTerminalContractDocument;
  };
  const gated = { acceptance: { require: true } };
  const worker = resolveWorkerTerminalContract(gated, 'dev', {});
  const scripted = resolveWorkerTerminalContract(gated, 'dev', { scriptedCommand: true });
  assert.throws(
    () => hostedTerminalPolicy({ ...request().task, terminalContract: scripted }, worker),
    /differs from the node configuration/,
  );
  const projected = hostedTerminalPolicy(
    { ...request().task, terminalContract: scripted },
    scripted,
  );
  assert.deepEqual(projected.scriptedCommand, {
    result: 'artifacts/scripted-command-result.json',
  });
  assert.equal(projected.acceptance, undefined);
});

test('hosted trial selects transported candidate bytes without changing the node catalog', (t) => {
  const { catalog } = qaCatalog(t, true);
  const markdown = '# B1\n\n- [ ] Trial candidate.\n';
  const selected = candidateExecutionTemplate({
    path: '/experiment/B1.core.md',
    relativePath: 'fix-bug/B1.core.md',
    markdown,
    flow: 'fix-bug',
  });
  const input = request();
  input.task.flow = 'fix-bug';
  input.task.artifactOnlyReplay = { base: 'a'.repeat(40) };
  input.template = {
    sourceId: selected.entry.sourceId,
    id: selected.entry.id,
    sha256: selected.entry.sha256,
    selectionReason: 'explicit',
    candidate: { relativePath: selected.entry.relativePath, markdown },
  };
  assert.deepEqual(parseHostedTaskInitRequest(input), input);
  const trial = selectHostedTaskTemplate(catalog, input);
  assert.deepEqual(trial.sources, []);
  assert.deepEqual(trial.selected.reference.platforms, ['core']);
  assert.throws(
    () =>
      selectHostedTaskTemplate({ ...catalog, slot: { ...catalog.slot, platform: 'ios' } }, input),
    /incompatible/,
  );
  assert.equal(trial.selected.reference.sha256, selected.reference.sha256);
  assert.equal(
    trial.selected.entry.path,
    path.join(input.task.taskDir, 'inputs/candidate-template.md'),
  );
  input.template.candidate = {
    relativePath: selected.entry.relativePath,
    markdown: markdown + 'Changed.',
  };
  assert.throws(() => selectHostedTaskTemplate(catalog, input), /identity differs/);
  const { request: control } = qaCatalog(t, true);
  assert.equal(
    selectHostedTaskTemplate(catalog, control).selected.entry.sourceId,
    'package:fixture-cook',
  );
});

/**
 * A static-binding pack, pool and checkout on this machine, so the real
 * `runHostedTaskInit` resolves the node's terminal policy from them.
 */
function hostedNode(
  t: TestContext,
  workerTerminal: Record<string, unknown> = { acceptance: { require: true } },
  requiredSkills?: Record<string, unknown>,
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-proof-node-')));
  const checkout = path.join(root, 'checkout');
  const pack = path.join(root, 'projects/fixture');
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(path.join(root, 'pool'));
  fs.mkdirSync(path.join(pack, 'templates/worker'), { recursive: true });
  fs.writeFileSync(
    path.join(pack, 'project.json'),
    JSON.stringify({
      name: 'fixture',
      task_dir: 'tasks',
      execution_templates: { sources: [] },
      worker_terminal: workerTerminal,
      ...(requiredSkills ? { required_skills: requiredSkills } : {}),
      qa: { profiles: [{ id: 'proof', title: 'Proof QA', template_id: 'qa/default' }] },
    }),
  );
  const sha256: Record<string, string> = {};
  for (const flow of ['qa', 'fix-bug', 'dev']) {
    const template = path.join(pack, `templates/worker/${flow}.md`);
    fs.writeFileSync(template, `# ${flow}\n\n- [ ] Observe\n`);
    sha256[flow] = createHash('sha256').update(fs.readFileSync(template)).digest('hex');
  }
  fs.writeFileSync(
    path.join(root, 'pool/local.json'),
    JSON.stringify({
      machine: 'local',
      host: 'localhost',
      project: 'fixture',
      platform: 'core',
      slots: [{ id: 'fixture-core-1', repo: checkout }],
    }),
  );
  const env = {
    FARMSLOT_ROOT: undefined,
    FARMSLOT_WORKSPACE: undefined,
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_POOL_DIR: path.join(root, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  let attempt = 0;
  return {
    /** Writes the transport file and runs the real node-side initializer. */
    init(
      flow: string,
      terminalContract: WorkerTerminalContractDocument,
      scripted = false,
      libraries?: string[],
      authored?: HostedTaskInitRequest['task']['authored'],
      runMode?: HostedTaskInitRequest['task']['runMode'],
    ) {
      attempt += 1;
      const taskDir = path.join(checkout, 'tasks', `${flow}-${attempt}`);
      fs.mkdirSync(taskDir, { recursive: true });
      const input: HostedTaskInitRequest = {
        version: 1,
        slotId: 'fixture-core-1',
        binding: 'static',
        ...(scripted ? { runner: 'scripted', scriptedCommand: true as const } : {}),
        ...(libraries ? { recipeLibraries: { names: libraries, path: '' } } : {}),
        task: {
          taskDir,
          flow,
          platform: 'core',
          task: { title: 'Proof trial', sourceKind: 'text' },
          handoff: { surface: 'farmslot', project: 'fixture', attemptId: `run-${attempt}` },
          terminalContract,
          ...(authored ? { authored } : {}),
          ...(runMode ? { runMode } : {}),
        },
        template: {
          sourceId: 'project:fixture',
          id: `${flow}/default`,
          sha256: sha256[flow]!,
          selectionReason: 'explicit',
        },
      };
      const wire = path.join(taskDir, `.task-init-${randomUUID()}.json`);
      fs.writeFileSync(wire, JSON.stringify(input));
      return { taskDir, result: runHostedTaskInit(wire) };
    },
  };
}

type NodeContractOptions = {
  mode?: string;
  proofMeasurement?: true;
  scriptedCommand?: true;
  noRecipes?: true;
  devInteractiveProfile?: string;
};

function nodeContract(
  flow: string,
  options: NodeContractOptions = {},
): WorkerTerminalContractDocument {
  const { resolveWorkerTerminalContract } = createRequire(import.meta.url)(
    '@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs',
  ) as {
    resolveWorkerTerminalContract: (
      config: unknown,
      flow: string,
      options: NodeContractOptions,
    ) => WorkerTerminalContractDocument;
  };
  return resolveWorkerTerminalContract({ acceptance: { require: true } }, flow, options);
}

// Live blocker on proof canaries 3265716d (core-12252-qa) and da0b9a8c
// (extension-48670-qa): the gateway resolves a blind proof trial's QA contract
// with `proofMeasurement`, the node resolved an ordinary QA contract, and every
// `taskProfile: "proof"` trial refused at internal.task-init.
// A development workspace refuses task pinning (TASK_INSTALL_UNSUPPORTED)
// only after the terminal policy gate, so reaching it proves the node accepted
// the policy. The immutable-distribution canary covers the written contract.
const policyAccepted = { code: 'TASK_INSTALL_UNSUPPORTED' };
const policyRefused = { code: 'TASK_INIT_POLICY_CHANGED' };

test('the node accepts a waived acceptance ledger only from a no-recipe trial', async (t) => {
  const node = hostedNode(t);
  const waived = nodeContract('qa', { noRecipes: true });
  assert.equal(waived.acceptance?.require, false);
  await assert.rejects(node.init('qa', waived, false, []).result, policyAccepted);
  await assert.rejects(node.init('qa', waived, false, ['core']).result, policyRefused);
  await assert.rejects(node.init('qa', waived).result, policyRefused);
  await assert.rejects(node.init('qa', nodeContract('qa'), false, ['core']).result, policyAccepted);
  // An authored contract skips the policy comparison, but not this rule.
  const authored: HostedTaskInitRequest['task']['authored'] = {
    taskMarkdown: '# Authored\n',
    checklistMarkdown: null,
    handoff: {
      schemaVersion: 1,
      attemptId: 'run-authored',
      surface: 'farmslot',
      project: 'fixture',
      domain: '',
      flow: 'qa',
      startedAt: '2026-12-27T00:00:00.000Z',
      task: { title: 'Authored', sourceKind: 'text' },
      taskDocument: 'TASK.md',
      report: 'artifacts/report.md',
      learnings: 'artifacts/learnings.md',
    },
  };
  const init = (contract: WorkerTerminalContractDocument) =>
    node.init('qa', contract, false, undefined, authored).result;
  await assert.rejects(init(waived), policyRefused);
  await assert.rejects(init(nodeContract('qa')), policyAccepted);
});

test('the node accepts a lead-settled contract only for interactive dev', async (t) => {
  const node = hostedNode(t);
  const options = { mode: 'interactive', devInteractiveProfile: 'lightweight' };
  const leadSettled = nodeContract('dev', options);
  assert.equal(leadSettled.leadSettles, true);
  await assert.rejects(
    node.init('dev', leadSettled, false, undefined, undefined, 'interactive').result,
    policyAccepted,
  );
  await assert.rejects(
    node.init('dev', leadSettled, false, undefined, undefined, 'autonomous').result,
    policyRefused,
  );
  await assert.rejects(node.init('dev', leadSettled).result, policyRefused);
});

test('a QA proof measurement passes the node policy and keeps its stamps', async (t) => {
  const node = hostedNode(t);
  const stamped = { ...nodeContract('qa', { proofMeasurement: true }), unattendedCompletion: true };
  await assert.rejects(node.init('qa', stamped).result, policyAccepted);
  const projected = hostedTerminalPolicy(
    { ...request().task, flow: 'qa', terminalContract: stamped },
    nodeContract('qa', { proofMeasurement: true }),
  );
  assert.equal(projected.proofMeasurement, true);
  assert.equal(projected.unattendedCompletion, true);
  assert.equal(projected.acceptance, undefined);
  assert.deepEqual(projected.commands.complete, { artifacts: [] });
  assert.deepEqual(projected.whenPresent, []);
});

test('a proof measurement cannot reach the node outside the QA worker contract', async (t) => {
  const node = hostedNode(t);
  const refused = policyRefused;
  const proof = nodeContract('qa', { proofMeasurement: true });
  // Ordinary QA still matches; the measurement is the only thing being forwarded.
  await assert.rejects(node.init('qa', nodeContract('qa')).result, policyAccepted);
  // A non-QA flow claiming the measurement drops its acceptance and complete gates.
  await assert.rejects(
    node.init('fix-bug', { ...nodeContract('fix-bug'), ...proof, flowType: 'fix-bug' }).result,
    refused,
  );
  // A scripted command run is never a proof measurement.
  await assert.rejects(
    node.init(
      'qa',
      { ...nodeContract('qa', { scriptedCommand: true }), proofMeasurement: true },
      true,
    ).result,
    refused,
  );
  // The measurement does not license any other divergence from the node policy.
  for (const tampered of [
    { ...proof, requireSignal: false },
    { ...proof, commands: { ...proof.commands, blocked: { artifacts: [], report: 'x' } } },
    { ...proof, commands: { ...proof.commands, complete: { artifacts: ['artifacts/x.json'] } } },
    { ...proof, acceptance: { require: false } },
  ])
    await assert.rejects(node.init('qa', tampered).result, refused);
});

// Live blocker on review trials f0b5b92d and fdf814da: the gateway swaps in the
// review outputs after it resolves the project's dev contract.
test('the node accepts the blind review contract only from a no-recipe dev trial', async (t) => {
  const node = hostedNode(t);
  const dev = nodeContract('dev', { noRecipes: true });
  const output = {
    report: EVAL_REVIEW_REPORT,
    artifacts: [EVAL_REVIEW_REPORT, EVAL_REVIEW_COMMENTS],
  };
  const weaker = { ...output, artifacts: [EVAL_REVIEW_REPORT] };
  const withCommands = (
    contract: WorkerTerminalContractDocument,
    commands: Partial<WorkerTerminalContractDocument['commands']>,
  ) => ({ ...contract, commands: { ...contract.commands, ...commands } });
  const review = withCommands(dev, { complete: output, 'no-change': output });
  await assert.rejects(node.init('dev', review, false, []).result, policyAccepted);
  await assert.rejects(node.init('dev', dev, false, []).result, policyAccepted);

  // With recipes the acceptance waiver is refused first, so also send an unwaived contract.
  const unwaived = withCommands(nodeContract('dev'), { complete: output, 'no-change': output });
  await assert.rejects(node.init('dev', review, false, ['core']).result, policyRefused);
  await assert.rejects(node.init('dev', unwaived, false, ['core']).result, policyRefused);
  await assert.rejects(node.init('dev', unwaived).result, policyRefused);
  await assert.rejects(node.init('dev', review, true, []).result, policyRefused);
  // Only the scripted check separates this contract from the accepted scripted policy.
  const scripted = withCommands(nodeContract('dev', { scriptedCommand: true }), {
    complete: output,
    'no-change': output,
  });
  await assert.rejects(node.init('dev', scripted, true, []).result, policyRefused);
  for (const commands of [
    { complete: weaker },
    { 'no-change': weaker },
    { 'no-change': dev.commands['no-change'] },
  ])
    await assert.rejects(
      node.init('dev', withCommands(review, commands), false, []).result,
      policyRefused,
    );
});

test('a project dev report named like the review report keeps its own policy', async (t) => {
  const complete = { report: EVAL_REVIEW_REPORT, artifacts: [EVAL_REVIEW_REPORT] };
  const node = hostedNode(t, { acceptance: { require: true }, flows: { dev: { complete } } });
  const dev = nodeContract('dev', { noRecipes: true });
  const own = { ...dev, commands: { ...dev.commands, complete } };
  await assert.rejects(node.init('dev', own, false, []).result, policyAccepted);
});

// Live on trial aa2241f7: a blind review read the pack's review skill beside its own checklist.
test('a blind review trial reads no required skill of the pack, a normal dev run does', async (t) => {
  const node = hostedNode(t, undefined, {
    root: '.agents/skills',
    rules: [{ id: 'review', when: {}, skills: [{ name: 'pack-review', files: ['SKILL.md'] }] }],
  });
  const dev = nodeContract('dev', { noRecipes: true });
  const output = {
    report: EVAL_REVIEW_REPORT,
    artifacts: [EVAL_REVIEW_REPORT, EVAL_REVIEW_COMMENTS],
  };
  const review = { ...dev, commands: { ...dev.commands, complete: output, 'no-change': output } };
  // The skill is not installed, so freezing it refuses the task before tooling is pinned.
  const freezes = { code: 'REQUIRED_SKILL_MISSING' };
  await assert.rejects(node.init('dev', nodeContract('dev')).result, freezes);
  await assert.rejects(node.init('dev', dev, false, []).result, freezes);
  await assert.rejects(node.init('dev', review, false, []).result, policyAccepted);
});
