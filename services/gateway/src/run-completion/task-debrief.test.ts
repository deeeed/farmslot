import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import {
  Events,
  type ManagedTaskDebrief,
  type Run,
  type RunArtifactBundleRef,
  TASK_DIRECTORY_LAYOUT as layout,
  type TaskDebrief,
} from '@farmslot/protocol';
import type { RunBundleStore } from '@farmslot/run-bundle';

import {
  TASK_DEBRIEF_PROMPT,
  validateTaskDebrief,
} from '../../../../packages/handoff/src/debrief/index.js';
import {
  fixtureBundleStore,
  retainFixtureTask,
} from '../../../../packages/run-bundle/src/retained.test-support.js';
import type { ProjectVars } from '../core/config.js';
import { makeRun } from '../run-engine/test-fixtures.js';

const tempRoot = mkdtempSync(path.join(tmpdir(), 'gateway-task-debrief-test-'));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

let currentRun: Run;
let currentProjectVars: ProjectVars | null = null;
let storeRoot = path.join(tempRoot, 'bundles');
let bundleStore: RunBundleStore;
let llmCalls: Array<{ provider: string; model: string; userPrompt: string }> = [];
let cliCalls: Array<{ model: string; prompt: string }> = [];
let debriefRoute: { provider: string; model: string } | undefined;
let apiAuthorized = true;
let llmResponder: (prompt: string) => string = () => '{}';
let broadcasts: Array<{ event: string; runId: string | undefined }> = [];

const realCore = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: {
    ...realCore,
    ownsRunSlotCleanup: () => false,
    readSlotRow: async () => ({ current_run_id: null, handoff_run_id: null }),
  },
});

const realConfig = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    loadProjectVars: async () => {
      if (!currentProjectVars) {
        throw new realConfig.SlotConfigError('PROJECT_NOT_FOUND', 'Project config not found');
      }
      return currentProjectVars;
    },
  },
});

const realHeavyWrite = await import('../core/heavy-write-room.js');
mock.module('../core/heavy-write-room.js', {
  namedExports: {
    ...realHeavyWrite,
    assertHeavyWriteRoom: async () => undefined,
  },
});

const realRetained = await import('./retained-artifacts.js');
const fixturePolicy = {
  maxBundles: 20,
  maxBytes: 64 * 1024 * 1024,
  minFreeBytes: 0,
};
mock.module('./retained-artifacts.js', {
  namedExports: {
    ...realRetained,
    runBundleStoreRoot: () => storeRoot,
    runBundleRootFor: () => storeRoot,
    runBundleStore: async () => bundleStore,
    runBundleStoreFor: async () => bundleStore,
    retentionPolicy: async () => fixturePolicy,
    retentionPolicyFor: async () => fixturePolicy,
  },
});

let archivedTranscript = JSON.stringify({
  type: 'message',
  message: { role: 'assistant', content: 'Completed clean task.' },
});
const realDebriefContext = await import('../runners/debrief-context.js');
mock.module('../runners/debrief-context.js', {
  namedExports: {
    ...realDebriefContext,
    readRetainedDebriefConversation: async () => ({
      sha256: 'b'.repeat(64),
      ...(debriefRoute ? { route: debriefRoute } : {}),
      transcript: archivedTranscript,
    }),
  },
});

const realAuth = await import('../llm/auth-resolve.js');
mock.module('../llm/auth-resolve.js', {
  namedExports: {
    ...realAuth,
    resolveAuth: async () => (apiAuthorized ? { apiKey: 'test-key' } : null),
  },
});

const realLlm = await import('../llm/index.js');
mock.module('../llm/index.js', {
  namedExports: {
    ...realLlm,
    piModels: async () => ({
      getModel: (provider: string, model: string) =>
        provider === 'openai' && model === 'gpt-5-codex'
          ? { id: model, contextWindow: 400_000, maxTokens: 64_000 }
          : undefined,
    }),
    callLLM: async (params: { provider: string; model: string; userPrompt: string }) => {
      llmCalls.push({
        provider: params.provider,
        model: params.model,
        userPrompt: params.userPrompt,
      });
      return { text: llmResponder(params.userPrompt) };
    },
  },
});

