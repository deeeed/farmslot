// Opt-in recovery proof. Owns its gateway, home and task; never starts a reviewer or model.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { RunGetResult, RunReplayStepResult, RunResumeResult } from '@farmslot/protocol';

import { createNativeProofFixture } from '../runtime/native-proof-fixture.live-support.js';

const source = fileURLToPath(new URL('../../../../', import.meta.url));
const exec = promisify(execFile);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

test(
  'stopped review recovers corrected findings through monitor replay without a new reviewer',
  { timeout: 120_000 },
  async (t) => {
    const output = process.env.FARMSLOT_REVIEW_RECOVERY_PROOF_OUT;
    assert(output, 'Set FARMSLOT_REVIEW_RECOVERY_PROOF_OUT');
    await mkdir(output, { recursive: true });
    const root = await mkdtemp(path.join(os.tmpdir(), 'review-recovery-rpc-'));
    let fixtureOwnsRoot = false;
    t.after(() => (fixtureOwnsRoot ? undefined : rm(root, { recursive: true, force: true })));
    Object.assign(process.env, {
      NODE_TEST_CONTEXT: '1',
      FARMSLOT_ROOT: root,
      FARMSLOT_HOME: path.join(root, 'home'),
      FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
      FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
      FARMSLOT_POOL_DIR: path.join(root, 'pool'),
      FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
      FARMSLOT_DISABLE_ORCHESTRATION: '1',
      TMUX_TMPDIR: path.join(root, 'tmux'),
    });
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    for (const name of [
      'scripts',
      'packages',
      'services',
      'node_modules',
      'schemas',
      'package.json',
      'CLAUDE.md',
    ])
      await symlink(path.join(source, name), path.join(root, name));
    for (const name of ['home', 'pool', 'tmux', 'projects/fixture/templates/worker', 'source'])
      await mkdir(path.join(root, name), { recursive: true });
    await writeFile(
      path.join(root, 'status.json'),
      JSON.stringify({ updated_at: new Date().toISOString(), slots: [] }),
    );
    await writeFile(
      path.join(root, 'pool/local.json'),
      JSON.stringify({
        machine: 'local',
        host: 'localhost',
        ssh_user: os.userInfo().username,
        project: 'fixture',
        platform: 'cli',
        slots: [],
        review_workspaces: { max_concurrent: 2 },
      }),
    );
    await writeFile(
      path.join(root, 'projects/fixture/project.json'),
      JSON.stringify({
        name: 'fixture',
        execution_templates: {},
        static_review: { template_id: 'review-pr/default', instruction_files: [] },
        hooks: {},
      }),
    );
    await writeFile(
      path.join(root, 'projects/fixture/templates/worker/review-pr.md'),
      '# Review\n\n- [ ] Read exact diff.\n- [ ] Write artifacts.\n',
    );
    // No PTY attaches. Inventory reads use an unused, fixture-owned TMUX_TMPDIR.
    const noPty = () => {
      throw new Error('No PTY operation in review recovery proof');
    };
    mock.module('../runtime/pty-stream.js', {
      namedExports: {
        onPtyExit: () => () => {},
        ptyExitHandlerCountForTests: () => 0,
        subscribePty: noPty,
        unsubscribePty: noPty,
        unsubscribeAllPty: noPty,
        writePty: noPty,
        writeLinkedPty: async () => false,
        resizePty: noPty,
        redrawPty: noPty,
        hasPty: () => false,
        getLinkedPtyTarget: () => undefined,
        reinitTmuxSession: noPty,
      },
    });
    const fixture = await createNativeProofFixture(t, root);
    fixtureOwnsRoot = true;
    const store = await import('../runs/store.js');
    const { initServerGlobals, resetServerGlobalsForTests } = await import('../server.js');
    initServerGlobals();
    // This proof drives only its fixture-owned run; explicit replay must drive the engine.
    delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    t.after(resetServerGlobalsForTests);
    const connection = await fixture.client.connect();
    t.after(() => connection.close());
    const call = <T>(method: string, params: unknown) => connection.call<T>(method, params);
    const project = await (await import('../core/config.js')).loadProjectVars('fixture');
    const selection = await (
      await import('../tasks/execution-template-catalog.js')
    ).resolveConfiguredExecutionTemplate(project, {
      flow: 'review-pr',
      platform: 'web',
      runMode: 'autonomous',
    });
    const subject = {
      repository: 'example/fixture',
      repositoryUrl: 'https://github.com/example/fixture.git',
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      branch: 'fixture',
      title: 'Fixture',
      body: '',
      capturedAt: new Date().toISOString(),
    };
    const run = store.createRun(
      {
        project: 'fixture',
        flowType: 'review-pr',
        mode: 'autonomous',
        ticketOrPr: 'example/fixture#1',
        runner: 'codex',
        model: 'gpt-6.1-sol',
        transport: 'tmux',
        reviewWorkspaceTarget: { machine: 'local' },
      },
      { nativeOwnerPrincipalId: fixture.person.id },
    );
    store.updateRun(run.id, {
      executionTemplate: selection.reference,
      reviewAutoFinish: true,
      reviewWorkspaceSubject: subject,
      reviewWorkspace: {
        workspaceId: 'fixture-workspace',
        machine: 'local',
        executionNodeId: 'local',
        checkoutPath: path.join(root, 'source'),
        taskPath: path.join(root, 'task'),
        artifactPath: path.join(root, 'task/artifacts'),
      },
    });
    const taskApi = await import('./task.js');
    const materialized = await taskApi.materializeReviewWorkspaceTask(run.id, subject);
    const task = path.join(root, 'task');
    const started = new Date().toISOString();
    const mark = (...args: string[]) =>
      exec(path.join(task, 'mark'), args, {
        cwd: task,
        env: { ...process.env, FARMSLOT_MARK_CMD: '' },
      });
    await mark('start');
    const signal = JSON.parse(await readFile(path.join(task, 'SIGNAL.json'), 'utf8'));
    store.updateRun(run.id, {
      status: 'paused',
      taskFile: materialized.taskFile,
      steps: [
        { name: 'find-slot', status: 'done' },
        { name: 'write-task', status: 'done' },
        { name: 'prepare', status: 'done' },
        { name: 'dispatch', status: 'done' },
        { name: 'monitor', status: 'running', startedAt: started },
        { name: 'human-gate', status: 'pending' },
        { name: 'complete', status: 'pending' },
      ],
      agentContexts: [
        {
          id: 'review',
          role: 'review',
          label: 'Absent reviewer fixture',
          slotId: null,
          runId: run.id,
          status: 'waiting',
          runner: 'codex',
          model: 'gpt-6.1-sol',
          target: { session: 'review-fixture-workspace', target: 'review-fixture-workspace' },
          promptDeliveryStartedAt: started,
          attemptStartedAt: started,
          signalAttemptId: signal.attemptId,
        },
      ],
    });
    await call<RunResumeResult>('run.resume', { runId: run.id });
    let observed = (await call<RunGetResult>('run.get', { runId: run.id })).run;
    const deadline = Date.now() + 10000;
    while (
      !['failed', 'reconciling'].includes(observed.status) ||
      (observed.status === 'failed' && !observed.reviewWorkspace?.executionStoppedAt)
    ) {
      assert(Date.now() < deadline, 'Stopped reviewer did not settle');
      await new Promise((resolve) => setTimeout(resolve, 20));
      observed = (await call<RunGetResult>('run.get', { runId: run.id })).run;
    }
    await writeFile(
      path.join(output, 'stopped.json'),
      JSON.stringify(
        { id: run.id, status: observed.status, error: observed.error, steps: observed.steps },
        null,
        2,
      ),
    );
    assert.equal(observed.status, 'failed', 'A known stopped reviewer must not remain reconciling');
    assert.equal(observed.steps.find((step) => step.name === 'monitor')?.status, 'failed');
    const generation = observed.engineState?.generation;
    await call('run.replayStep', { runId: run.id, stepName: 'monitor' });
    const invalidDeadline = Date.now() + 10000;
    while (true) {
      observed = (await call<RunGetResult>('run.get', { runId: run.id })).run;
      if (observed.status === 'reconciling') break;
      assert(
        Date.now() < invalidDeadline,
        'Invalid saved output did not settle: ' + observed.status,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(observed.status, 'reconciling');
    assert.match(observed.error ?? '', /No complete saved review is available/);
    assert.equal(observed.reviewResult, undefined);
    assert.equal(observed.reviewWorkspace?.workspaceId, 'fixture-workspace');
    const report = `VERDICT: REQUEST_CHANGES\nCOMMIT: ${subject.headSha}\nRetained finding.\n`;
    await writeFile(path.join(task, 'artifacts/review.md'), report);
    await writeFile(
      path.join(task, 'artifacts/review-result.json'),
      JSON.stringify({
        schemaVersion: 1,
        verdict: 'issues',
        recommendation: 'REQUEST_CHANGES',
        issues: [
          {
            file: 'PR description',
            severity: 'major',
            description: 'Retained issue must survive recovery.',
          },
        ],
        runId: run.id,
        workspaceId: 'fixture-workspace',
        headSha: subject.headSha,
        baseSha: subject.baseSha,
        attemptId: signal.attemptId,
        reportSha256: digest(report),
      }),
    );
    await writeFile(path.join(task, 'artifacts/line-comments.json'), '{"comments":[]}');
    await writeFile(path.join(task, 'artifacts/learnings.md'), '- Fixture only.\n');
    await mark('1');
    await mark('complete', '--mark-last');
    const replay = await call<RunReplayStepResult>('run.replayStep', {
      runId: run.id,
      stepName: 'monitor',
    });
    assert((replay.run.engineState?.generation ?? 0) > (generation ?? 0));
    const completedDeadline = Date.now() + 10000;
    while (true) {
      observed = (await call<RunGetResult>('run.get', { runId: run.id })).run;
      if (observed.status === 'done') break;
      assert(
        Date.now() < completedDeadline,
        'Repaired review did not complete: ' + observed.status,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(observed.reviewResult?.recommendation, 'REQUEST_CHANGES');
    assert(observed.reviewResult?.reviewMd.includes('Retained issue must survive recovery.'));
    assert.equal(observed.reviewWorkspace?.workspaceId, 'fixture-workspace');
    await writeFile(
      path.join(output, 'result.json'),
      JSON.stringify(
        {
          pass: true,
          runId: run.id,
          stoppedStatus: observed.status,
          invalidReplayRetained: true,
          correctedReviewDone: true,
          findingsRetained: true,
          validSavedReplayAdmitted: true,
          inferenceCalls: 0,
          publicationActions: 0,
        },
        null,
        2,
      ),
    );
    await store.persistRunNow(store.getRun(run.id)!, 'proof run writes settled');
  },
);
