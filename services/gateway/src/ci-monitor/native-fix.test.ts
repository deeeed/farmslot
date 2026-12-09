import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import type {
  AgentContext,
  NativeCommandReceipt,
  NativeSessionInfo,
  NativeSessionReadResult,
  Run,
} from '@farmslot/protocol';

import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

const testDir = await mkdtemp(path.join(tmpdir(), 'farmslot-ci-native-fix-'));
const runs = new Map<string, Run>();
const slotVars = makeVars({
  slotId: 'node-slot-1',
  remoteRepo: path.join(testDir, 'repo'),
  projectName: 'example-project',
});

let headSha = '1111111111111111111111111111111111111111';
let nextHeadSha = '2222222222222222222222222222222222222222';
let signalRaw = '';
let sessionState: NativeSessionInfo['state'] = 'idle';
let sessionProcessStopped = false;
let sessionGeneration = 'gen-1';
let sessionCommands: NativeCommandReceipt[] = [];
let sessionPendingRequests: NativeSessionReadResult['pendingRequests'] = [];
let sendOutcome: 'confirmed' | 'attempted' | 'queued' | 'not-attempted' = 'confirmed';
let onSend: ((input: { commandId?: string; text: string; contextId?: string }) => void) | null =
  null;
let onSnapshotRead: (() => void) | null = null;
let onResume: ((options: { purpose?: string }) => void) | null = null;
const sendCalls: Array<{
  runId: string;
  slotId: string | null;
  contextId?: string;
  commandId?: string;
  text: string;
}> = [];
const resumeCalls: Array<{ runId: string; purpose?: string }> = [];
let tmuxTargetCalls = 0;