const realCli = await import('../host-services/claude-read-only.js');
mock.module('../host-services/claude-read-only.js', {
  namedExports: {
    ...realCli,
    callClaudeReadOnly: async ({ model, prompt }: { model: string; prompt: string }) => {
      cliCalls.push({ model, prompt });
      return { text: llmResponder(prompt), usage: { provider: 'cli:claude', model } };
    },
  },
});

const realRunsStore = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...realRunsStore,
    getRun: (id: string) => (id === currentRun.id ? currentRun : undefined),
    getAllRuns: () => [currentRun],
    commitRunTaskDebrief: async (
      id: string,
      build: (
        run: Run,
      ) => Partial<Pick<Run, 'taskDebrief' | 'priorTaskDebriefBundles' | 'decisions'>>,
      check?: (run: Run) => void,
    ) => {
      assert.equal(id, currentRun.id);
      check?.(currentRun);
      const patch = build(currentRun);
      currentRun = { ...currentRun, ...patch };
      return currentRun;
    },
  },
});

const realServer = await import('../server.js');
mock.module('../server.js', {
  namedExports: {
    ...realServer,
    broadcastEvent: (event: string, payload: { run?: Pick<Run, 'id'> }) => {
      broadcasts.push({ event, runId: payload.run?.id });
    },
  },
});

const {
  continueTaskDebriefAfterRelease,
  currentTaskDebriefForCuration,
  prepareDebriefForAcceptedResult,
  readTaskDebriefSidecar,
  resolveTaskDebriefPolicy,
  resumeAcceptedTaskDebriefs,
} = await import('./task-debrief.js');

type SettledTaskDebrief = Exclude<ManagedTaskDebrief, { status: 'preparing' }>;

// Settlement commits `settled` before it broadcasts the run (after an async import), so the
// settled journal alone does not mean the background work has finished: wait for its broadcast.
async function waitForSettled(timeoutMs = 2_000): Promise<SettledTaskDebrief> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const announced = broadcasts.some(
      (entry) => entry.event === Events.RUN_UPDATED && entry.runId === currentRun.id,
    );
    if (currentRun.taskDebrief?.status === 'settled' && announced) return currentRun.taskDebrief;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `Timed out waiting for debrief settlement (status=${currentRun.taskDebrief?.status ?? 'none'}).`,
  );
}

