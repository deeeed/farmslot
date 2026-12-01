import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineHealth, PendingDecision } from '@farmslot/protocol';

import {
  buildCompanionDecisionCopilotDraft,
  buildCompanionMachineCopilotDraft,
  buildCompanionRunCopilotDraft,
  type CompanionRunCopilotInput,
  copilotHandoffRoute,
  isCompanionMachineUnhealthy,
  MAX_COMPANION_COPILOT_DRAFT_LENGTH,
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
    error: 'Validation step failed with Bearer secret_run_token_123456',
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
    description: 'Simulator failed with api_key=top_secret_value_123',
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

test('buildCompanionRunCopilotDraft builds concise sanitized draft within 600 chars', () => {
  const draft = buildCompanionRunCopilotDraft(sampleRun());
  assert.match(draft, /run-7788/);
  assert.match(draft, /org\/repo#1234/);
  assert.match(draft, /Failed steps: validate/);
  assert.doesNotMatch(draft, /secret_run_token_123456/);
  assert.ok(draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);

  const longDraft = buildCompanionRunCopilotDraft(
    sampleRun({ error: 'e'.repeat(1000), summary: 's'.repeat(1000) }),
  );
  assert.ok(longDraft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
});

test('buildCompanionDecisionCopilotDraft includes decision id, run id, actions, and strips secrets', () => {
  const draft = buildCompanionDecisionCopilotDraft(sampleDecision());
  assert.match(draft, /dec-99/);
  assert.match(draft, /blocked_alert/);
  assert.match(draft, /Run: run-7788/);
  assert.match(draft, /Actions: retry, abort/);
  assert.doesNotMatch(draft, /top_secret_value_123/);
  assert.ok(draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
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
        reason: 'found 1.0.0',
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
  assert.ok(draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
});

test('copilotHandoffRoute returns /(tabs)/copilot route with capped draft param', () => {
  const longText = `Inspect ghp_1234567890abcdef1234567890 ${'a'.repeat(900)}`;
  const route = copilotHandoffRoute(longText);
  assert.equal(route.pathname, '/(tabs)/copilot');
  assert.ok(route.params.draft.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);
  assert.doesNotMatch(route.params.draft, /ghp_1234567890/);
});
