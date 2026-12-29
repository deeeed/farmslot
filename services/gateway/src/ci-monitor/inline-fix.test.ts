// @farmslot:serial — creates and removes real template dirs under the shared repo `projects/`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import { buildBranchUpdateInstructions } from '@farmslot/agent-runtime';
import {
  isRecord,
  type RequestFrame,
  type Run,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import { farmslotRoot, type ProjectVars } from '../core/config.js';
import { farmPathsForSlot } from '../fleet/farm-paths.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { runnerPromptDigest } from '../runners/observability-prompt-digest.js';
import type {
  ObservabilityReading,
  RunnerSessionDeliveryState,
} from '../runners/observability-types.js';
import { nodeSupportSelectionCommand } from '../runners/runner-observability.js';
import { makeVars } from '../runners/test-fixtures.js';
import { renderRoleTemplate } from '../tasks/agent-runtime-script.js';
import { resolveWorkerTerminalContract } from '../tasks/worker-terminal-contract.js';

import {
  advanceInlineFixProgress,
  ciFixAttemptPrompt,
  ciFixHasUnconfirmedPromptSend,
  ciFixPromptForRecovery,
  inlineFixRunnerStillBusy,
  recoveredCiFixHasDeliveryProof,
  resolveCiFixReplacementOwner,
  resolveCiFixRetainedSession,
  resolveCiFixTemplatePath,
  resolveRecoverableCiFixContext,
  sendCiFixNudge,
} from './inline-fix.js';

test('CI follow-up commands use the connected node root through nested pack variables', async (t) => {
  const machine = 'ci-helper-root-fixture';
  const nodeRoot = '/fixture/active-node-dev';
  const requests: RequestFrame[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(raw: string, _options: unknown, callback?: () => void) {
      const frame: RequestFrame = JSON.parse(raw);
      requests.push(frame);
      callback?.();
      handleNodeResponse(
        frame.id,
        true,
        { exitCode: 0, stdout: nodeRoot + '\n', stderr: '' },
        undefined,
        undefined,
        socket,
      );
    },
  }) as WebSocket;
  registerNode(machine, 1, socket);
  t.after(() => unregisterByWs(socket));
  const vars = makeVars({ machine, host: 'remote.invalid', remoteRepo: '/product' });
  const projectVars: ProjectVars = {
    projectName: 'fixture',
    projectConfig: '/fixture/project.json',
    projectFixturesDir: '/fixture/fixtures',
    projectTemplatesDir: '/fixture/templates',
    projectJson: {
      vars: { harness_cmd: 'node "{{farmslot_dir}}/setup/resolve-harness.mjs" "{{FARMSLOT_DIR}}"' },
    },
    runtimeDir: '.agent',
    artifactDir: 'artifacts',
  };
  const comment = 'The upstream comment quotes {{farmslot_dir}} literally.';
  const rendered = await renderRoleTemplate(
    '{{HARNESS_CMD}}\n{{FARMSLOT_DIR}}\n{{farmslot_dir}}\n{{CI_ISSUES}}',
    vars,
    projectVars,
    { CI_ISSUES: comment },
    'CI-fix template',
  );
  assert.equal(
    rendered,
    `node "${nodeRoot}/setup/resolve-harness.mjs" "${nodeRoot}"\n${nodeRoot}\n${nodeRoot}\n${comment}`,
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, 'exec');
  const params = requests[0]?.params;
  assert.ok(isRecord(params));
  assert.deepEqual(params.argv, ['node', '-p', 'process.cwd()']);
  assert.equal(params.cwd, undefined);
});