async function seedCleanRun(options: {
  id: string;
  projectDir: string;
  debriefConfig?: ProjectVars['debrief'];
  template?: Partial<NonNullable<Run['executionTemplate']>>;
}): Promise<{ bundleRef: RunArtifactBundleRef }> {
  const runRoot = path.join(tempRoot, `run-root-${options.id}`);
  bundleStore = await fixtureBundleStore(runRoot);
  storeRoot = bundleStore.root;
  const taskDir = path.join(runRoot, 'tasks', `task-${options.id}`);
  mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });

  const attemptId = `attempt-${options.id}`;
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Clean task\n', 'utf8');
  writeFileSync(
    path.join(taskDir, layout.checklist.relativePath),
    '# Checklist\n\n- [x] 1. Verify clean run\n',
    'utf8',
  );
  writeFileSync(
    path.join(taskDir, layout.signal.relativePath),
    JSON.stringify({
      attemptId,
      status: 'complete',
      outcome: 'success',
      timestamp: '2026-11-28T12:00:00.000Z',
      checklistTiming: {
        schemaVersion: 1,
        source: 'CHECKLIST.md',
        events: [
          {
            stepNumber: 1,
            label: 'Verify clean run',
            checkedAt: '2026-11-28T12:00:00.000Z',
          },
        ],
      },
    }),
    'utf8',
  );
  writeFileSync(
    path.join(taskDir, layout.terminalContract.relativePath),
    JSON.stringify({
      schemaVersion: 1,
      flowType: 'dev',
      requireSignal: true,
      source: 'project',
      resolvedAt: '2026-11-28T11:59:00.000Z',
      whenPresent: [],
      commands: {
        complete: { report: 'artifacts/report.md', artifacts: ['artifacts/report.md'] },
        'no-change': { artifacts: [] },
        blocked: { artifacts: [] },
      },
      optionalSteps: [],
    }),
    'utf8',
  );
  writeFileSync(path.join(taskDir, 'artifacts/report.md'), '# Report\n\nClean run.\n', 'utf8');

  currentProjectVars = {
    projectName: 'debrief-demo',
    projectConfig: path.join(options.projectDir, 'project.json'),
    projectFixturesDir: path.join(options.projectDir, 'fixtures'),
    projectTemplatesDir: path.join(options.projectDir, 'templates'),
    projectJson: { name: 'debrief-demo' },
    ...(options.debriefConfig ? { debrief: options.debriefConfig } : {}),
    runtimeDir: '.sandbox/debrief-demo/agent',
    artifactDir: 'artifacts',
  };

  const contextId = `ctx-${options.id}`;
  const seeded: Run = {
    ...makeRun({
      id: options.id,
      flowType: 'dev',
      project: 'debrief-demo',
      slotId: 'slot-1',
      status: 'done',
      taskFile: path.join(taskDir, 'TASK.md'),
      executionTemplate: {
        id: 'dev/default',
        sourceId: 'project:debrief-demo',
        flow: 'dev',
        platforms: ['*'],
        labels: [],
        relativePath: 'dev.md',
        sha256: 'c'.repeat(64),
        postRunDebrief: true,
        ...options.template,
      },
    }),
    agentContexts: [
      {
        id: contextId,
        role: 'dev',
        label: 'Dev',
        slotId: 'slot-1',
        runId: options.id,
        runner: 'codex',
        runnerSessionId: 'session-1',
        signalAttemptId: attemptId,
        status: 'complete',
        updatedAt: '2026-11-28T12:00:00.000Z',
      },
    ],
  };
  await retainFixtureTask(runRoot, seeded, bundleStore);
  assert.ok(seeded.artifactBundle, 'fixture bundle should be retained');
  const bundleRef = seeded.artifactBundle;
  currentRun = {
    ...seeded,
    output: {
      capturedAt: '2026-11-28T12:00:01.000Z',
      workerFinished: true,
      reportPath: 'artifacts/report.md',
      manifestDigest: bundleRef.bundleDigest,
      artifactManifest: [],
      artifactBundle: bundleRef,
    },
  };
  return { bundleRef };
}

beforeEach(() => {
  llmCalls = [];
  cliCalls = [];
  debriefRoute = { provider: 'openai', model: 'gpt-5-codex' };
  apiAuthorized = true;
  broadcasts = [];
  llmResponder = () => '{}';
  currentProjectVars = null;
});

test('resolveTaskDebriefPolicy applies template > project > convention > default precedence', () => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'policy-'));
  mkdirSync(path.join(projectDir, 'templates'), { recursive: true });
  writeFileSync(path.join(projectDir, 'templates/debrief.md'), 'Convention prompt\n', 'utf8');
  const baseProject = {
    projectConfig: path.join(projectDir, 'project.json'),
    debrief: { promptFile: 'templates/project-debrief.md', askOnClean: true },
  };

  const fromTemplate = resolveTaskDebriefPolicy(
    {
      executionTemplate: {
        id: 'dev/t',
        sourceId: 'project:p',
        flow: 'dev',
        platforms: ['*'],
        labels: [],
        relativePath: 'dev.md',
        sha256: 'a'.repeat(64),
        postRunDebrief: true,
        debriefPromptFile: 'templates/template-debrief.md',
        debriefAskOnClean: false,
      },
    },
    baseProject,
  );
  assert.equal(fromTemplate.askOnClean, false);
  assert.equal(fromTemplate.promptOverride?.source, 'template');
  assert.equal(fromTemplate.promptOverride?.filePath, 'templates/template-debrief.md');

  const fromProject = resolveTaskDebriefPolicy(
    {
      executionTemplate: {
        id: 'dev/t',
        sourceId: 'project:p',
        flow: 'dev',
        platforms: ['*'],
        labels: [],
        relativePath: 'dev.md',
        sha256: 'a'.repeat(64),
        postRunDebrief: true,
      },
    },
    baseProject,
  );
  assert.equal(fromProject.askOnClean, true);
  assert.equal(fromProject.promptOverride?.source, 'project');
  assert.equal(fromProject.promptOverride?.filePath, 'templates/project-debrief.md');

  const fromConvention = resolveTaskDebriefPolicy(
    {
      executionTemplate: {
        id: 'dev/t',
        sourceId: 'project:p',
        flow: 'dev',
        platforms: ['*'],
        labels: [],
        relativePath: 'dev.md',
        sha256: 'a'.repeat(64),
        postRunDebrief: true,
      },
    },
    { projectConfig: path.join(projectDir, 'project.json') },
  );
  assert.equal(fromConvention.askOnClean, false);
  assert.equal(fromConvention.promptOverride?.source, 'project');
  assert.equal(fromConvention.promptOverride?.filePath, 'templates/debrief.md');

  assert.throws(
    () =>
      resolveTaskDebriefPolicy(
        {
          executionTemplate: {
            id: 'dev/t',
            sourceId: 'project:p',
            flow: 'dev',
            platforms: ['*'],
            labels: [],
            relativePath: 'dev.md',
            sha256: 'a'.repeat(64),
            postRunDebrief: true,
            debriefPromptFile: 'templates/template-debrief.md',
          },
        },
        null,
      ),
    /requires a configured project directory/,
  );
});