function makeSnapshot(): NativeSessionReadResult {
  return {
    session: {
      id: 'ns-1',
      generation: sessionGeneration,
      hostPid: 9001,
      processPid: sessionProcessStopped ? undefined : 9002,
      processStopped: sessionProcessStopped,
      runner: 'codex',
      nativeSessionId: 'native-thread-1',
      ownerPrincipalId: 'owner-1',
      executionNodeId: 'local',
      accountContextId: 'acct-1',
      cwd: slotVars.remoteRepo,
      executable: 'codex',
      version: '1.0.0',
      model: 'gpt-5-codex',
      mode: 'default',
      accountMode: 'native',
      state: sessionState,
      workerLeaseId: 'lease-1',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events: [],
    cursor: 1,
    hasMore: false,
    commands: sessionCommands,
    pendingRequests: sessionPendingRequests,
  };
}

const originalContexts = await import('../agents/contexts.js');
const originalNativeControl = await import('../runners/native/worker-control.js');
const originalStore = await import('../runs/store.js');
const originalConfig = await import('../core/config.js');
const originalExec = await import('../core/exec.js');
const originalRegistry = await import('../runners/registry.js');
const originalChecklist = await import('../tasks/checklist-target.js');

mock.module('../runs/store.js', {
  namedExports: {
    ...originalStore,
    getRun: (id: string) => runs.get(id),
    updateRun: (id: string, patch: Partial<Run>) => {
      const current = runs.get(id);
      if (!current) return undefined;
      const updated = { ...current, ...patch };
      runs.set(id, updated);
      return updated;
    },
    updateRunStep: () => {},
    clearRunActiveTaskFile: (id: string) => {
      const current = runs.get(id);
      if (!current) return undefined;
      const updated = { ...current, activeTaskFile: undefined };
      runs.set(id, updated);
      return updated;
    },
    persistRunNow: async (run: Run) => run,
  },
});

mock.module('../agents/contexts.js', {
  namedExports: {
    ...originalContexts,
    resolveAgentTarget: async (slotId: string, selector?: { runId?: string | null }) => {
      tmuxTargetCalls += 1;
      const run = selector?.runId ? runs.get(selector.runId) : undefined;
      if (run?.transport === 'native') {
        throw new Error('Use native session controls for this worker');
      }
      return { session: slotId, target: `${slotId}:dev`, role: 'primary' };
    },
    upsertAgentContext: async (
      runId: string,
      role: AgentContext['role'],
      patch: Partial<AgentContext>,
      opts?: { resolvePatch?: (current: AgentContext | undefined) => Partial<AgentContext> | null },
    ) => {
      const run = runs.get(runId);
      if (!run) return null;
      const contexts = [...(run.agentContexts ?? [])];
      const existingIndex = contexts.findIndex((item) =>
        patch.id ? item.id === patch.id : item.role === role,
      );
      const existing = existingIndex >= 0 ? contexts[existingIndex] : undefined;
      const resolvedPatch = opts?.resolvePatch ? opts.resolvePatch(existing) : patch;
      if (!resolvedPatch) return existing ?? null;
      const next: AgentContext = {
        id: existing?.id ?? patch.id ?? role,
        label: existing?.label ?? role,
        role,
        status: existing?.status ?? 'launching',
        slotId: run.slotId ?? null,
        runId,
        ...existing,
        ...resolvedPatch,
      };
      if (existingIndex >= 0) contexts[existingIndex] = next;
      else contexts.push(next);
      runs.set(runId, { ...run, agentContexts: contexts });
      return next;
    },
    markAgentContextStatus: async (
      runId: string,
      role: AgentContext['role'],
      status: AgentContext['status'],
      extra?: Partial<AgentContext>,
    ) => {
      const run = runs.get(runId);
      if (!run) return;
      runs.set(runId, {
        ...run,
        agentContexts: (run.agentContexts ?? []).map((item) =>
          item.role === role ? { ...item, status, ...extra } : item,
        ),
      });
    },
  },
});

mock.module('../runners/native/worker-control.js', {
  namedExports: {
    ...originalNativeControl,
    readNativeWorkerSnapshot: async () => {
      onSnapshotRead?.();
      return makeSnapshot();
    },
    sendNativeWorkerInstruction: async (input: {
      runId: string;
      slotId: string | null;
      contextId?: string;
      commandId?: string;
      text: string;
      assertCurrent?: () => void;
    }) => {
      input.assertCurrent?.();
      sendCalls.push({
        runId: input.runId,
        slotId: input.slotId,
        contextId: input.contextId,
        commandId: input.commandId,
        text: input.text,
      });
      if (sendOutcome === 'confirmed' && input.commandId) {
        sessionCommands = [
          ...sessionCommands,
          {
            generation: sessionGeneration,
            commandId: input.commandId,
            state: 'accepted',
            submitted: true,
            accepted: true,
          },
        ];
      } else if (sendOutcome === 'queued' && input.commandId) {
        sessionCommands = [
          ...sessionCommands,
          {
            generation: sessionGeneration,
            commandId: input.commandId,
            state: 'pending',
            submitted: false,
            accepted: false,
            queued: true,
          },
        ];
      }
      onSend?.(input);
      return sendOutcome;
    },
  },
});

mock.module('../runners/native/worker-recovery.js', {
  namedExports: {
    resumeNativeWorker: async (runId: string, options?: { purpose?: string }) => {
      resumeCalls.push({ runId, purpose: options?.purpose });
      sessionGeneration = 'gen-2';
      sessionProcessStopped = false;
      sessionState = 'idle';
      const run = runs.get(runId);
      if (run) {
        runs.set(runId, {
          ...run,
          agentContexts: (run.agentContexts ?? []).map((ctx) =>
            ctx.nativeSession
              ? {
                  ...ctx,
                  nativeSession: {
                    ...ctx.nativeSession,
                    generation: sessionGeneration,
                    closedAt: undefined,
                  },
                }
              : ctx,
          ),
        });
      }
      onResume?.(options ?? {});
    },
  },
});

mock.module('../run-engine/declared-capabilities.js', {
  namedExports: { prepareRetainedRunCapabilities: async () => {} },
});

mock.module('../core/config.js', {
  namedExports: {
    ...originalConfig,
    farmslotRoot: () => testDir,
    loadSlotVars: async () => slotVars,
    loadProjectVars: async () => ({
      projectName: 'example-project',
      projectConfig: path.join(testDir, 'project.json'),
      projectFixturesDir: testDir,
      projectTemplatesDir: testDir,
      projectJson: { default_branch: 'main' },
      runtimeDir: '.agent',
      artifactDir: 'artifacts',
    }),
    resolveProjectRuntimeDir: async () => '.agent',
    resolveProjectTaskDirName: () => '.agent/tasks',
  },
});

mock.module('../core/exec.js', {
  namedExports: {
    ...originalExec,
    execOnSlot: async (_vars: unknown, command: string) => {
      if (command.includes('rev-parse HEAD'))
        return { exitCode: 0, stdout: `${headSha}\n`, stderr: '' };
      if (command.includes('ci-fix-scope.json')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            baseRef: 'origin/main',
            ownedFiles: ['src/example.ts'],
            headSha,
          }),
          stderr: '',
        };
      }
      if (command.includes('CI-FIX-SIGNAL.json') && command.includes('cat ')) {
        return { exitCode: 0, stdout: signalRaw, stderr: '' };
      }
      if (command.includes('rm -f')) {
        signalRaw = '';
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  },
});

