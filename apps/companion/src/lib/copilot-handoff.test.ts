import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isFleetMachineUnhealthy,
  type MachineHealth,
  type PendingDecision,
  type SlotStatus,
} from '@farmslot/protocol';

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
  MAX_COMPANION_COPILOT_DRAFT_LENGTH,
  peekCompanionCopilotDraft,
  pruneCompanionCopilotDraftsForAuthority,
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

test('sanitizeCompanionDraftText redacts quoted JSON credentials, adjacent assignments, and unquoted punctuation', () => {
  const raw = [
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
    'Bearer abcdef12345678',
  ].join(' ');
  const sanitized = sanitizeCompanionDraftText(raw);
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
  assert.doesNotMatch(sanitized, /abcdef12345678/);
  assert.match(sanitized, /"author": "alice"/);
  assert.match(sanitized, /trailing-ok/);
  assert.doesNotMatch(sanitized, /\[REDACTED\]\]/);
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

  assert.equal(isFleetMachineUnhealthy(sampleMachine()), false);
  assert.equal(isFleetMachineUnhealthy(unhealthy), true);
  assert.equal(isFleetMachineUnhealthy(sampleMachine({ online: false })), true);

  const draft = buildCompanionMachineCopilotDraft(unhealthy);
  assert.match(draft, /mini/);
  assert.match(draft, /headroom: yellow/);
  assert.match(draft, /@openai\/codex/);
  assert.match(draft, /TCP: warning: 9000 conns/);
  assert.doesNotMatch(draft, /raw-secret-value/);
  assert.ok(draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
});

test('copilotHandoffRoute passes only an opaque workspace- and authority-scoped handoffId, never raw draft text', () => {
  clearCompanionCopilotDrafts();
  const wsA = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-a',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-a',
    authorityEpoch: 1,
  });
  const wsANextEpoch = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-a',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-a',
    authorityEpoch: 2,
  });
  const wsB = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-b',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-b',
    authorityEpoch: 1,
  });

  const longText = `Inspect ghp_1234567890abcdef1234567890 ${'a'.repeat(900)}`;
  const route = copilotHandoffRoute(longText, wsA);
  assert.equal(route.pathname, '/(tabs)/copilot');
  assert.deepEqual(Object.keys(route.params), ['handoffId']);
  assert.match(route.params.handoffId, /^ch-/);
  assert.doesNotMatch(JSON.stringify(route), /Inspect/);

  // Different workspace or newer authority epoch cannot peek or consume.
  assert.equal(peekCompanionCopilotDraft(route.params.handoffId, wsB), undefined);
  assert.equal(peekCompanionCopilotDraft(route.params.handoffId, wsANextEpoch), undefined);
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

test('pruneCompanionCopilotDraftsForAuthority preserves pre-mount handoffs for current epoch and drops prior-epoch handoffs', () => {
  clearCompanionCopilotDrafts();
  const epoch1Key = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-a',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-a',
    authorityEpoch: 1,
  });
  const epoch2Key = companionCopilotWorkspaceKey({
    activeProfileId: 'prof-a',
    gatewayUrl: 'https://gw.example',
    principalId: 'user-a',
    authorityEpoch: 2,
  });

  const staleId = queueCompanionCopilotDraft(epoch1Key, 'Stale epoch-1 handoff');
  const freshId = queueCompanionCopilotDraft(epoch2Key, 'Fresh epoch-2 handoff before mount');

  // Initial mount at authorityEpoch=2 prunes epoch-1 while preserving epoch-2 for consumption.
  pruneCompanionCopilotDraftsForAuthority(2);
  assert.equal(peekCompanionCopilotDraft(staleId, epoch1Key), undefined);
  assert.equal(
    consumeCompanionCopilotDraft(freshId, epoch2Key),
    'Fresh epoch-2 handoff before mount',
  );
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
