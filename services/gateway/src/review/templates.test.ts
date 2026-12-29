import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import { BLIND_EVAL_NO_COMMIT_RULE } from '@farmslot/agent-runtime';
import { type EvalRunDisplay, isRecord, type RequestFrame } from '@farmslot/protocol';
import { invalidateProjectVarsCache } from '@farmslot/slot-config';

import { withSlotCommandExecutor } from '../core/exec-scope.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';
import { farmslotRoot } from '../fleet/state.js';
import { publicationReviewLaunchRejectionFromError } from '../run-engine/review-launch-gate.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';
import { createRun, deleteRun, updateRun } from '../runs/store.js';

import { expandReviewFixTemplate, expandReviewTemplate } from './templates.js';

test('configured review depth selects canonical bytes and records provenance without a runtime-to-static fallback', async (t) => {
  const project = `.canonical-review-${process.pid}`;
  const root = path.join(farmslotRoot(), 'projects', project);
  await mkdir(path.join(root, 'shared/review'), { recursive: true });
  const contents = Object.fromEntries(
    ['static-code', 'full-live'].map((depth) => [
      depth,
      `---\nplatforms: [cli]\nlabels: [review-depth:${depth}]\n---\n\n# ${depth}\n\n- [ ] Follow the shared ${depth} review.\n\nChecklist={{REVIEW_CHECKLIST}} signal={{REVIEW_SIGNAL}} feedback={{TASK_DIR}}/{{REVIEW_FEEDBACK}}\n`,
    ]),
  );
  for (const [depth, content] of Object.entries(contents))
    await writeFile(path.join(root, 'shared/review', `${depth}.md`), content);
  const config = {
    name: project,
    execution_templates: {
      sources: [{ id: 'workspace:canonical', kind: 'workspace', root: { projectPath: 'shared' } }],
    },
    review: {
      execution_templates: {
        'static-code': 'review/static-code',
        'full-live': 'review/full-live',
      },
    },
  };
  const save = async () => {
    await writeFile(path.join(root, 'project.json'), JSON.stringify(config));
    invalidateProjectVarsCache(project);
  };
  await save();
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project,
    ticketOrPr: 'TEST-REVIEW-TEMPLATE',
  });
  const taskRoot = path.join(root, 'task');
  await mkdir(taskRoot);
  await writeFile(path.join(taskRoot, 'TASK.md'), '# Fixture task\n');
  updateRun(run.id, { taskFile: path.join(taskRoot, 'TASK.md') });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(root, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
  });
  const vars = {
    slotId: 'fixture',
    projectName: project,
    host: 'localhost',
    machine: 'fixture',
    remoteRepo: '/tmp/fixture',
    platform: 'cli',
    session: 'fixture',
    resourceVars: {},
  } as never;
  for (const depth of ['static-code', 'full-live'] as const) {
    const lane = {
      checklist: 'REVIEW.rev-test.md',
      signal: 'REVIEW.rev-test-SIGNAL.json',
      feedback: 'artifacts/review-feedback.rev-test.md',
    };
    const rendered = await expandReviewTemplate(vars, 'temp/tasks/review', run.id, depth, lane);
    assert.match(
      rendered,
      /Checklist=REVIEW.rev-test.md signal=REVIEW.rev-test-SIGNAL.json feedback=temp\/tasks\/review\/artifacts\/review-feedback.rev-test.md/,
    );
    assert.doesNotMatch(rendered, /\{\{[^}]+\}\}/);
    assert(rendered.includes(createHash('sha256').update(contents[depth]).digest('hex')));
    assert(rendered.includes('workspace:canonical'));
    assert(rendered.includes('REVIEW.rev-test-SIGNAL.json'));
    const bindings = JSON.parse(rendered.split('```json\n')[1].split('\n```')[0]);
    const saved = JSON.parse(
      await readFile(path.join(taskRoot, bindings.retainedProvenanceArtifact), 'utf8'),
    );
    assert.deepEqual(saved.executionTemplate, bindings.executionTemplate);
    assert.equal(
      await expandReviewTemplate(vars, 'temp/tasks/review', run.id, depth, lane),
      rendered,
    );
  }
  config.review.execution_templates['full-live'] = 'review/static-code';
  await save();
  await assert.rejects(
    expandReviewTemplate(vars, 'temp/tasks/review', run.id, 'full-live'),
    /must declare review-depth:full-live/,
  );
});

