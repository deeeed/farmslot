import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DISK_GB,
  type MachineHealth,
  type PendingDecision,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  buildDecisionCopilotPrompt,
  buildMachineCopilotPrompt,
  buildSlotCopilotPrompt,
  collectSlotFailingHealthChecks,
  type CopilotPanelHost,
  type CopilotPromptRequestDetail,
  deliverCopilotPromptToPanel,
  dispatchCopilotPromptRequest,
  isMachineUnhealthy,
  isSlotUnhealthy,
  MAX_COPILOT_PROMPT_LENGTH,
  sanitizeCopilotPromptText,
} from './copilot-handoff-prompts.js';

function sampleDecision(overrides: Partial<PendingDecision> = {}): PendingDecision {
  return {
    id: 'dec-42',
    type: 'ci_ci_failed',
    slotId: 'macwork-slot-1',
    title: 'CI checks failed on PR #901',
    description: 'Raw blob with "api_key": "never-echo-raw-description"',
    context: {},
    actions: [
      { id: 'retry-ci', label: 'Retry CI', style: 'primary' },
      { id: 'abort', label: 'Abort run', style: 'danger' },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    runMeta: {
      runId: 'run-abc123',
      flowType: 'fix-bug',
      ticketOrPr: 'org/repo#901',
    },
    ...overrides,
  };
}

function sampleMachine(overrides: Partial<MachineHealth> = {}): MachineHealth {
  return {
    machine: 'macpro',
    online: true,
    headroom: 'green',
    system: {
      cpuPercent: 32,
      memoryPercent: 48,
      memoryUsedGb: 31,
      memoryTotalGb: 64,
      diskPercent: 45,
      loadAvg1: 2.1,
      loadAvg5: 1.9,
      collectedAt: '2026-12-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

function sampleSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'macpro-slot-2',
    machine: 'macpro',
    platform: 'ios',
    project: 'wallet-mobile',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
    branch: 'feat/fix-perps',
    repo: '/Users/dev/slots/slot-2',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'codex',
    model: 'gpt-6.1-sol',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

test('sanitizeCopilotPromptText redacts tokens, quoted JSON credentials, adjacent assignments, and unquoted punctuation', () => {
  const input = [
    'Authorization: Bearer supersecretvalue123456',
    'ghp_1234567890abcdef1234567890',
    'sk-ant-1234567890abcdefghij',
    'api_key=my_secret_key_value',
    'token: "another-secret"',
    '{"api_key": "raw-secret", "author": "alice"}',
    "{'password': 'p4ss'}",
    'password=abc,def]123 trailing-ok',
    'password=alpha;backup=bravo',
    'token=part1,part2]part3',
    'password=abc,api_key="adjacent-secret-1"',
    "password=abc;token='adjacent-secret-2'",
    'token=adjA&secret=adjB',
    'password=abc&api_key="adjacent-secret-3"',
    'password=abc,db-password="adjacent-secret-4"',
    "password=abc;service_api_key='adjacent-secret-5'",
    '{"db-password": "raw-db-secret", "author": "bob"}',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789',
  ].join('\n');

  const sanitized = sanitizeCopilotPromptText(input);
  assert.doesNotMatch(sanitized, /supersecretvalue123456/);
  assert.doesNotMatch(sanitized, /ghp_1234567890/);
  assert.doesNotMatch(sanitized, /sk-ant-1234567890/);
  assert.doesNotMatch(sanitized, /my_secret_key_value/);
  assert.doesNotMatch(sanitized, /another-secret/);
  assert.doesNotMatch(sanitized, /raw-secret/);
  assert.doesNotMatch(sanitized, /raw-db-secret/);
  assert.doesNotMatch(sanitized, /p4ss/);
  assert.doesNotMatch(sanitized, /abc,def|def\]123|123/);
  assert.doesNotMatch(sanitized, /alpha|backup|bravo/);
  assert.doesNotMatch(sanitized, /part1|part2|part3/);
  assert.doesNotMatch(
    sanitized,
    /adjacent-secret-1|adjacent-secret-2|adjacent-secret-3|adjacent-secret-4|adjacent-secret-5/,
  );
  assert.doesNotMatch(sanitized, /adjA|adjB/);
  assert.doesNotMatch(sanitized, /eyJhbGciOiJIUzI1NiJ9/);
  assert.match(sanitized, /"author": "alice"/);
  assert.match(sanitized, /trailing-ok/);
  assert.doesNotMatch(sanitized, /\[REDACTED\]\]/);
  assert.match(sanitized, /\[REDACTED\]/);
});

test('buildDecisionCopilotPrompt uses allowlisted fields, omits raw description blobs, and caps length', () => {
  const prompt = buildDecisionCopilotPrompt(sampleDecision());
  assert.match(prompt, /dec-42/);
  assert.match(prompt, /ci_ci_failed/);
  assert.match(prompt, /CI checks failed on PR #901/);
  assert.match(prompt, /Run ID: run-abc123/);
  assert.match(prompt, /Available actions: retry-ci, abort/);
  assert.match(prompt, /recommend which action to take/i);
  assert.doesNotMatch(prompt, /never-echo-raw-description/);
  assert.ok(prompt.length <= MAX_COPILOT_PROMPT_LENGTH);

  const withoutRun = buildDecisionCopilotPrompt(
    sampleDecision({
      runMeta: undefined,
      title: 'Fix "api_key": "raw-secret-value" ' + 'x'.repeat(2500),
    }),
  );
  assert.doesNotMatch(withoutRun, /Run ID:/);
  assert.doesNotMatch(withoutRun, /raw-secret-value/);
  assert.ok(withoutRun.length <= MAX_COPILOT_PROMPT_LENGTH);
});

test('buildMachineCopilotPrompt includes headroom, provider CLI mismatches, TCP warning, and pressure concerns', () => {
  const machine = sampleMachine({
    headroom: 'red',
    providerCliHealth: [
      {
        root: '/opt/codex',
        packageName: '@openai/codex',
        expectedVersion: '1.2.3',
        ok: false,
        status: 'version-mismatch',
        reason: 'found 1.1.0 with "api_key": "secret_cli_key"',
        checkedAt: '2026-12-01T00:00:00.000Z',
        binaries: [],
      },
      {
        root: '/opt/claude',
        packageName: '@anthropic-ai/claude-code',
        expectedVersion: '2.0.0',
        ok: true,
        status: 'verified',
        checkedAt: '2026-12-01T00:00:00.000Z',
        binaries: [],
      },
    ],
    system: {
      cpuPercent: 95,
      memoryPercent: 91,
      memoryUsedGb: 58,
      memoryTotalGb: 64,
      diskPercent: 84,
      loadAvg1: 14.2,
      loadAvg5: 11.8,
      thermalPressure: 'serious',
      tcp: {
        established: 8200,
        timeWait: 4100,
        total: 12300,
        ephemeralFirst: 49152,
        ephemeralLast: 65535,
        ephemeralCapacity: 16384,
        warningThreshold: 8000,
        criticalThreshold: 12000,
        severity: 'critical',
        topProcesses: [{ pid: 412, command: 'node', connections: 9400 }],
        collectedAt: '2026-12-01T00:00:00.000Z',
      },
      collectedAt: '2026-12-01T00:00:00.000Z',
    },
  });

  assert.equal(isMachineUnhealthy(sampleMachine()), false);
  assert.equal(isMachineUnhealthy(machine), true);
  assert.equal(isMachineUnhealthy(sampleMachine({ online: false })), true);
  assert.equal(isMachineUnhealthy(sampleMachine({ headroom: 'yellow' })), true);
  const withFreeDisk = (freeGb: number) =>
    sampleMachine({
      system: {
        ...sampleMachine().system!,
        diskFreeBytes: freeGb * DISK_GB,
        diskTotalBytes: 1000 * DISK_GB,
      },
    });
  assert.equal(isMachineUnhealthy(withFreeDisk(500)), false);
  assert.equal(isMachineUnhealthy(withFreeDisk(40)), true, 'low disk alone');
  assert.match(buildMachineCopilotPrompt(withFreeDisk(40)), /disk \w+: 40 GB free of/);
  assert.doesNotMatch(buildMachineCopilotPrompt(withFreeDisk(500)), /free of/);

  const prompt = buildMachineCopilotPrompt(machine);
  assert.match(prompt, /macpro/);
  assert.match(prompt, /headroom: red/);
  assert.match(prompt, /@openai\/codex/);
  assert.match(prompt, /version-mismatch/);
  assert.doesNotMatch(prompt, /@anthropic-ai\/claude-code/);
  assert.doesNotMatch(prompt, /secret_cli_key/);
  assert.match(prompt, /TCP warning: critical: 12300 connections/);
  assert.match(prompt, /node pid 412: 9400/);
  assert.ok(prompt.length <= MAX_COPILOT_PROMPT_LENGTH);

  const greenWithPressureConcerns = buildMachineCopilotPrompt(sampleMachine(), {
    pressureSeverity: 'warn',
    pressureConcerns: [
      '3 stale simulator processes eligible for cleanup',
      'Retained Metro bundler holding 1.4 GB RSS',
    ],
  });
  assert.match(greenWithPressureConcerns, /headroom: green/);
  assert.match(greenWithPressureConcerns, /Pressure severity: warn/);
  assert.match(
    greenWithPressureConcerns,
    /Pressure concerns: 3 stale simulator processes eligible for cleanup/,
  );
});

test('collectSlotFailingHealthChecks distinguishes active and keep-warm failures from stopped cold idle and releasing probes', () => {
  const coldIdle = sampleSlot({
    lifecycle: 'ready',
    warm: false,
    dispatchable: true,
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OFF', cdp: 'OFF', fixtures: '3/3' },
  });
  assert.equal(isSlotUnhealthy(coldIdle), false);
  assert.deepEqual(collectSlotFailingHealthChecks(coldIdle), []);

  // After idle cleanup stops a dev server, OFF + dispatchable: false on a cold slot is expected.
  const idleNonDispatchable = sampleSlot({
    lifecycle: 'ready',
    warm: false,
    dispatchable: false,
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OFF', cdp: 'OFF', fixtures: 'OK' },
  });
  assert.equal(isSlotUnhealthy(idleNonDispatchable), false);
  assert.deepEqual(collectSlotFailingHealthChecks(idleNonDispatchable), []);

  // Releasing slots (even warm ones) are shutting down, so OFF probes are expected.
  const busyReleasing = sampleSlot({
    lifecycle: 'busy',
    warm: true,
    phase: 'releasing',
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OFF', cdp: 'OFF', fixtures: 'OK' },
  });
  assert.equal(isSlotUnhealthy(busyReleasing), false);
  assert.deepEqual(collectSlotFailingHealthChecks(busyReleasing), []);

  // Keep-warm ready slots whose devserver crashed must still offer diagnosis.
  const crashedKeepWarm = sampleSlot({
    lifecycle: 'ready',
    warm: true,
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OFF', cdp: 'Wallet', fixtures: 'OK' },
  });
  assert.equal(isSlotUnhealthy(crashedKeepWarm), true);
  assert.deepEqual(collectSlotFailingHealthChecks(crashedKeepWarm), ['devserver=OFF']);

  const incompleteFixtures = sampleSlot({
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: '1/4' },
  });
  assert.equal(isSlotUnhealthy(incompleteFixtures), true);
  assert.deepEqual(collectSlotFailingHealthChecks(incompleteFixtures), ['fixtures=1/4']);

  const busyWorkingWithOff = sampleSlot({
    lifecycle: 'busy',
    warm: false,
    phase: 'working',
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OFF', cdp: 'Wallet', fixtures: 'OK' },
  });
  assert.equal(isSlotUnhealthy(busyWorkingWithOff), true);
  assert.deepEqual(collectSlotFailingHealthChecks(busyWorkingWithOff), [
    'device=sim:OFF',
    'devserver=OFF',
  ]);

  // Verify unhealthy classification stays in lockstep with collectSlotFailingHealthChecks across non-probe blockers.
  const repoBlocked = sampleSlot({ repoBlocker: 'dirty worktree' });
  assert.equal(isSlotUnhealthy(repoBlocked), true);
  assert.deepEqual(collectSlotFailingHealthChecks(repoBlocked), ['repoBlocker present']);

  const prConflicted = sampleSlot({
    prHealth: {
      pr: 77,
      conflict: true,
      ciPassed: 1,
      ciFailed: 0,
      ciPending: 0,
      ciTotal: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  assert.equal(isSlotUnhealthy(prConflicted), true);
  assert.deepEqual(collectSlotFailingHealthChecks(prConflicted), ['PR #77 merge conflict']);
});

test('buildSlotCopilotPrompt includes slot identity, repo/branch, and structured failing health checks', () => {
  const broken = sampleSlot({
    health: { ssh: 'FAIL', device: 'sim:OK', devserver: 'OK', cdp: 'FAIL', fixtures: '2/3' },
    repoBlocker: 'dirty worktree with token=ghp_abcdefghijklmnop1234',
    prHealth: {
      pr: 444,
      conflict: true,
      ciPassed: 1,
      ciFailed: 2,
      ciPending: 0,
      ciTotal: 3,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  assert.equal(isSlotUnhealthy(broken), true);

  const prompt = buildSlotCopilotPrompt(broken);
  assert.match(prompt, /macpro-slot-2/);
  assert.match(prompt, /Project: wallet-mobile/);
  assert.match(prompt, /Machine: macpro/);
  assert.match(prompt, /Repo\/Branch: \/Users\/dev\/slots\/slot-2 @ feat\/fix-perps/);
  assert.match(prompt, /ssh=FAIL/);
  assert.match(prompt, /cdp=FAIL/);
  assert.match(prompt, /fixtures=2\/3/);
  assert.match(prompt, /repoBlocker present/);
  assert.match(prompt, /PR #444 merge conflict/);
  assert.match(prompt, /PR #444 CI failed \(2\)/);
  assert.doesNotMatch(prompt, /ghp_abcdefghijklmnop1234/);
  assert.ok(prompt.length <= MAX_COPILOT_PROMPT_LENGTH);
});

test('dispatchCopilotPromptRequest defaults submit to false on bubbling composed event', () => {
  const target = new EventTarget();
  const events: Array<CustomEvent<CopilotPromptRequestDetail>> = [];
  target.addEventListener('copilot-prompt-request', (event) => {
    events.push(event as CustomEvent<CopilotPromptRequestDetail>);
  });

  const detail: CopilotPromptRequestDetail = {
    prompt: 'Diagnose pending decision dec-42',
    intent: 'diagnostic-readonly',
    sourceSurface: 'decisions',
    runId: 'run-abc123',
  };
  const ok = dispatchCopilotPromptRequest(target, detail);
  assert.equal(ok, true);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.bubbles, true);
  assert.equal(events[0]?.composed, true);
  assert.equal(events[0]?.detail.submit, false);
  assert.equal(events[0]?.detail.prompt, detail.prompt);
});

test('deliverCopilotPromptToPanel routes submit=false to ChatPanel.prepareDraft without auto-submitting', () => {
  const prepared: string[] = [];
  const submitted: string[] = [];
  const panel: CopilotPanelHost = {
    prepareDraft: (prompt) => {
      prepared.push(prompt);
    },
    submitPrompt: (prompt) => {
      submitted.push(prompt);
    },
  };

  deliverCopilotPromptToPanel(
    panel,
    { prompt: 'Draft for review', submit: false, sourceSurface: 'decisions' },
    { surfaceId: 'decisions' },
  );
  assert.deepEqual(prepared, ['Draft for review']);
  assert.equal(submitted.length, 0);

  // Explicit submit: true (or omitted) still calls submitPrompt for legacy callers.
  deliverCopilotPromptToPanel(
    panel,
    { prompt: 'Auto-submit legacy caller' },
    { surfaceId: 'run-detail' },
  );
  assert.deepEqual(submitted, ['Auto-submit legacy caller']);
  assert.deepEqual(prepared, ['Draft for review']);
});