test('CI-fix NODE_SUPPORT_DIR reads the remote slot selection without reselecting it', async (t) => {
  const machine = 'ci-support-selection-fixture';
  const nodeRoot = '/fixture/active-node';
  const selected = '/fixture/active-node/support/selected-hash';
  const requests: RequestFrame[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(raw: string, _options: unknown, callback?: () => void) {
      const frame: RequestFrame = JSON.parse(raw);
      requests.push(frame);
      callback?.();
      const params = isRecord(frame.params) ? frame.params : {};
      const stdout = Array.isArray(params.argv) ? nodeRoot : selected;
      handleNodeResponse(
        frame.id,
        true,
        { exitCode: 0, stdout: `${stdout}\n`, stderr: '' },
        undefined,
        undefined,
        socket,
      );
    },
  }) as WebSocket;
  registerNode(machine, 1, socket);
  t.after(() => unregisterByWs(socket));
  const vars = makeVars({ machine, host: 'remote.invalid', remoteRepo: '/product' });
  const projectVars: ProjectVars = {
    projectName: 'fixture',
    projectConfig: '/fixture/project.json',
    projectFixturesDir: '/fixture/fixtures',
    projectTemplatesDir: '/fixture/templates',
    projectJson: { vars: { sandbox_cmd: '{{NODE_SUPPORT_DIR}}/setup/sandbox-dev.sh' } },
    runtimeDir: '.agent',
    artifactDir: 'artifacts',
  };
  const rendered = await renderRoleTemplate(
    '{{NODE_SUPPORT_DIR}}\n{{SANDBOX_CMD}}',
    vars,
    projectVars,
    {},
    'CI-fix template',
  );
  assert.equal(rendered, `${selected}\n${selected}/setup/sandbox-dev.sh`);
  // One installation lookup and one selection read: no publish, activation or prune.
  assert.equal(requests.length, 2);
  const read = requests[1]?.params;
  assert.ok(isRecord(read));
  assert.equal(
    read.cmd,
    nodeSupportSelectionCommand('/product', '.agent', farmPathsForSlot(vars).code.support),
  );
});

test('unconfirmed CI fix send blocks automatic resends', () => {
  assert.equal(ciFixHasUnconfirmedPromptSend(false, true), true);
  assert.equal(ciFixHasUnconfirmedPromptSend(false, false), false);
  assert.equal(ciFixHasUnconfirmedPromptSend(true, true), false);
});

test('CI fix prompt identifies one attempt while preserving its recovery digest', () => {
  const prompt = `Read tasks/run-1/CI-FIX.md ${'x'.repeat(200)}\nAfter reading, mark the step.`;
  const first = ciFixAttemptPrompt(prompt, 'run-1', 1, 'abc1234');
  assert.equal(first.includes('\n'), false);
  assert.match(first, /After reading, mark the step\./);
  assert.equal(first, ciFixAttemptPrompt(prompt, 'run-1', 1, 'abc1234'));
  assert.notEqual(
    runnerPromptDigest(first),
    runnerPromptDigest(ciFixAttemptPrompt(prompt, 'run-1', 2, 'abc1234')),
  );
  assert.notEqual(
    runnerPromptDigest(first),
    runnerPromptDigest(ciFixAttemptPrompt(prompt, 'run-1', 1, 'def5678')),
  );
});

test('CI fix recovery retains the exact prompt sent before a restart', () => {
  const legacyPrompt = 'Read tasks/run-1/CI-FIX.md';
  const taggedPrompt = ciFixAttemptPrompt(legacyPrompt, 'run-1', 1, 'abc1234');
  const currentPrompt = 'Read tasks/run-1/CI-FIX.md with a revised template';
  assert.equal(
    ciFixPromptForRecovery(currentPrompt, { ciFixPrompt: taggedPrompt }, 'run-1', 2, 'def5678'),
    taggedPrompt,
  );
  assert.equal(
    ciFixPromptForRecovery(
      legacyPrompt,
      { promptDeliveryStartedAt: '2026-08-25T09:00:00.000Z' },
      'run-1',
      1,
      'abc1234',
    ),
    legacyPrompt,
  );
  assert.equal(ciFixPromptForRecovery(legacyPrompt, {}, 'run-1', 1, 'abc1234'), taggedPrompt);
  assert.equal(ciFixPromptForRecovery(legacyPrompt, null, 'run-1', 1, 'abc1234'), taggedPrompt);
});

test('CI fix recovery requires a durable prompt boundary and HEAD baseline', () => {
  const context = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix' as const,
    status: 'launching' as const,
    runner: 'cursor',
    slotId: 'macpro-mm-5',
    runId: 'run-1',
    taskFile: 'tasks/run-1/CI-FIX.md',
    signalFile: 'tasks/run-1/CI-FIX-SIGNAL.json',
    promptDeliveryStartedAt: '2026-08-25T09:00:00.000Z',
    deliveryBaselineRef: 'abc1234',
    deliveryBaselinePanePid: '1234',
    target: { session: 'mm-5', window: 'dev', pane: null, target: 'mm-5:dev' },
  };
  const run = { ...makeRun({ flowType: 'dev' }), agentContexts: [context] };

  assert.equal(resolveRecoverableCiFixContext(run)?.id, 'ci-fix');
  const preSend = { ...context, promptDeliveryStartedAt: undefined };
  assert.equal(resolveRecoverableCiFixContext({ ...run, agentContexts: [preSend] })?.id, 'ci-fix');
  assert.equal(
    resolveRecoverableCiFixContext({
      ...run,
      agentContexts: [{ ...preSend, deliveryBaselineRef: undefined }],
    }),
    null,
  );

  const codexContext = {
    ...context,
    runner: 'codex',
    status: 'working' as const,
  };
  assert.equal(
    resolveRecoverableCiFixContext({ ...run, agentContexts: [codexContext] })?.id,
    'ci-fix',
  );
  assert.equal(
    resolveRecoverableCiFixContext({
      ...run,
      agentContexts: [{ ...codexContext, status: 'launching' }],
    }),
    null,
    'a pre-send in-place context does not prove a prompt was attempted',
  );
  assert.equal(
    resolveRecoverableCiFixContext({
      ...run,
      agentContexts: [{ ...codexContext, status: 'launching', promptDeliveryStartedAt: undefined }],
    })?.id,
    'ci-fix',
  );
});

