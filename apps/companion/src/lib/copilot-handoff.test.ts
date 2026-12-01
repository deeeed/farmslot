import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineHealth, PendingDecision, SlotStatus } from '@farmslot/protocol';

import {
  buildCompanionDecisionCopilotDraft,
  buildCompanionMachineCopilotDraft,
  buildCompanionRunCopilotDraft,
  buildFleetMachineSections,
  clearCompanionCopilotDrafts,
  companionCopilotWorkspaceKey,
  type CompanionRunCopilotInput,
  consumeCompanionCopilotDraft,
  copilotHandoffRoute,
  isCompanionMachineUnhealthy,
  MAX_COMPANION_COPILOT_DRAFT_LENGTH,
  peekCompanionCopilotDraft,
  prepareStoredDraftForHandoff,
  queueCompanionCopilotDraft,
  sanitizeCompanionDraftText,
} from './copilot-handoff';

function sampleRun(overrides: Partial<CompanionRunCopilotInput> = {}): CompanionRunCopilotInput {
  return {
    id: 'run-7788',
    flowType: 'fix-bug',
    ticketOrPr: 'org/repo#1234',
    status: 'failed',
    slotId: 'macwork-slot-1',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'validate', status: 'failed', detail: 'Metro timed out' },
    ],
    error: 'Validation failed with "api_key": "raw-secret-value"',
    summary: 'Fix crash when switching accounts',
    ...overrides,
  };
}