test('a farm review template can use {{DEFAULT_BRANCH}}', async (t) => {
  // The va-mmcx-terminal-farm review template diffs against the default branch.
  const project = `.default-branch-review-${process.pid}`;
  const root = path.join(farmslotRoot(), 'projects', project);
  await mkdir(path.join(root, 'templates/worker'), { recursive: true });
  await writeFile(
    path.join(root, 'templates/worker/review.md'),
    '# Review\n\n- [ ] git diff origin/{{DEFAULT_BRANCH}}...HEAD in {{REPO}}\n',
  );
  const save = async (config: Record<string, unknown>) => {
    await writeFile(path.join(root, 'project.json'), JSON.stringify({ name: project, ...config }));
    invalidateProjectVarsCache(project);
  };
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project,
    ticketOrPr: 'TEST-BRANCH',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(root, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
  });
  const vars = {
    slotId: 'fixture',
    projectName: project,
    host: 'localhost',
    machine: 'fixture',
    remoteRepo: '/tmp/fixture',
    platform: 'cli',
    session: 'fixture',
    resourceVars: {},
  } as never;
  await save({ default_branch: 'develop' });
  assert.match(
    await expandReviewTemplate(vars, 'temp/tasks/review', run.id, 'static-code'),
    /git diff origin\/develop\.\.\.HEAD in \/tmp\/fixture/,
  );
  await save({});
  assert.match(
    await expandReviewTemplate(vars, 'temp/tasks/review', run.id, 'static-code'),
    /git diff origin\/main\.\.\.HEAD/,
  );
});

test('a project without a review template refuses the review launch instead of failing a review', async (t) => {
  // F250: audiolab-farm had no templates/worker/review.md; the request became a failed review.
  const project = `.missing-review-template-${process.pid}`;
  const root = path.join(farmslotRoot(), 'projects', project);
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'project.json'), JSON.stringify({ name: project }));
  invalidateProjectVarsCache(project);
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project,
    ticketOrPr: 'TEST-NO-TEMPLATE',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(root, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
  });
  const vars = makeVars({ projectName: project });
  const refusal = await expandReviewTemplate(vars, 'temp/tasks/review', run.id, 'static-code').then(
    () => assert.fail('a missing template must refuse the launch'),
    (error: unknown) => error,
  );
  assert.match(String(refusal), /Review template not found for project/);
  const rejection = publicationReviewLaunchRejectionFromError(refusal);
  assert.equal(rejection?.code, 'PUBLICATION_REVIEW_LAUNCH_REJECTED');
  assert.equal(
    rejection?.userAction,
    `Add templates/worker/review.md to project ${project}, then request the review again.`,
  );
});

test('expandReviewTemplate resolves farmslot_dir placeholders', async (t) => {
  const project = `.review-farm-root-${process.pid}`;
  const root = path.join(farmslotRoot(), 'projects', project);
  await mkdir(path.join(root, 'templates/worker'), { recursive: true });
  await writeFile(path.join(root, 'project.json'), JSON.stringify({ name: project }));
  await writeFile(
    path.join(root, 'templates/worker/review.md'),
    'Inspect {{farmslot_dir}}/recorded-evidence.json and {{FARMSLOT_DIR}}/recorded-evidence.json.',
  );
  invalidateProjectVarsCache(project);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
  });
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project,
    ticketOrPr: 'TEST-FARMSLOT-DIR',
    runner: 'claude',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });

  const rendered = await expandReviewTemplate(
    {
      slotId: 'slot-1',
      projectName: project,
      host: 'localhost',
      machine: 'test-machine',
      remoteRepo: '/tmp/farmslot',
      platform: 'ios',
      session: 'slot-1',
      resourceVars: { port: '8061', cdpPort: '9222' },
    } as never,
    'temp/tasks/test/review',
    run.id,
    'full-live',
  );

  assert.equal(rendered.includes('{{farmslot_dir}}'), false);
  assert.equal(rendered.includes('{{FARMSLOT_DIR}}'), false);
  assert.match(
    rendered,
    new RegExp(`${farmslotRoot().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/recorded-evidence\\.json`),
  );

  const remoteRoot = '/relocated-node/development';
  const ws = {
    readyState: WebSocket.OPEN,
    send(raw: string) {
      const request = JSON.parse(String(raw));
      const rootQuery = request.params.argv?.join(' ') === 'node -p process.cwd()';
      if (rootQuery) assert.equal(request.params.cwd, undefined);
      handleNodeResponse(request.id, true, {
        exitCode: rootQuery ? 0 : 1,
        stdout: rootQuery ? remoteRoot : '',
        stderr: '',
      });
    },
  } as WebSocket;
  registerNode('remote-node', 1, ws);
  t.after(() => unregisterByWs(ws));
  const remoteRendered = await expandReviewTemplate(
    {
      slotId: 'slot-remote',
      projectName: project,
      host: 'remote-node.local',
      machine: 'remote-node',
      remoteRepo: '/tmp/farmslot',
      platform: 'ios',
      session: 'slot-remote',
      resourceVars: { port: '8061', cdpPort: '9222' },
    } as never,
    'temp/tasks/test/review',
    run.id,
    'full-live',
  );

  assert.match(remoteRendered, /\/relocated-node\/development\/recorded-evidence\.json/);
});