mock.module('../core/worker-templates.js', {
  namedExports: {
    projectWorkerTemplatePath: async () => path.join(testDir, 'ci-fix.md'),
  },
});

const originalSlotConfig = await import('@farmslot/slot-config');
mock.module('@farmslot/slot-config', {
  namedExports: { ...originalSlotConfig, projectSourceContext: async () => null },
});

mock.module('../review/orchestrator.js', {
  namedExports: {
    retryDeferredFixDelivery: async () => {
      throw new Error('tmux retryDeferredFixDelivery must not be called for native runs');
    },
  },
});

const originalSlotFileWrite = await import('../methods/dispatch/slot-file-write.js');
mock.module('../methods/dispatch/slot-file-write.js', {
  namedExports: { ...originalSlotFileWrite, writeTextFileOnSlot: async () => {} },
});

mock.module('../tasks/checklist-target.js', {
  namedExports: {
    ...originalChecklist,
    CI_FIX_CHECKLIST: 'CI-FIX.md',
    CI_FIX_CHECKLIST_TARGET: { checklist: 'CI-FIX.md', signal: 'CI-FIX-SIGNAL.json' },
    syncChecklistTargetForRole: async () => {},
    restoreWorkerChecklistTargetFromSlot: async () => {},
    taskDirRelPath: (dir: string, file: string) => `${dir}/${file}`,
    slotTaskRelPath: (_vars: unknown, dir: string, file: string) =>
      `${slotVars.remoteRepo}/${dir}/${file}`,
  },
});

mock.module('../tasks/agent-runtime-script.js', {
  namedExports: {
    agentRuntimeScriptForSlot: async () => 'branch-update.mjs',
    renderRoleTemplate: async (template: string) => template,
  },
});

mock.module('../tasks/watcher.js', {
  namedExports: { watchContext: async () => {}, unwatchContext: async () => {} },
});

mock.module('../runners/worker-prompt.js', {
  namedExports: { resolveWorkerDispatchPrompt: async () => 'Read CI-FIX.md and fix CI.' },
});

mock.module('../run-engine/stack-base.js', {
  namedExports: { publicationBaseForRun: async () => 'origin/main' },
});

mock.module('../run-engine/branch-maintenance.js', {
  namedExports: {
    runtimeOperation: async () => ({
      baseRef: 'origin/main',
      ownedFiles: ['src/example.ts'],
      headSha,
    }),
    prepareBranchMaintenance: async () => undefined,
    pendingBranchMaintenance: () => undefined,
    completeBranchMaintenance: async () => {},
    abandonBranchMaintenance: async () => {},
  },
});

mock.module('../runners/registry.js', {
  namedExports: {
    ...originalRegistry,
    normalizeRunner: (runner?: string | null) => runner ?? 'codex',
    getRunnerDefinition: () => ({
      feedbackTiming: { pollMs: 10, retryMs: 10, retryWindowMs: 80, inactivityMs: 60 },
    }),
    runnerRetainedSessionHandoff: () => 'in-place',
    runnerProcessPatternSource: () => 'codex',
    readRunnerTurnState: async () => {
      throw new Error('tmux readRunnerTurnState must not be called for native runs');
    },
    readRunnerActivityFromObservability: async () => {
      throw new Error(
        'tmux readRunnerActivityFromObservability must not be called for native runs',
      );
    },
    resolvePrimaryWorkerTarget: async () => {
      throw new Error('tmux resolvePrimaryWorkerTarget must not be called for native runs');
    },
  },
});

