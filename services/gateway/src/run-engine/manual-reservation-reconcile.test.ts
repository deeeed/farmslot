import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { NativeSessionInfo, Principal } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import type { SlotManualReservationDeps } from '../methods/slot/manual-reservation.js';

const stateDirectory = await mkdtemp(path.join(os.tmpdir(), 'manual-reservation-reconcile-'));
for (const dir of ['scripts', 'services/gateway', 'pool', 'projects', 'runs', 'home']) {
  await mkdir(path.join(stateDirectory, dir), { recursive: true });
}
await Promise.all([
  writeFile(path.join(stateDirectory, 'CLAUDE.md'), '# test root\n'),
  writeFile(path.join(stateDirectory, 'scripts', 'dev.sh'), 'exit 1\n'),
  writeFile(path.join(stateDirectory, 'services', 'gateway', 'package.json'), '{}\n'),
]);
const statusFile = path.join(stateDirectory, 'status.json');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: stateDirectory,
  FARMSLOT_HOME: path.join(stateDirectory, 'home'),
  FARMSLOT_RUNS_DIR: path.join(stateDirectory, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: statusFile,
});

const {
  claimSlotStatusIf,
  readSlotField,
  readSlotRow,
  resetSlot,
  resetSlotIf,
  updateSlotStatusIf,
} = await import('../core/state.js');
const { slotClaimManual } = await import('../methods/slot/manual-reservation.js');
const { resetOrphanedSlot } = await import('./orphan-slot-reset.js');
const { reconcileOrphanedSlots } = await import('./recovery.js');