function sampleDecision(overrides: Partial<PendingDecision> = {}): PendingDecision {
  return {
    id: 'dec-99',
    type: 'blocked_alert',
    slotId: 'macwork-slot-2',
    title: 'Worker blocked on simulator boot',
    description: 'Simulator failed with "api_key": "top_secret_value_123"',
    context: {},
    actions: [
      { id: 'retry', label: 'Retry', style: 'primary' },
      { id: 'abort', label: 'Abort', style: 'danger' },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    runMeta: {
      runId: 'run-7788',
      flowType: 'fix-bug',
      ticketOrPr: 'org/repo#1234',
    },
    ...overrides,
  };
}

function sampleMachine(overrides: Partial<MachineHealth> = {}): MachineHealth {
  return {
    machine: 'mini',
    online: true,
    headroom: 'green',
    system: {
      cpuPercent: 25,
      memoryPercent: 40,
      memoryUsedGb: 13,
      memoryTotalGb: 32,
      diskPercent: 52,
      loadAvg1: 1.2,
      loadAvg5: 1.1,
      collectedAt: '2026-12-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

function sampleSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'mini-1',
    machine: 'mini',
    platform: 'ios',
    project: 'wallet-mobile',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
    branch: 'main',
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
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

test('sanitizeCompanionDraftText redacts quoted JSON credentials and tokens', () => {
  const raw =
    '{"api_key": "raw-secret-value", "author": "alice"} {\'password\': \'p4ss\'} Bearer abcdef12345678';
  const sanitized = sanitizeCompanionDraftText(raw);
  assert.doesNotMatch(sanitized, /raw-secret-value/);
  assert.doesNotMatch(sanitized, /p4ss/);
  assert.doesNotMatch(sanitized, /abcdef12345678/);
  assert.match(sanitized, /"author": "alice"/);
  assert.match(sanitized, /\[REDACTED\]/);
});

test('buildCompanionRunCopilotDraft uses allowlisted fields and caps at 600 chars', () => {
  const draft = buildCompanionRunCopilotDraft(sampleRun());
  assert.match(draft, /run-7788/);
  assert.match(draft, /org\/repo#1234/);
  assert.match(draft, /Failed steps: validate/);
  assert.doesNotMatch(draft, /raw-secret-value/);
  assert.ok(draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);

  const longDraft = buildCompanionRunCopilotDraft(
    sampleRun({ error: 'e'.repeat(1000), summary: 's'.repeat(1000) }),
  );
  assert.ok(longDraft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
});

test('buildCompanionDecisionCopilotDraft distinguishes pending vs resolved decisions and omits raw descriptions', () => {
  const pendingDraft = buildCompanionDecisionCopilotDraft(sampleDecision());
  assert.match(pendingDraft, /Diagnose pending decision dec-99/);
  assert.match(pendingDraft, /blocked_alert/);
  assert.match(pendingDraft, /Run: run-7788/);
  assert.match(pendingDraft, /Actions: retry, abort/);
  assert.match(pendingDraft, /recommend which action to take/i);
  assert.doesNotMatch(pendingDraft, /top_secret_value_123/);
  assert.ok(pendingDraft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);

  const resolvedDraft = buildCompanionDecisionCopilotDraft({
    ...sampleDecision(),
    resolvedAt: '2026-12-01T01:00:00.000Z',
    resolvedAction: 'retry',
  });
  assert.match(resolvedDraft, /Review resolved decision dec-99/);
  assert.match(resolvedDraft, /Resolved action: retry/);
  assert.match(resolvedDraft, /review the recorded outcome/i);
  assert.doesNotMatch(resolvedDraft, /which action to take/i);
  assert.doesNotMatch(resolvedDraft, /Actions:/);
});

test('buildCompanionMachineCopilotDraft includes headroom, provider CLI mismatch, and TCP warning', () => {
  const unhealthy = sampleMachine({
    headroom: 'yellow',
    providerCliHealth: [
      {
        root: '/usr/local',
        packageName: '@openai/codex',
        expectedVersion: '1.2.3',
        ok: false,
        status: 'version-mismatch',
        reason: 'found 1.0.0 with "api_key": "raw-secret-value"',
        checkedAt: '2026-12-01T00:00:00.000Z',
        binaries: [],
      },
    ],
    system: {
      cpuPercent: 86,
      memoryPercent: 82,
      memoryUsedGb: 26,
      memoryTotalGb: 32,
      diskPercent: 70,
      loadAvg1: 8.5,
      loadAvg5: 7.9,
      tcp: {
        established: 6500,
        timeWait: 2500,
        total: 9000,
        ephemeralFirst: 49152,
        ephemeralLast: 65535,
        ephemeralCapacity: 16384,
        warningThreshold: 8000,
        criticalThreshold: 12000,
        severity: 'warning',
        topProcesses: [{ pid: 99, command: 'node', connections: 5000 }],
        collectedAt: '2026-12-01T00:00:00.000Z',
      },
      collectedAt: '2026-12-01T00:00:00.000Z',
    },
  });

  assert.equal(isCompanionMachineUnhealthy(sampleMachine()), false);
  assert.equal(isCompanionMachineUnhealthy(unhealthy), true);
  assert.equal(isCompanionMachineUnhealthy(sampleMachine({ online: false })), true);

  const draft = buildCompanionMachineCopilotDraft(unhealthy);
  assert.match(draft, /mini/);
  assert.match(draft, /headroom: yellow/);
  assert.match(draft, /@openai\/codex/);
  assert.match(draft, /TCP: warning: 9000 conns/);
  assert.doesNotMatch(draft, /raw-secret-value/);
  assert.ok(draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
});

test('copilotHandoffRoute passes only an opaque workspace-scoped handoffId, never raw draft text', () => {
  clearCompanionCopilotDrafts();
  const wsA = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-a',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-a',
  });
  const wsB = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-b',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-b',
  });

  const longText = `Inspect ghp_1234567890abcdef1234567890 ${'a'.repeat(900)}`;
  const route = copilotHandoffRoute(longText, wsA);
  assert.equal(route.pathname, '/(tabs)/copilot');
  assert.deepEqual(Object.keys(route.params), ['handoffId']);
  assert.match(route.params.handoffId, /^ch-/);
  assert.doesNotMatch(JSON.stringify(route), /Inspect/);

  // Wrong workspace cannot peek or consume.
  assert.equal(peekCompanionCopilotDraft(route.params.handoffId, wsB), undefined);
  assert.equal(consumeCompanionCopilotDraft(route.params.handoffId, wsB), undefined);

  // Matching workspace reads sanitized, capped draft and consumes once.
  const peeked = peekCompanionCopilotDraft(route.params.handoffId, wsA);
  assert.ok(peeked);
  assert.ok(peeked.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
  assert.doesNotMatch(peeked, /ghp_1234567890/);
  assert.equal(consumeCompanionCopilotDraft(route.params.handoffId, wsA), peeked);
  assert.equal(consumeCompanionCopilotDraft(route.params.handoffId, wsA), undefined);

  const id2 = queueCompanionCopilotDraft(wsA, 'Second draft');
  assert.equal(consumeCompanionCopilotDraft(id2, wsA), 'Second draft');
});

test('prepareStoredDraftForHandoff clears empty saved draft without overwriting non-empty drafts or responses', async () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      data.set(key, value);
    },
  };

  // Empty saved draft from a previous sent message is stripped while preserving responses.
  data.set('k-empty', JSON.stringify({ draft: '', responses: ['r1'] }));
  assert.equal(await prepareStoredDraftForHandoff(storage, 'k-empty'), true);
  assert.deepEqual(JSON.parse(data.get('k-empty') ?? '{}'), { responses: ['r1'] });

  // Non-empty user draft is preserved intact.
  data.set('k-typed', JSON.stringify({ draft: 'User typed note', responses: ['r1'] }));
  assert.equal(await prepareStoredDraftForHandoff(storage, 'k-typed'), false);
  assert.deepEqual(JSON.parse(data.get('k-typed') ?? '{}'), {
    draft: 'User typed note',
    responses: ['r1'],
  });

  // Missing key is a no-op.
  assert.equal(await prepareStoredDraftForHandoff(storage, 'k-missing'), false);
});

test('buildFleetMachineSections appends slotless unhealthy machines only when unfiltered', () => {
  const slots = [sampleSlot({ slot: 'mini-1', machine: 'mini' })];
  const machines: MachineHealth[] = [
    sampleMachine({ machine: 'mini', online: true, headroom: 'green' }),
    sampleMachine({ machine: 'macpro', online: false, headroom: 'red' }),
    sampleMachine({ machine: 'macwork', online: true, headroom: 'green' }),
  ];

  const unfiltered = buildFleetMachineSections(slots, machines, false);
  assert.deepEqual(
    unfiltered.map((s) => ({ title: s.title, count: s.data.length })),
    [
      { title: 'mini', count: 1 },
      { title: 'macpro', count: 0 },
    ],
  );
  assert.equal(unfiltered[1]?.machineHealth?.online, false);

  const filtered = buildFleetMachineSections(slots, machines, true);
  assert.deepEqual(
    filtered.map((s) => s.title),
    ['mini'],
  );
});