test('clean run settles as no-observations without calling provider when ask_on_clean is unset or false', async () => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'clean-off-'));
  const { bundleRef } = await seedCleanRun({
    id: 'run-clean-off',
    projectDir,
    debriefConfig: { askOnClean: false },
  });

  await prepareDebriefForAcceptedResult(currentRun);
  assert.equal(currentRun.taskDebrief?.status, 'prepared');
  continueTaskDebriefAfterRelease(currentRun.id);
  const settled = await waitForSettled();

  assert.equal(settled.outcome, 'no-observations');
  assert.equal(llmCalls.length, 0);
  const sidecar = readTaskDebriefSidecar(currentRun, bundleRef);
  assert.ok(sidecar);
  assert.equal(sidecar.record.outcome.status, 'no-observations');
  assert.equal(sidecar.record.prompt.sha256, TASK_DEBRIEF_PROMPT.sha256);
});

test('clean run asks worker debrief with custom .md prompt when ask_on_clean is true', async () => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'clean-on-'));
  mkdirSync(path.join(projectDir, 'templates'), { recursive: true });
  const customPrompt =
    '# Clean-Run Friction Debrief\nEven on clean runs, share friction and concrete workflow improvements.\n';
  writeFileSync(path.join(projectDir, 'templates/debrief-custom.md'), customPrompt, 'utf8');
  const expectedSha = createHash('sha256').update(customPrompt).digest('hex');

  const { bundleRef } = await seedCleanRun({
    id: 'run-clean-on',
    projectDir,
    debriefConfig: { promptFile: 'templates/debrief-custom.md', askOnClean: true },
  });

  llmResponder = (userPrompt) => {
    const quoted = JSON.parse(
      userPrompt
        .split('\nQuoted evidence (JSON):\n')[1]!
        .split('\n\nThe reply is rejected unless')[0]!,
    ) as { requestId: string };
    return JSON.stringify({
      requestId: quoted.requestId,
      answers: [],
      friction: 'Schema lookup required inspecting two files.',
      workflowCandidates: [
        {
          observationIds: [],
          lesson: 'Link project.schema.json beside slot-config tests.',
          instruction: 'Add a short pointer in the dev checklist.',
          measure: 'Faster schema edits on config tickets.',
        },
      ],
    });
  };

  await prepareDebriefForAcceptedResult(currentRun);
  assert.equal(currentRun.taskDebrief?.status, 'prepared');
  assert.equal(currentRun.taskDebrief.frozenPolicy?.askOnClean, true);
  assert.equal(currentRun.taskDebrief.frozenPolicy?.prompt?.sha256, expectedSha);

  // Mutate live config and remove the prompt file after acceptance; frozen policy must preserve settlement and curation.
  rmSync(path.join(projectDir, 'templates/debrief-custom.md'));
  currentProjectVars = {
    ...currentProjectVars!,
    debrief: { promptFile: 'templates/different.md', askOnClean: false },
  };

  continueTaskDebriefAfterRelease(currentRun.id);
  const settled = await waitForSettled();

  assert.equal(settled.outcome, 'answered');
  assert.equal(llmCalls.length, 1);
  assert.ok(llmCalls[0]!.userPrompt.startsWith(customPrompt));

  const sidecar = readTaskDebriefSidecar(currentRun, bundleRef);
  assert.ok(sidecar);
  const verified: TaskDebrief = validateTaskDebrief(sidecar.record, undefined, {
    allowUnboundCustomPrompt: true,
  });
  assert.equal(verified.outcome.status, 'answered');
  assert.equal(verified.prompt.sha256, expectedSha);
  assert.equal(verified.prompt.source, 'project');
  assert.equal(verified.prompt.path, 'templates/debrief-custom.md');
  assert.equal(verified.friction, 'Schema lookup required inspecting two files.');
  assert.equal(verified.workflowCandidates.length, 1);
  assert.ok(broadcasts.length >= 1);

  // Curation re-validation reuses the frozen prompt bytes and succeeds even though the live file was deleted.
  const curated = await currentTaskDebriefForCuration(currentRun);
  assert.ok(curated);
  assert.equal(curated.prompt.sha256, expectedSha);
});