test('review-fix templates resolve nested helpers in the active node and preserve authored issues', async (t) => {
  const project = `.review-fix-node-root-${process.pid}`;
  const root = path.join(farmslotRoot(), 'projects', project);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
  });
  await mkdir(path.join(root, 'templates/worker'), { recursive: true });
  await writeFile(
    path.join(root, 'project.json'),
    JSON.stringify({
      name: project,
      vars: { harness_cmd: 'node "{{farmslot_dir}}/setup/resolve-harness.mjs" "{{FARMSLOT_DIR}}"' },
    }),
  );
  await writeFile(
    path.join(root, 'templates/worker/review-fix.md'),
    '{{HARNESS_CMD}}\n{{FARMSLOT_DIR}}\n{{ISSUES}}\n{{REVIEW_FEEDBACK_FILES}}',
  );
  invalidateProjectVarsCache(project);
  const nodeRoot = '/fixture/review-node-dev';
  const machine = 'review-fix-node-root';
  const requests: RequestFrame[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(raw: string, _options: unknown, callback?: () => void) {
      const request: RequestFrame = JSON.parse(raw);
      requests.push(request);
      callback?.();
      handleNodeResponse(
        request.id,
        true,
        { exitCode: 0, stdout: nodeRoot + '\n', stderr: '' },
        undefined,
        undefined,
        ws,
      );
    },
  }) as WebSocket;
  registerNode(machine, 1, ws);
  t.after(() => unregisterByWs(ws));
  const vars = makeVars({
    machine,
    host: 'remote.invalid',
    projectName: project,
    remoteRepo: '/product',
  });
  const run = makeRun({ project, slotId: vars.slotId });
  const description = 'Keep the documented {{farmslot_dir}} token literal.';
  const rendered = await expandReviewFixTemplate(vars, 'tasks/fix', run, [
    { file: 'module.ts', line: 7, description },
  ]);
  assert.ok(
    rendered.includes(`node "${nodeRoot}/setup/resolve-harness.mjs" "${nodeRoot}"\n${nodeRoot}\n`),
  );
  assert.ok(rendered.includes(description));
  assert.equal(requests.length, 1);
  const params = requests[0]?.params;
  assert.ok(isRecord(params));
  assert.deepEqual(params.argv, ['node', '-p', 'process.cwd()']);
  assert.equal(params.cwd, undefined);
});

const OPERATOR_DISPLAY: EvalRunDisplay = {
  caseId: 'OPERATOR-ONLY-case',
  caseLabel: 'OPERATOR-ONLY/repo#1',
  sourceKind: 'merged-pr',
  sourceTitle: 'OPERATOR-ONLY title',
  sourceUrl: 'https://example.invalid/OPERATOR-ONLY',
  jiraKey: 'OPERATOR-ONLY',
  trialLabel: 'OPERATOR-ONLY label',
  armLibraries: [],
  blind: true,
  taskSummary: 'OPERATOR-ONLY task',
};