after(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

const ADMIN_PRINCIPAL: Principal = {
  id: 'principal-admin',
  subject: { type: 'person', displayName: 'Operator' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

function makeSlotVars(slotId = 'local-demo-1'): SlotVars {
  return {
    slotId,
    machine: 'localhost',
    host: 'localhost',
    sshUser: 'test',
    osType: 'darwin',
    claudePath: '/usr/local/bin/claude',
    codexPath: '/usr/local/bin/codex',
    opencodePath: '/usr/local/bin/opencode',
    cursorPath: '/usr/local/bin/cursor',
    grokPath: '/usr/local/bin/grok',
    dispatchCmd: 'true',
    recycleCmd: 'true',
    projectName: 'demo',
    platform: 'web',
    repo: '/tmp/demo-slot-1',
    remoteRepo: '/tmp/demo-slot-1',
    session: 'demo-1',
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    resourceVars: {},
  };
}

function makeNativeSession(id: string): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 12345,
    runner: 'claude',
    nativeSessionId: `native-${id}`,
    ownerPrincipalId: ADMIN_PRINCIPAL.id,
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/tmp/demo-slot-1',
    executable: '/usr/local/bin/claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
}

async function seedSlots(slots: Array<Record<string, unknown>>): Promise<void> {
  await writeFile(
    statusFile,
    JSON.stringify({ checked_at: '2026-12-18T09:00:00.000Z', slots }, null, 2) + '\n',
  );
}

type OrphanDeps = Parameters<typeof reconcileOrphanedSlots>[0];

function realStoreOrphanDeps(slotIds: readonly string[]): OrphanDeps {
  return {
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: await Promise.all(
        slotIds.map(async (slot) => {
          const row = await readSlotRow(slot);
          return {
            slot,
            lifecycle: String(row?.lifecycle ?? 'ready'),
            phase: (row?.phase as string | null | undefined) ?? null,
            currentRunId: (row?.current_run_id as string | null | undefined) ?? null,
            cleanupRunId: (row?.cleanup_run_id as string | null | undefined) ?? null,
            slotEpoch: Number(row?.slot_epoch) || 0,
          };
        }),
      ),
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotRow,
    readSlotField,
    getRun: () => undefined,
    updateRun: () => assert.fail('unexpected run update'),
    resetSlot,
    resetSlotIf,
    updateSlotStatusIf,
    broadcast: () => {},
    retryOccupiedRunSlot: async () => assert.fail('unexpected occupied hold retry'),
    resumeInterruptedRecovery: () => assert.fail('unexpected recovery resume'),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

test('reconcileOrphanedSlots preserves active manual_reservation claimed via slot.claimManual', async () => {
  await seedSlots([
    {
      slot: 'local-demo-1',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
      current_run_id: null,
      manual_reservation: null,
    },
  ]);

  const claimDeps: Partial<SlotManualReservationDeps> = {
    loadSlotVars: async () => makeSlotVars('local-demo-1'),
    loadFleetStatus: async () => ({
      checkedAt: '2026-12-18T09:00:00.000Z',
      slots: [],
      summary: {
        total: 0,
        ready: 0,
        busy: 0,
        held: 0,
        manual: 0,
        disabled: 0,
        blocked: 0,
        warmCount: 0,
      },
    }),
    loadProjectConfig: async () => null,
    readSlotRow,
    claimSlotStatusIf,
    updateSlotStatusIf,
    createNativeSession: async () => ({ session: makeNativeSession('sess-manual-251') }),
    closeNativeSession: async () => {},
    now: () => '2026-12-18T09:05:00.000Z',
    randomToken: () => 'tok-251',
  };

  const claimed = await slotClaimManual(
    { slotId: 'local-demo-1' },
    ADMIN_PRINCIPAL,
    () => {},
    claimDeps,
  );
  const before = await readSlotRow('local-demo-1');
  assert.equal(before?.lifecycle, 'held');
  assert.equal(before?.phase, null);
  assert.equal(before?.current_run_id, null);
  assert.deepEqual(before?.manual_reservation, claimed.reservation);

  const logs = await captureLogs(() =>
    reconcileOrphanedSlots(realStoreOrphanDeps(['local-demo-1'])),
  );

  const afterRow = await readSlotRow('local-demo-1');
  assert.equal(afterRow?.lifecycle, 'held', 'active manual reservation must stay held');
  assert.equal(afterRow?.phase, null);
  assert.deepEqual(
    afterRow?.manual_reservation,
    claimed.reservation,
    'active manual_reservation payload must be preserved',
  );
  assert.ok(
    logs.some((line) => line.includes('local-demo-1') && line.includes('sess-manual-251')),
    `expected preservation log mentioning slot and session id, got: ${JSON.stringify(logs)}`,
  );
  assert.ok(
    !logs.some((line) => line.includes('orphaned local-demo-1')),
    `must not log orphan reset for active manual reservation, got: ${JSON.stringify(logs)}`,
  );
});

test('reconcileOrphanedSlots reclaims held/null slots when manual_reservation is cleared or malformed', async () => {
  await seedSlots([
    {
      slot: 'local-demo-cleared',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'held',
      phase: null,
      agent: 'idle',
      current_run_id: null,
      manual_reservation: null,
    },
    {
      slot: 'local-demo-invalid',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'held',
      phase: null,
      agent: 'idle',
      current_run_id: null,
      // Missing sessionId/claimedAt: not an active manual reservation per manualReservationFromRow.
      manual_reservation: { sessionId: '   ', executionNodeId: 'local', claimedAt: '' },
    },
  ]);

  const logs = await captureLogs(() =>
    reconcileOrphanedSlots(realStoreOrphanDeps(['local-demo-cleared', 'local-demo-invalid'])),
  );

  for (const slotId of ['local-demo-cleared', 'local-demo-invalid']) {
    const afterRow = await readSlotRow(slotId);
    assert.equal(
      afterRow?.lifecycle,
      'ready',
      `${slotId} without active manual reservation should reset`,
    );
    assert.equal(afterRow?.phase, null);
    assert.equal(afterRow?.manual_reservation, null);
    assert.ok(
      logs.some((line) => line.includes(`orphaned ${slotId}`)),
      `expected orphan reset log for ${slotId}, got: ${JSON.stringify(logs)}`,
    );
  }
});

test('resetOrphanedSlot CAS predicate refuses to wipe a concurrent active manual_reservation', async () => {
  const reservation = {
    sessionId: 'sess-race-251',
    executionNodeId: 'local',
    principalId: 'principal-admin',
    claimedAt: '2026-12-18T09:10:00.000Z',
  };
  await seedSlots([
    {
      slot: 'local-demo-race',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'held',
      phase: null,
      agent: 'idle',
      current_run_id: null,
      manual_reservation: reservation,
    },
  ]);

  const outcome = await resetOrphanedSlot(
    realStoreOrphanDeps(['local-demo-race']),
    { slot: 'local-demo-race', lifecycle: 'held', phase: null },
    null,
  );
  assert.equal(outcome, 'changed');
  const afterRow = await readSlotRow('local-demo-race');
  assert.equal(afterRow?.lifecycle, 'held');
  assert.deepEqual(afterRow?.manual_reservation, reservation);
});