test('template debriefAskOnClean=false overrides project ask_on_clean=true', async () => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'clean-override-false-'));
  await seedCleanRun({
    id: 'run-clean-override-false',
    projectDir,
    debriefConfig: { askOnClean: true },
    template: { debriefAskOnClean: false },
  });

  await prepareDebriefForAcceptedResult(currentRun);
  continueTaskDebriefAfterRelease(currentRun.id);
  const settled = await waitForSettled();

  assert.equal(settled.outcome, 'no-observations');
  assert.equal(llmCalls.length, 0);
});

test('UTF-8 BOM custom prompt preserves raw file digest through frozen settlement after deletion', async () => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'clean-bom-'));
  mkdirSync(path.join(projectDir, 'templates'), { recursive: true });
  const bomBytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('# BOM Gateway Debrief\r\nShare clean-run improvements.\r\n', 'utf8'),
  ]);
  const bomPath = path.join(projectDir, 'templates/debrief-bom.md');
  writeFileSync(bomPath, bomBytes);
  const expectedSha = createHash('sha256').update(bomBytes).digest('hex');

  const { bundleRef } = await seedCleanRun({
    id: 'run-clean-bom',
    projectDir,
    debriefConfig: { promptFile: 'templates/debrief-bom.md', askOnClean: true },
  });

  llmResponder = (userPrompt) => {
    const quoted = JSON.parse(
      userPrompt
        .split('\nQuoted evidence (JSON):\n')[1]!
        .split('\n\nThe reply is rejected unless')[0]!,
    ) as { requestId: string };
    return JSON.stringify({
      requestId: quoted.requestId,
      answers: [],
      friction: 'BOM prompt settled cleanly.',
      workflowCandidates: [
        {
          observationIds: [],
          lesson: 'Preserve BOM bytes in frozen debrief prompts.',
          instruction: 'Decode UTF-8 overrides with ignoreBOM: true.',
          measure: 'Frozen digest matches raw file SHA-256.',
        },
      ],
    });
  };

  await prepareDebriefForAcceptedResult(currentRun);
  assert.equal(currentRun.taskDebrief?.status, 'prepared');
  assert.equal(currentRun.taskDebrief.frozenPolicy?.prompt?.sha256, expectedSha);

  // Delete the live BOM prompt file before post-release settlement and curation revalidation.
  rmSync(bomPath);
  continueTaskDebriefAfterRelease(currentRun.id);
  const settled = await waitForSettled();

  assert.equal(settled.outcome, 'answered');
  assert.equal(llmCalls.length, 1);
  const sidecar = readTaskDebriefSidecar(currentRun, bundleRef);
  assert.ok(sidecar);
  assert.equal(sidecar.record.prompt.sha256, expectedSha);
  const curated = await currentTaskDebriefForCuration(currentRun);
  assert.ok(curated);
  assert.equal(curated.prompt.sha256, expectedSha);
});