test('a recovered in-place CI fix requires prompt acknowledgement, not working status', () => {
  const context = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix' as const,
    status: 'working' as const,
    slotId: 'macpro-ff-1',
    runId: 'run-1',
    deliveryBaselinePanePid: '1234',
    promptDeliveryStartedAt: '2026-08-25T09:00:00.000Z',
  };

  assert.equal(recoveredCiFixHasDeliveryProof(context, 'in-place', '5678'), false);
  assert.equal(recoveredCiFixHasDeliveryProof(context, 'argv-relaunch', '1234'), false);
  assert.equal(recoveredCiFixHasDeliveryProof(context, 'argv-relaunch', '5678'), true);
  assert.equal(
    recoveredCiFixHasDeliveryProof(
      { ...context, promptDeliveryStartedAt: undefined },
      'argv-relaunch',
      '5678',
    ),
    false,
  );
});

test('CI fix replacement readiness excludes the pending CI context', () => {
  const run: Run = {
    ...makeRun({ flowType: 'dev' }),
    agentContexts: [
      {
        id: 'dev',
        label: 'Dev',
        role: 'dev',
        status: 'working',
        slotId: 'macpro-mm-5',
        runId: 'run-1',
        signalFile: 'tasks/run-1/SIGNAL.json',
        target: { session: 'mm-5', window: 'dev', pane: '%10', target: 'mm-5:dev' },
      },
      {
        id: 'ci-fix',
        label: 'CI fix',
        role: 'ci-fix',
        status: 'working',
        slotId: 'macpro-mm-5',
        runId: 'run-1',
        signalFile: 'tasks/run-1/CI-FIX-SIGNAL.json',
        signalAttemptId: 'ci-attempt-2',
        target: { session: 'mm-5', window: 'dev', pane: '%10', target: 'mm-5:dev' },
      },
    ],
  };

  assert.equal(resolveCiFixReplacementOwner(run, 'mm-5:dev')?.id, 'dev');
});

test('CI fix replacement readiness fails closed for ambiguous follow-up ownership', () => {
  const run: Run = {
    ...makeRun({ flowType: 'dev' }),
    agentContexts: ['review', 'review-fix'].map((role) => ({
      id: role,
      label: role,
      role: role as 'review' | 'review-fix',
      status: 'working' as const,
      slotId: 'macpro-mm-5',
      runId: 'run-1',
      signalFile: `tasks/run-1/${role}-SIGNAL.json`,
      target: { session: 'mm-5', window: 'dev', pane: '%10', target: 'mm-5:dev' },
    })),
  };

  assert.equal(resolveCiFixReplacementOwner(run, 'mm-5:dev'), null);
});

test('CI fix delivery resolves the primary worker retained session', () => {
  const retained = resolveCiFixRetainedSession(
    makeRun({
      flowType: 'dev',
      metrics: {
        nudgeCount: 0,
        runner: 'codex',
        model: 'gpt-5.6-sol',
        runnerSessionId: 'session-1',
        runnerSessionPath: '/sessions/session-1.jsonl',
      },
    }),
  );

  assert.deepEqual(retained, {
    binding: {
      runnerSessionId: 'session-1',
      runnerSessionPath: '/sessions/session-1.jsonl',
    },
    reason: null,
  });
});

test('CI fix delivery flags a half-persisted retained session as unresolvable', () => {
  const retained = resolveCiFixRetainedSession(
    makeRun({
      flowType: 'dev',
      metrics: {
        nudgeCount: 0,
        runner: 'codex',
        model: 'gpt-5.6-sol',
        runnerSessionId: 'session-1',
        runnerSessionPath: null,
      },
    }),
  );

  assert.equal(retained.binding, null);
  assert.equal(retained.incompleteBinding, true);
});