const { writeFile } = await import('node:fs/promises');
await writeFile(path.join(testDir, 'ci-fix.md'), '# Fix CI\n\n{{CI_ISSUES}}\n', 'utf-8');

const { resolveRecoverableCiFixContext, tryInlineCIFix } = await import('./inline-fix.js');
const { readNativeCiFixTurnState } = await import('./native-fix.js');

function createNativeRun(overrides: Partial<Run> = {}): Run {
  const base = makeRun({
    flowType: 'dev',
    mode: 'autonomous',
    status: 'ci-watching',
    project: 'example-project',
    slotId: slotVars.slotId,
    branch: 'feat/example',
    taskFile: '/repo/.agent/tasks/example-task/TASK.md',
    metrics: {
      runner: 'codex',
      model: 'gpt-5-codex',
      nudgeCount: 0,
    },
  });
  const primaryContext: AgentContext = {
    id: 'dev',
    label: 'Dev',
    role: 'dev',
    status: 'complete',
    slotId: slotVars.slotId,
    runId: base.id,
    runner: 'codex',
    model: 'gpt-5-codex',
    runnerSessionId: 'native-thread-1',
    taskFile: '.agent/tasks/example-task/TASK.md',
    signalFile: '.agent/tasks/example-task/SIGNAL.json',
    target: null,
    nativeSession: {
      sessionId: 'ns-1',
      leaseId: 'lease-1',
      generation: sessionGeneration,
      executionNodeId: 'local',
      ownerPrincipalId: 'owner-1',
      commandId: 'initial-cmd-1',
      acceptedAt: '2026-12-09T00:00:00.000Z',
      launchDigest: 'digest-1',
      safetyTier: 'sandboxed',
    },
  };
  const run: Run = {
    ...base,
    transport: 'native',
    nativeOwnerPrincipalId: 'owner-1',
    agentContexts: [primaryContext],
    ...overrides,
  };
  runs.set(run.id, run);
  return run;
}

function resetFixture(): void {
  headSha = '1111111111111111111111111111111111111111';
  nextHeadSha = '2222222222222222222222222222222222222222';
  signalRaw = '';
  sessionState = 'idle';
  sessionProcessStopped = false;
  sessionGeneration = 'gen-1';
  sessionCommands = [];
  sessionPendingRequests = [];
  sendOutcome = 'confirmed';
  onSend = null;
  onSnapshotRead = null;
  onResume = null;
  sendCalls.length = 0;
  resumeCalls.length = 0;
  tmuxTargetCalls = 0;
}

test.after(async () => {
  await rm(testDir, { recursive: true, force: true });
});

test('tryInlineCIFix dispatches CI fix prompt to a live native worker without hitting tmux controls', async () => {
  resetFixture();
  const run = createNativeRun();
  onSend = () => {
    headSha = nextHeadSha;
    signalRaw = JSON.stringify({ status: 'complete', summary: 'Fixed lint error' });
  };

  const controller = new AbortController();
  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    controller.signal,
  );

  assert.equal(tmuxTargetCalls, 0, 'native CI fix must never call resolveAgentTarget');
  assert.equal(resumeCalls.length, 0, 'live native worker does not need resume');
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]?.contextId, 'ci-fix');
  assert.match(sendCalls[0]?.text ?? '', /CI fix attempt 1/);
  assert.equal(result?.attempted, true);
  assert.equal(result?.success, true);
  assert.equal(result?.commitChanged, true);
  assert.equal(result?.commitSha, nextHeadSha);

  const ciFixCtx = runs.get(run.id)?.agentContexts?.find((ctx) => ctx.role === 'ci-fix');
  assert.equal(ciFixCtx?.target, null);
  assert.deepEqual(ciFixCtx?.nativeSessionOwner, {
    contextId: 'dev',
    sessionId: 'ns-1',
    leaseId: 'lease-1',
  });
  assert.equal(ciFixCtx?.status, 'complete');
});