test('legacy journals without frozenPolicy replay with legacy defaults under changed project config', async () => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'legacy-journal-'));
  mkdirSync(path.join(projectDir, 'templates'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'templates/new-override.md'),
    '# New Project Override\nAdded after the legacy journal was prepared.\n',
    'utf8',
  );

  // Seed a clean run prepared under the legacy default prompt with no frozenPolicy field.
  const { bundleRef } = await seedCleanRun({
    id: 'run-legacy-prepared',
    projectDir,
  });
  await prepareDebriefForAcceptedResult(currentRun);
  assert.equal(currentRun.taskDebrief?.status, 'prepared');
  const { frozenPolicy: _stripped, ...legacyPrepared } = currentRun.taskDebrief;
  currentRun = { ...currentRun, taskDebrief: legacyPrepared };

  // Enable both a custom prompt override and ask_on_clean after the legacy journal existed.
  currentProjectVars = {
    ...currentProjectVars!,
    debrief: { promptFile: 'templates/new-override.md', askOnClean: true },
  };

  continueTaskDebriefAfterRelease(currentRun.id);
  const settled = await waitForSettled();
  assert.equal(settled.outcome, 'no-observations');
  assert.equal(llmCalls.length, 0);
  const sidecar = readTaskDebriefSidecar(currentRun, bundleRef);
  assert.ok(sidecar);
  assert.equal(sidecar.record.prompt.sha256, TASK_DEBRIEF_PROMPT.sha256);

  // Also verify a legacy settled journal with candidates revalidates for curation under the new override.
  const { bundleRef: obsBundle } = await seedCleanRun({
    id: 'run-legacy-settled',
    projectDir,
    debriefConfig: { askOnClean: true },
  });
  llmResponder = (userPrompt) => {
    const quoted = JSON.parse(
      userPrompt
        .split('\nQuoted evidence (JSON):\n')[1]!
        .split('\n\nThe reply is rejected unless')[0]!,
    ) as { requestId: string };
    return JSON.stringify({
      requestId: quoted.requestId,
      answers: [],
      workflowCandidates: [
        {
          observationIds: [],
          lesson: 'Legacy settled journal candidate.',
          instruction: 'Keep legacy default prompt verification.',
          measure: 'Curation revalidation stays green after project adds prompt_file.',
        },
      ],
    });
  };
  await prepareDebriefForAcceptedResult(currentRun);
  continueTaskDebriefAfterRelease(currentRun.id);
  const settledLegacy = await waitForSettled();
  assert.equal(settledLegacy.outcome, 'answered');
  const { frozenPolicy: _strippedSettled, ...legacySettledJournal } = settledLegacy;
  currentRun = { ...currentRun, taskDebrief: legacySettledJournal };
  currentProjectVars = {
    ...currentProjectVars!,
    debrief: { promptFile: 'templates/new-override.md', askOnClean: true },
  };
  assert.ok(readTaskDebriefSidecar(currentRun, obsBundle));
  const curated = await currentTaskDebriefForCuration(currentRun);
  assert.ok(curated);
  assert.equal(curated.prompt.sha256, TASK_DEBRIEF_PROMPT.sha256);
});

test('a debrief whose retained bundle left the store is skipped with one line and stays pending', async (t) => {
  const projectDir = mkdtempSync(path.join(tempRoot, 'missing-bundle-'));
  const { bundleRef } = await seedCleanRun({ id: 'run-missing-bundle', projectDir });
  await prepareDebriefForAcceptedResult(currentRun);
  const prepared = currentRun.taskDebrief;
  assert.equal(prepared?.status, 'prepared');
  rmSync(path.join(storeRoot, 'sha256', bundleRef.bundleDigest), { recursive: true });

  const warned = t.mock.method(console, 'warn', () => {});
  const logged = t.mock.method(console, 'log', () => {});
  const skipped = () =>
    logged.mock.calls
      .map(({ arguments: [line] }) => String(line))
      .filter((line) => line.startsWith('[debrief]'));
  resumeAcceptedTaskDebriefs();
  const deadline = Date.now() + 4_000;
  while (!skipped().length && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(skipped(), [
    '[debrief] skipped 1 whose retained bundle is no longer stored: run-miss',
  ]);
  assert.equal(warned.mock.callCount(), 0);
  assert.deepEqual(currentRun.taskDebrief, prepared, 'a restored bundle can still settle');
});

async function settleForRunner(
  id: string,
  runner: string,
  model: string,
  transcript = '',
  options: { accountLabel?: string; answer?: string; profileId?: string; hostLogin?: boolean } = {},
) {
  const projectDir = mkdtempSync(path.join(tempRoot, `${id}-`));
  const { accountLabel, answer, profileId, hostLogin } = options;
  await seedCleanRun({ id, projectDir, debriefConfig: { askOnClean: true } });
  archivedTranscript = transcript;
  currentRun = {
    ...currentRun,
    metrics: { ...currentRun.metrics, providerAccountLabel: accountLabel },
    ...(profileId
      ? { nativeProfile: { executionNodeId: 'local', runner, profileId, accountContextId: 'ctx' } }
      : {}),
    agentContexts: currentRun.agentContexts?.map((context) => ({
      ...context,
      runner,
      model,
      ...(hostLogin !== undefined && {
        nativeSession: {
          sessionId: 'native-1',
          executionNodeId: 'local',
          ownerPrincipalId: 'owner',
          leaseId: 'lease',
          commandId: 'command',
          accountLabel,
          hostLogin,
        },
      }),
    })),
  };
  llmResponder = (prompt) => {
    if (answer !== undefined) return answer;
    const requestId = /"requestId":\s*"([^"]+)"/u.exec(prompt)?.[1];
    return `\`\`\`json\n${JSON.stringify({ requestId, answers: [], workflowCandidates: [] })}\n\`\`\``;
  };
  await prepareDebriefForAcceptedResult(currentRun);
  continueTaskDebriefAfterRelease(currentRun.id);
  return waitForSettled();
}