test('CI fix nudge fails closed only on an incomplete retained binding', async () => {
  const run = makeRun({
    flowType: 'dev',
    metrics: {
      nudgeCount: 0,
      runner: 'codex',
      model: 'gpt-5.6-sol',
      runnerSessionId: 'session-1',
      runnerSessionPath: null,
    },
  });

  // Returns before any slot I/O, so no runner/tmux fixtures are needed. A run
  // with no retained facts at all takes the fresh-delivery path instead, which
  // requires a live slot and is proved by the live CI-fix scenario.
  const result = await sendCiFixNudge({
    vars: null as never,
    target: 'session:0.0',
    runner: 'codex',
    prompt: 'fix CI',
    run,
  });

  assert.equal(result.sent, false);
  assert.equal(result.retainedSession.incompleteBinding, true);
});

test('resolveCiFixTemplatePath prefers project-owned ci-fix.md', async () => {
  const project = `ci-fix-test-${Date.now()}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project, 'templates', 'worker');
  await mkdir(projectDir, { recursive: true });
  const projectTemplate = path.join(projectDir, 'ci-fix.md');
  await writeFile(projectTemplate, '# test\n', 'utf-8');
  try {
    const resolved = await resolveCiFixTemplatePath(project);
    assert.equal(resolved, projectTemplate);
  } finally {
    await rm(path.join(farmslotRoot(), 'projects', project), { recursive: true, force: true });
  }
});

test('resolveCiFixTemplatePath falls back to Farmslot default template', async () => {
  const resolved = await resolveCiFixTemplatePath('__missing-project-for-ci-fix-test__');
  assert.equal(resolved, path.join(farmslotRoot(), 'templates', 'worker', 'ci-fix.md'));
});

test('default CI fix template uses explicit CI-FIX marker targeting', async () => {
  const template = await readFile(
    path.join(farmslotRoot(), 'templates', 'worker', 'ci-fix.md'),
    'utf-8',
  );

  assert.match(template, /mark --checklist CI-FIX\.md start/);
  assert.match(template, /mark --checklist CI-FIX\.md 1/);
  assert.match(template, /mark --checklist CI-FIX\.md complete --mark-last/);
  assert.doesNotMatch(template, /mark start/);
  assert.doesNotMatch(template, /mark complete \|/);
  assert.doesNotMatch(template, /mark-checklist-step\.cjs .*CI-FIX\.md .*CI-FIX-SIGNAL\.json/);
  assert.doesNotMatch(template, /Apply minimal fixes/);
  assert.match(template, /Stage only files allowed by the engine scope below/);
  const rendered = `${template}\n${buildBranchUpdateInstructions('feat/upstream')}`;
  assert.match(rendered, /Branch updates target `origin\/feat\/upstream`/);
  assert.match(rendered, /pre-rebase-remote-sha\.txt/);
  assert.doesNotMatch(rendered, /TASK\.md's branch-update instructions/);
});

test('default CI fix template completion marker writes CI-FIX signal', async () => {
  const templatePath = path.join(farmslotRoot(), 'templates', 'worker', 'ci-fix.md');
  const template = await readFile(templatePath, 'utf-8');
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'farmslot-ci-fix-mark-'));
  const taskDir = path.join(fixtureRoot, '.task');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: fixtureRoot }).status, 0);
  await writeFile(path.join(fixtureRoot, 'source.txt'), 'Fixture source\n');
  await mkdir(path.join(taskDir, 'inputs'), { recursive: true });
  const contract: WorkerTerminalContractDocument = {
    ...resolveWorkerTerminalContract(null, 'ci-fix'),
    deterministicChecks: [
      {
        checklist: 'CI-FIX.md',
        stepNumber: 5,
        reference: 'ci.local_check',
        command: 'printf "CI fixture passed\\n"',
      },
    ],
  };
  await writeFile(
    path.join(taskDir, 'inputs/worker-terminal-contract.CI-FIX.json'),
    JSON.stringify(contract),
  );
  const marker = path.join(
    farmslotRoot(),
    'packages',
    'agent-runtime',
    'scripts',
    'mark-checklist-step.cjs',
  );

  try {
    await writeFile(path.join(taskDir, 'CI-FIX.md'), template, 'utf-8');
    await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
    await writeFile(path.join(taskDir, 'artifacts', 'report.md'), '# CI fix report\n', 'utf-8');
    await writeFile(
      path.join(taskDir, 'artifacts', 'learnings.md'),
      '- Regression covered.\n',
      'utf-8',
    );

    const runMarker = (...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [marker, taskDir, '--checklist', 'CI-FIX.md', ...args],
        {
          cwd: fixtureRoot,
          encoding: 'utf-8',
        },
      );
      assert.equal(result.status, 0, result.stderr);
    };

    runMarker('start');
    const checklistItemCount = template.match(/^\s*-\s+\[ \]/gm)?.length ?? 0;
    assert.ok(checklistItemCount > 0, 'expected CI-FIX.md checklist items');
    for (let step = 1; step <= checklistItemCount; step += 1) {
      runMarker(String(step));
    }
    runMarker('complete', '--mark-last');

    const signal = JSON.parse(await readFile(path.join(taskDir, 'CI-FIX-SIGNAL.json'), 'utf-8'));
    assert.equal(signal.status, 'complete');
    assert.equal(signal.outcome, 'success');
    assert.equal(signal.checklistTiming.source, 'CI-FIX.md');
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('inline fix stays with a busy worker with or without a turn token', () => {
  const reading = (value: string, confidence: 'high' | 'medium' | 'low') =>
    ({ value, confidence, observedAt: Date.now(), source: 'signal' }) as never;
  // Exact turn token: only an active, high-confidence turn keeps waiting.
  assert.equal(inlineFixRunnerStillBusy(true, { value: 'active', confidence: 'high' }, null), true);
  assert.equal(
    inlineFixRunnerStillBusy(true, { value: 'active', confidence: 'medium' }, null),
    false,
  );
  assert.equal(inlineFixRunnerStillBusy(true, { value: 'idle', confidence: 'high' }, null), false);
  assert.equal(inlineFixRunnerStillBusy(true, null, reading('tool-running', 'high')), false);
  // Recovered delivery (no token): the hook activity stands in.
  assert.equal(inlineFixRunnerStillBusy(false, null, reading('tool-running', 'high')), true);
  assert.equal(inlineFixRunnerStillBusy(false, null, reading('composing', 'medium')), true);
  assert.equal(inlineFixRunnerStillBusy(false, null, reading('idle', 'high')), false);
  assert.equal(inlineFixRunnerStillBusy(false, null, reading('unknown', 'high')), false);
  assert.equal(inlineFixRunnerStillBusy(false, null, reading('tool-running', 'low')), false);
  assert.equal(inlineFixRunnerStillBusy(false, null, null), false);
});

test('active flags and heartbeat timestamps cannot extend a CI fix without tool progress', () => {
  const reading: ObservabilityReading<RunnerSessionDeliveryState> = {
    value: 'active',
    confidence: 'high',
    source: 'hook',
    observedAt: 1,
    lastToolProgressAt: null,
  };
  let state = advanceInlineFixProgress({ lastProgressAt: 0, stalled: false }, reading, 0);
  state = advanceInlineFixProgress(state, { ...reading, observedAt: 600_000 }, 600_000);
  assert.equal(state.stalled, true);
  // Only a new structured tool event resets the gateway-clock inactivity window.
  state = advanceInlineFixProgress(state, { ...reading, lastToolProgressAt: 9_000_000 }, 600_001);
  assert.equal(state.stalled, false);
  assert.equal(state.lastProgressAt, 600_001);
  state = advanceInlineFixProgress(state, { ...reading, lastToolProgressAt: 9_000_000 }, 1_200_001);
  assert.equal(state.stalled, true);
  assert.equal(advanceInlineFixProgress(state, null, 1_200_002).stalled, false);
});

test('an idle CI worker keeps the existing timeout outcome without tool progress', () => {
  const idle: ObservabilityReading<RunnerSessionDeliveryState> = {
    value: 'idle',
    confidence: 'high',
    source: 'hook',
    observedAt: 0,
    lastToolProgressAt: null,
  };
  assert.equal(
    advanceInlineFixProgress({ lastProgressAt: 0, stalled: false }, idle, 600_000).stalled,
    false,
  );
});

test('an open tool without completion also blocks after ten minutes for inspection', () => {
  const active: ObservabilityReading<RunnerSessionDeliveryState> = {
    value: 'active',
    confidence: 'high',
    source: 'hook',
    observedAt: 0,
    lastToolProgressAt: 100,
  };
  const state = advanceInlineFixProgress({ lastProgressAt: 0, stalled: false }, active, 0);
  assert.equal(advanceInlineFixProgress(state, active, 600_000).stalled, true);
});

test('CI fix readers without structured tool progress retain the existing hard deadline', () => {
  const reading: ObservabilityReading<RunnerSessionDeliveryState> = {
    value: 'active',
    confidence: 'high',
    source: 'signal',
    observedAt: 1,
  };
  assert.equal(
    advanceInlineFixProgress({ lastProgressAt: 0, stalled: false }, reading, 600_000).stalled,
    false,
  );
});