test('tryInlineCIFix resumes a stopped native worker with purpose ci-fix before delivering prompt', async () => {
  resetFixture();
  sessionState = 'closed';
  sessionProcessStopped = true;
  const run = createNativeRun();
  onSend = () => {
    headSha = nextHeadSha;
    signalRaw = JSON.stringify({ status: 'complete', summary: 'Fixed after resume' });
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['unit-tests'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0, 'native relaunch must never call resolveAgentTarget');
  assert.deepEqual(resumeCalls, [{ runId: run.id, purpose: 'ci-fix' }]);
  assert.equal(sendCalls.length, 1);
  assert.equal(result?.success, true);
  assert.equal(result?.commitSha, nextHeadSha);
});

test('tryInlineCIFix recovers an already-accepted native CI fix without sending a duplicate prompt', async () => {
  resetFixture();
  const existingCommandId = 'cmd-recovered-1';
  sessionCommands = [
    {
      generation: sessionGeneration,
      commandId: existingCommandId,
      state: 'accepted',
      submitted: true,
      accepted: true,
    },
  ];
  const run = createNativeRun();
  const recoveredCiFix: AgentContext = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix',
    status: 'working',
    slotId: slotVars.slotId,
    runId: run.id,
    runner: 'codex',
    model: 'gpt-5-codex',
    taskFile: '.agent/tasks/example-task/CI-FIX.md',
    signalFile: '.agent/tasks/example-task/CI-FIX-SIGNAL.json',
    deliveryBaselineRef: headSha,
    promptDeliveryStartedAt: '2026-12-09T00:01:00.000Z',
    ciFixPrompt: 'CI fix attempt 1 prompt',
    target: null,
    nativeSessionOwner: { contextId: 'dev', sessionId: 'ns-1', leaseId: 'lease-1' },
    nativeCommandId: existingCommandId,
    nativeCommandText: 'CI fix attempt 1 prompt',
  };
  runs.set(run.id, { ...run, agentContexts: [...(run.agentContexts ?? []), recoveredCiFix] });

  assert.equal(resolveRecoverableCiFixContext(runs.get(run.id))?.id, 'ci-fix');

  headSha = nextHeadSha;
  signalRaw = JSON.stringify({ status: 'complete', summary: 'Finished recovered fix' });

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 0, 'accepted native command receipt must not be resent');
  assert.equal(result?.success, true);
  assert.equal(result?.commitSha, nextHeadSha);
});

test('tryInlineCIFix waits while native worker is busy and delivers once idle', async () => {
  resetFixture();
  sessionState = 'running';
  const run = createNativeRun();
  let reads = 0;
  onSnapshotRead = () => {
    reads += 1;
    // Call 1 is isNativeCiFixWorkerAlive, call 2 is first deliverNativeCiFixOnce (busy),
    // call 3 becomes idle and delivers cleanly.
    if (reads >= 3) sessionState = 'idle';
  };
  onSend = () => {
    headSha = nextHeadSha;
    signalRaw = JSON.stringify({ status: 'complete', summary: 'Fixed once idle' });
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['typecheck'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 1);
  assert.equal(result?.success, true);
});

test('readNativeCiFixTurnState reflects active vs completed receipt on current generation', async () => {
  resetFixture();
  const commandId = 'cmd-turn-1';
  const run = createNativeRun();
  const ciFix: AgentContext = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix',
    status: 'working',
    slotId: slotVars.slotId,
    runId: run.id,
    target: null,
    nativeSessionOwner: { contextId: 'dev', sessionId: 'ns-1', leaseId: 'lease-1' },
    nativeCommandId: commandId,
    nativeCommandText: 'Fix CI',
  };
  runs.set(run.id, { ...run, agentContexts: [...(run.agentContexts ?? []), ciFix] });

  sessionCommands = [
    {
      generation: 'gen-1',
      commandId,
      state: 'accepted',
      submitted: true,
      accepted: true,
    },
  ];
  const active = await readNativeCiFixTurnState(run.id, 'ci-fix', commandId);
  assert.equal(active?.value, 'active');
  assert.equal(active?.confidence, 'high');

  sessionCommands = [
    {
      generation: 'gen-1',
      commandId,
      state: 'accepted',
      submitted: true,
      accepted: true,
      outcome: 'completed',
    },
  ];
  const done = await readNativeCiFixTurnState(run.id, 'ci-fix', commandId);
  assert.equal(done?.value, 'idle');
});