test('a blind trial fix brief carries the isolation rules and no reference path', async (t) => {
  const project = `.review-fix-blind-${process.pid}`;
  const root = path.join(farmslotRoot(), 'projects', project);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    invalidateProjectVarsCache(project);
  });
  await mkdir(path.join(root, 'templates/worker'), { recursive: true });
  await writeFile(
    path.join(root, 'project.json'),
    JSON.stringify({
      name: project,
      reference_repos: { mobile: { local_name: 'fixture-reference-ref' } },
      vars: { compare_command: 'diff {{mobile_repo}}/src src' },
    }),
  );
  await writeFile(
    path.join(root, 'templates/worker/review-fix.md'),
    '{{compare_command}}\n{{MOBILE_REPO}}\n{{ISSUES}}\n{{REVIEW_FEEDBACK_FILES}}\n- [ ] 7. Commit locally\n  `git add <files>`, `git commit -m "fix: address findings"`. Do not push.\n',
  );
  invalidateProjectVarsCache(project);
  const vars = makeVars({ projectName: project, remoteRepo: '/nonexistent/repo' });
  const run = makeRun({ project, slotId: vars.slotId });
  const issues = [{ file: 'module.ts', line: 7, description: 'Wrong value' }];
  const plain = await expandReviewFixTemplate(vars, 'tasks/fix', run, issues);
  assert.match(plain, /fixture-reference-ref/);
  assert.doesNotMatch(plain, /Blind eval isolation/);
  run.engineState = {
    evalExperiment: {
      experimentId: 'e',
      experimentKey: 'k',
      candidateStrategyFingerprint: 'f',
      experimentManifestPath: '/gateway/experiment.json',
      trialId: 't',
      packagePath: '/gateway/package.json',
      display: OPERATOR_DISPLAY,
      blind: {
        version: 1,
        executionPolicy: 'normal-slot',
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: [],
        referencePatchId: 'reference',
        forbiddenInputs: [],
      },
    },
  };
  const blind = await expandReviewFixTemplate(vars, 'tasks/fix', run, issues);
  assert.doesNotMatch(blind, /fixture-reference-ref/);
  assert.doesNotMatch(blind, /OPERATOR-ONLY/);
  assert.match(blind, /^diff \/src src$/mu);
  assert.match(blind, /## Blind eval isolation/);
  assert.match(plain, /7\. Commit locally\n.*git commit -m/);
  assert.match(blind, /7\. Leave the change uncommitted\n/);
  assert.doesNotMatch(blind, /git commit|commit locally/i);
  assert.equal(blind.split(BLIND_EVAL_NO_COMMIT_RULE).length, 2, 'one no-commit rule');
  // Its judge's findings are quoted in that brief, so the judge gets no reference path either.
  await writeFile(
    path.join(root, 'templates/worker/review.md'),
    'JUDGE: {{compare_command}} [{{MOBILE_REPO}}]\n',
  );
  const judged = createRun({ flowType: 'dev', project, ticketOrPr: 'JUDGE-REF' });
  t.after(async () => {
    updateRun(judged.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(judged.id);
  });
  for (const opted of [false, true]) {
    const evalExperiment = {
      ...run.engineState.evalExperiment!,
      ...(opted ? { reviewMaxRetries: 1 as const } : {}),
    };
    updateRun(judged.id, { engineState: { evalExperiment } });
    const judge = await expandReviewTemplate(vars, 'tasks/review', judged.id, 'static-code');
    assert.equal(judge.includes('fixture-reference-ref'), !opted);
    assert.doesNotMatch(judge, /OPERATOR-ONLY/);
    if (opted) assert.match(judge, /^JUDGE: diff \/src src \[\]$/mu);
  }
  // The judge's scope lists uncommitted and new files: the trial has no commit to compare.
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', repo, ...args], { encoding: 'utf8' });
  await mkdir(repo);
  git('init', '-q');
  await writeFile(path.join(repo, 'edited.ts'), 'export const value = 0;\n');
  git('add', '.');
  git('-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'test: base');
  const evalExperiment = structuredClone(run.engineState.evalExperiment!);
  evalExperiment.blind!.baseSha = git('rev-parse', 'HEAD').trim();
  updateRun(judged.id, { engineState: { evalExperiment } });
  await writeFile(path.join(repo, 'edited.ts'), 'export const value = 1;\n');
  await writeFile(path.join(repo, 'added.ts'), 'export const added = 1;\n');
  const scoped = await withSlotCommandExecutor(
    async (_vars, command) => {
      const result = spawnSync('bash', ['-c', command], { cwd: repo, encoding: 'utf8' });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
    },
    () => expandReviewTemplate({ ...vars, remoteRepo: repo }, 'tasks/x', judged.id, 'static-code'),
  );
  assert.match(scoped, /edited\.ts/);
  assert.doesNotMatch(scoped, /OPERATOR-ONLY/);
  assert.match(scoped, /added\.ts/);
});