test('a subscription Claude run is debriefed from its whole transcript through the read-only CLI', async () => {
  debriefRoute = undefined;
  const output = `${'x'.repeat(20_000)}\nEPERM: denied in the middle\n${'y'.repeat(20_000)}\nexit status 7`;
  const transcript = JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: output }],
    },
  });
  const settled = await settleForRunner('run-claude-cli', 'claude', 'claude-opus-5-6', transcript);
  assert.equal(settled.outcome, 'answered');
  assert.equal(llmCalls.length, 0);
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0]!.model, 'claude-opus-5-6');
  for (const kept of [/EPERM: denied in the middle/u, /exit status 7/u, /\[truncated \d+ chars\]/u])
    assert.match(cliCalls[0]!.prompt, kept);
});

test('a native Claude run on the ambient login is answered; one on a bound account is not', async () => {
  debriefRoute = undefined;
  const transcript = '{"type":"user","message":{"role":"user","content":"Fix it."}}';
  const settle = async (id: string, options: Parameters<typeof settleForRunner>[4]) => {
    broadcasts = [];
    return (await settleForRunner(id, 'claude', 'claude-opus-5-6', transcript, options)).outcome;
  };
  assert.equal(
    await settle('run-ambient', { accountLabel: 'ambient', hostLogin: true }),
    'answered',
  );
  assert.equal(cliCalls.length, 1);
  for (const [name, answer] of [
    ['prose', 'I could not produce JSON.'],
    ['foreign', '{"requestId":"other","answers":[],"workflowCandidates":[]}'],
  ] as const) {
    const outcome = await settle(`run-malformed-${name}`, {
      accountLabel: 'ambient',
      hostLogin: true,
      answer,
    });
    assert.match(outcome ?? '', /^(?:failed|invalid)$/u, name);
  }
  assert.equal(cliCalls.length, 3, 'a malformed answer is not asked for again');
  assert.equal(await settle('run-bound', { accountLabel: 'work-seat' }), 'unsupported');
  assert.equal(await settle('run-profile', { profileId: 'work-seat' }), 'unsupported');
  for (const hostLogin of [false, undefined])
    assert.equal(
      await settle(`run-named-ambient-${hostLogin}`, { accountLabel: 'ambient', hostLogin }),
      'unsupported',
    );
  assert.equal(cliCalls.length, 3);
});

test('an API route without authorization stays unsupported and never switches account', async () => {
  apiAuthorized = false;
  const codex = await settleForRunner('run-codex-unauthorized', 'codex', 'gpt-5-codex');
  assert.equal(codex.outcome, 'unsupported');
  broadcasts = [];
  debriefRoute = { provider: 'anthropic', model: 'claude-opus-5-6' };
  const pi = await settleForRunner('run-pi-unauthorized', 'pi', 'claude-opus-5-6');
  assert.equal(pi.outcome, 'unsupported');
  assert.equal(cliCalls.length + llmCalls.length, 0);
});