test('tryInlineCIFix treats unconfirmed native send as blocked if worker stops without signal', async () => {
  resetFixture();
  sendOutcome = 'attempted';
  const run = createNativeRun();
  let sendSeen = false;
  onSend = () => {
    sendSeen = true;
  };
  onSnapshotRead = () => {
    if (sendSeen) {
      sessionState = 'closed';
      sessionProcessStopped = true;
    }
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 1);
  assert.equal(result?.blocked, true);
  assert.match(result?.blockedReason ?? '', /not acknowledged/i);
});

test('tryInlineCIFix aborts before sending when watch signal cancels during snapshot read', async () => {
  resetFixture();
  const run = createNativeRun();
  const controller = new AbortController();
  let reads = 0;
  onSnapshotRead = () => {
    reads += 1;
    // Call 1 is entry liveness check; call 2 is inside deliverNativeCiFixOnce right before send.
    if (reads === 2) controller.abort();
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    controller.signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 0, 'aborted CI watch must never send a native CI fix prompt');
  assert.equal(result?.retryScheduled, true);
});

test('tryInlineCIFix keeps observing an in-flight native fix through transient liveness errors', async () => {
  resetFixture();
  const run = createNativeRun();
  let sent = false;
  let postSendReads = 0;
  onSend = () => {
    sent = true;
  };
  onSnapshotRead = () => {
    if (!sent) return;
    postSendReads += 1;
    if (postSendReads <= 2) {
      throw new Error('transient native RPC disconnect');
    }
    headSha = nextHeadSha;
    signalRaw = JSON.stringify({ status: 'complete', summary: 'Fixed after transient disconnect' });
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 1);
  assert.equal(result?.success, true);
  assert.equal(result?.commitSha, nextHeadSha);
});

test('tryInlineCIFix continues an interrupted prior-generation native fix when no terminal evidence exists', async () => {
  resetFixture();
  const priorCommandId = 'cmd-gen1-interrupted';
  sessionGeneration = 'gen-1';
  sessionState = 'closed';
  sessionProcessStopped = true;
  sessionCommands = [
    {
      generation: 'gen-1',
      commandId: priorCommandId,
      state: 'accepted',
      submitted: true,
      accepted: true,
    },
  ];
  const run = createNativeRun();
  const interruptedCiFix: AgentContext = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix',
    status: 'working',
    slotId: slotVars.slotId,
    runId: run.id,
    runner: 'codex',
    model: 'gpt-5-codex',
    taskFile: '.agent/tasks/example-task/CI-FIX.md',
    signalFile: '.agent/tasks/example-task/CI-FIX-SIGNAL.json',
    deliveryBaselineRef: headSha,
    promptDeliveryStartedAt: '2026-12-09T00:01:00.000Z',
    ciFixPrompt: 'CI fix attempt 1 prompt',
    target: null,
    nativeSessionOwner: { contextId: 'dev', sessionId: 'ns-1', leaseId: 'lease-1' },
    nativeCommandId: priorCommandId,
    nativeCommandText: 'CI fix attempt 1 prompt',
  };
  runs.set(run.id, { ...run, agentContexts: [...(run.agentContexts ?? []), interruptedCiFix] });

  onSend = (input) => {
    assert.notEqual(input.commandId, priorCommandId);
    assert.match(input.text, /Continue this fix pass/);
    headSha = nextHeadSha;
    signalRaw = JSON.stringify({ status: 'complete', summary: 'Completed on resumed generation' });
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.deepEqual(resumeCalls, [{ runId: run.id, purpose: 'ci-fix' }]);
  assert.equal(
    sendCalls.length,
    1,
    'interrupted fix without signal must continue on new generation',
  );
  assert.equal(result?.success, true);
  assert.equal(result?.commitSha, nextHeadSha);
});

test('readNativeCiFixTurnState treats queued prompts on current generation as active until settled', async () => {
  resetFixture();
  const commandId = 'cmd-queued-1';
  const run = createNativeRun();
  const ciFix: AgentContext = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix',
    status: 'working',
    slotId: slotVars.slotId,
    runId: run.id,
    target: null,
    nativeSessionOwner: { contextId: 'dev', sessionId: 'ns-1', leaseId: 'lease-1' },
    nativeCommandId: commandId,
    nativeCommandText: 'Fix CI',
  };
  runs.set(run.id, { ...run, agentContexts: [...(run.agentContexts ?? []), ciFix] });

  sessionCommands = [
    {
      generation: 'gen-1',
      commandId,
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
    },
  ];
  const queued = await readNativeCiFixTurnState(run.id, 'ci-fix', commandId);
  assert.equal(queued?.value, 'active');

  sessionCommands = [
    {
      generation: 'gen-1',
      commandId,
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      outcome: 'cancelled',
    },
  ];
  const cancelled = await readNativeCiFixTurnState(run.id, 'ci-fix', commandId);
  assert.equal(cancelled?.value, 'idle');
});

test('tryInlineCIFix defers follow-up instead of returning null when recovering an in-flight fix with unknown liveness', async () => {
  resetFixture();
  const run = createNativeRun();
  const inFlightCiFix: AgentContext = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix',
    status: 'working',
    slotId: slotVars.slotId,
    runId: run.id,
    runner: 'codex',
    model: 'gpt-5-codex',
    taskFile: '.agent/tasks/example-task/CI-FIX.md',
    signalFile: '.agent/tasks/example-task/CI-FIX-SIGNAL.json',
    deliveryBaselineRef: headSha,
    promptDeliveryStartedAt: '2026-12-09T00:01:00.000Z',
    ciFixPrompt: 'CI fix attempt 1 prompt',
    target: null,
    nativeSessionOwner: { contextId: 'dev', sessionId: 'ns-1', leaseId: 'lease-1' },
    nativeCommandId: 'cmd-in-flight-1',
    nativeCommandText: 'CI fix attempt 1 prompt',
  };
  runs.set(run.id, { ...run, agentContexts: [...(run.agentContexts ?? []), inFlightCiFix] });
  onSnapshotRead = () => {
    throw new Error('transient native host timeout');
  };

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 0);
  assert.equal(resumeCalls.length, 0);
  assert.equal(result?.retryScheduled, true, 'must defer follow-up rather than returning null');
});

test('tryInlineCIFix does not resend when completion evidence is unreadable after prior generation exit', async () => {
  resetFixture();
  const priorCommandId = 'cmd-gen1-unreadable';
  sessionGeneration = 'gen-2';
  sessionState = 'idle';
  sessionProcessStopped = false;
  sessionCommands = [
    {
      generation: 'gen-1',
      commandId: priorCommandId,
      state: 'accepted',
      submitted: true,
      accepted: true,
    },
  ];
  const run = createNativeRun();
  const interruptedCiFix: AgentContext = {
    id: 'ci-fix',
    label: 'CI fix',
    role: 'ci-fix',
    status: 'working',
    slotId: slotVars.slotId,
    runId: run.id,
    runner: 'codex',
    model: 'gpt-5-codex',
    taskFile: '.agent/tasks/example-task/CI-FIX.md',
    signalFile: '.agent/tasks/example-task/CI-FIX-SIGNAL.json',
    deliveryBaselineRef: headSha,
    promptDeliveryStartedAt: '2026-12-09T00:01:00.000Z',
    ciFixPrompt: 'CI fix attempt 1 prompt',
    target: null,
    nativeSessionOwner: { contextId: 'dev', sessionId: 'ns-1', leaseId: 'lease-1' },
    nativeCommandId: priorCommandId,
    nativeCommandText: 'CI fix attempt 1 prompt',
  };
  runs.set(run.id, { ...run, agentContexts: [...(run.agentContexts ?? []), interruptedCiFix] });
  // Simulate partial/corrupt signal write on slot: unreadable evidence must not trigger a resend.
  signalRaw = '{"status":';

  const result = await tryInlineCIFix(
    run.id,
    slotVars.slotId,
    [],
    ['lint'],
    42,
    'org/repo',
    new AbortController().signal,
  );

  assert.equal(tmuxTargetCalls, 0);
  assert.equal(sendCalls.length, 0, 'unreadable evidence must not rotate and resend command');
  assert.equal(result?.blocked, true);
});
