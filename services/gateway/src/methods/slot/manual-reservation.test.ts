import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type {
  NativeSessionInfo,
  Principal,
  SlotCleanupResult,
  SlotReleaseManualParams,
  SlotReleaseParams,
  SlotStatus,
} from '@farmslot/protocol';

import type { SlotVars } from '../../core/config.js';

import type { SlotManualReservationDeps } from './manual-reservation.js';

const stateDirectory = await mkdtemp(path.join(os.tmpdir(), 'slot-manual-reservation-'));
const previousStatusFile = process.env.FARMSLOT_TEST_STATUS_FILE;
const statusFile = path.join(stateDirectory, 'status.json');
process.env.FARMSLOT_TEST_STATUS_FILE = statusFile;
after(async () => {
  if (previousStatusFile === undefined) delete process.env.FARMSLOT_TEST_STATUS_FILE;
  else process.env.FARMSLOT_TEST_STATUS_FILE = previousStatusFile;
  await rm(stateDirectory, { recursive: true, force: true });
});

const { GatewayMethodError } = await import('../../core/method-error.js');
const { readSlotRow, resetSlot } = await import('../../core/state.js');
const {
  findAffinitySlot,
  isFreeSlot,
  isReplaceableWarmSlot,
  pickedSlotIneligibility,
  slotClaimBlockedByRelease,
  slotClaimBlocker,
  validateSlot,
  validateSlotForDispatch,
} = await import('../../dispatch/index.js');
const { buildRefreshSlotRow } = await import('../fleet.js');
const { slotClaimManual, slotReleaseManual } = await import('./manual-reservation.js');
const { checkWorkspaceBaselineClean } = await import('./manual-reservation-clean.js');

const ADMIN_PRINCIPAL: Principal = {
  id: 'principal-admin',
  subject: { type: 'person', displayName: 'Operator' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

function makeSlotVars(overrides: Partial<SlotVars> = {}): SlotVars {
  return {
    slotId: 'local-demo-1',
    machine: 'localhost',
    host: 'localhost',
    projectName: 'demo',
    platform: 'web',
    repo: '/tmp/demo-slot-1',
    session: 'demo-1',
    ...overrides,
  } as SlotVars;
}

function makeNativeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-manual-1',
    executionNodeId: 'local',
    runner: 'claude',
    cwd: '/tmp/demo-slot-1',
    state: 'idle',
    generation: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
    updatedAt: '2026-12-07T09:00:00.000Z',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  } as NativeSessionInfo;
}

function makeSlotStatus(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'local-demo-1',
    machine: 'local',
    platform: 'web',
    project: 'demo',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
    taskId: null,
    taskFile: null,
    currentRunId: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

async function withStatusFixture(slots: Array<Record<string, unknown>>): Promise<void> {
  await writeFile(
    statusFile,
    JSON.stringify({ checked_at: '2026-12-07T09:00:00.000Z', slots }, null, 2) + '\n',
  );
}

function baseDeps(
  overrides: Partial<SlotManualReservationDeps> = {},
): Partial<SlotManualReservationDeps> {
  return {
    loadSlotVars: async (slotId) => makeSlotVars({ slotId }),
    loadFleetStatus: async () => ({
      checkedAt: '2026-12-07T09:00:00.000Z',
      slots: [makeSlotStatus()],
      summary: {
        total: 1,
        ready: 1,
        busy: 0,
        held: 0,
        manual: 0,
        disabled: 0,
        blocked: 0,
        warmCount: 1,
      },
    }),
    loadProjectConfig: async () => null,
    createNativeSession: async (params) => ({
      session: makeNativeSession({
        id: 'sess-created-1',
        executionNodeId: String(params.executionNodeId ?? 'local'),
        runner: String(params.runner ?? 'claude'),
        cwd: String(params.cwd ?? '/tmp/demo-slot-1'),
        name: typeof params.name === 'string' ? params.name : undefined,
      }),
    }),
    closeNativeSession: async () => {},
    checkWorkingTreeClean: async () => ({ clean: true }),
    now: () => '2026-12-07T09:15:00.000Z',
    randomToken: () => 'tok-123456',
    ...overrides,
  };
}

test('slot.claimManual claims a ready slot atomically, spawns a native session, and persists manualReservation', async () => {
  await withStatusFixture([
    {
      slot: 'local-demo-1',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
      current_run_id: null,
    },
  ]);

  const observed: { row: Readonly<Record<string, unknown>> | null } = { row: null };
  let capturedCreateParams: Record<string, unknown> | undefined;

  const result = await slotClaimManual(
    { slotId: 'local-demo-1', runner: 'codex', model: 'gpt-5', note: 'investigate flake' },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps({
      createNativeSession: async (params) => {
        capturedCreateParams = params;
        // Verify the slot is ALREADY held atomically before the session finishes launching
        observed.row = await readSlotRow('local-demo-1');
        return {
          session: makeNativeSession({
            id: 'sess-atomic-42',
            executionNodeId: 'local',
            runner: 'codex',
            name: String(params.name),
          }),
        };
      },
    }),
  );

  assert.equal(observed.row?.lifecycle, 'held');
  assert.equal(
    (observed.row?.manual_reservation as Record<string, unknown>)?.sessionId,
    'pending:tok-123456',
  );
  assert.equal(capturedCreateParams?.cwd, '/tmp/demo-slot-1');
  assert.equal(capturedCreateParams?.executionNodeId, 'local');
  assert.equal(capturedCreateParams?.runner, 'codex');
  assert.equal(capturedCreateParams?.model, 'gpt-5');
  assert.equal(capturedCreateParams?.name, 'local-demo-1');

  assert.equal(result.slotId, 'local-demo-1');
  assert.equal(result.session?.id, 'sess-atomic-42');
  assert.deepEqual(result.reservation, {
    sessionId: 'sess-atomic-42',
    executionNodeId: 'local',
    principalId: 'principal-admin',
    claimedAt: '2026-12-07T09:15:00.000Z',
    note: 'investigate flake',
  });

  const persisted = await readSlotRow('local-demo-1');
  assert.equal(persisted?.lifecycle, 'held');
  assert.equal(persisted?.phase, null);
  assert.deepEqual(persisted?.manual_reservation, result.reservation);
});

test('slot.claimManual rolls back slot cleanly to ready when native session launch fails', async () => {
  await withStatusFixture([
    {
      slot: 'local-demo-1',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
      current_run_id: null,
    },
  ]);

  await assert.rejects(
    () =>
      slotClaimManual(
        { slotId: 'local-demo-1' },
        ADMIN_PRINCIPAL,
        () => {},
        baseDeps({
          createNativeSession: async () => {
            throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'runner spawn failed');
          },
        }),
      ),
    /runner spawn failed/,
  );

  const afterFailure = await readSlotRow('local-demo-1');
  assert.equal(afterFailure?.lifecycle, 'ready');
  assert.equal(afterFailure?.phase, null);
  assert.equal(afterFailure?.manual_reservation, null);
});

test('slot.claimManual rejects busy, held, disabled, working, and already-reserved slots', async () => {
  const cases: Array<{ label: string; row: Record<string, unknown>; expected: RegExp }> = [
    {
      label: 'busy slot',
      row: {
        slot: 'local-demo-1',
        enabled: true,
        lifecycle: 'busy',
        phase: 'working',
        current_run_id: 'run-1',
      },
      expected: /occupied by run run-1/i,
    },
    {
      label: 'held slot',
      row: {
        slot: 'local-demo-1',
        enabled: true,
        lifecycle: 'held',
        phase: 'ci-watch',
        current_run_id: null,
      },
      expected: /held \(ci-watch\), not ready/i,
    },
    {
      label: 'disabled slot',
      row: {
        slot: 'local-demo-1',
        enabled: false,
        lifecycle: 'disabled',
        phase: null,
      },
      expected: /disabled/i,
    },
    {
      label: 'already manually reserved slot',
      row: {
        slot: 'local-demo-1',
        enabled: true,
        lifecycle: 'held',
        phase: null,
        manual_reservation: {
          sessionId: 'sess-existing',
          executionNodeId: 'local',
          claimedAt: '2026-12-07T08:00:00.000Z',
        },
      },
      expected: /already reserved by manual session sess-existing/i,
    },
    {
      label: 'ready slot with working agent',
      row: {
        slot: 'local-demo-1',
        enabled: true,
        lifecycle: 'ready',
        phase: null,
        agent: 'working',
      },
      expected: /active working agent/i,
    },
  ];

  for (const tc of cases) {
    await withStatusFixture([tc.row]);
    let spawned = false;
    await assert.rejects(
      () =>
        slotClaimManual(
          { slotId: 'local-demo-1' },
          ADMIN_PRINCIPAL,
          () => {},
          baseDeps({
            createNativeSession: async () => {
              spawned = true;
              return { session: makeNativeSession() };
            },
          }),
        ),
      tc.expected,
      `expected rejection for ${tc.label}`,
    );
    assert.equal(spawned, false, `must not spawn session for ${tc.label}`);
  }
});

test('slot.claimManual retries with suffixed session name when default slotId name collides', async () => {
  await withStatusFixture([
    {
      slot: 'local-demo-1',
      enabled: true,
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
      current_run_id: null,
    },
  ]);

  const seenNames: string[] = [];
  const result = await slotClaimManual(
    { slotId: 'local-demo-1' },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps({
      randomToken: () => 'abcdef1234',
      createNativeSession: async (params) => {
        const name = String(params.name);
        seenNames.push(name);
        if (seenNames.length === 1) {
          throw new GatewayMethodError(
            'INVALID_PARAMS',
            `Session name "${name}" is already in use by active session other on local`,
          );
        }
        return { session: makeNativeSession({ id: 'sess-retry', name }) };
      },
    }),
  );

  assert.deepEqual(seenNames, ['local-demo-1', 'local-demo-1-abcdef']);
  assert.equal(result.reservation.sessionId, 'sess-retry');
});

test('find-slot, dispatch candidates, branch affinity, fleet refresh, and resetSlot strictly protect manual reservations', async () => {
  const reservation = {
    sessionId: 'sess-manual-99',
    executionNodeId: 'local',
    principalId: 'principal-admin',
    claimedAt: '2026-12-07T09:00:00.000Z',
    note: 'live debug',
  };
  const reservedSlot = makeSlotStatus({
    lifecycle: 'held',
    phase: null,
    branch: 'feat/proj-123',
    manualReservation: reservation,
  });
  // Even if lifecycle somehow read 'ready', manualReservation still blocks eligibility
  const staleLifecycleSlot = makeSlotStatus({
    lifecycle: 'ready',
    phase: null,
    manualReservation: reservation,
  });

  assert.equal(isFreeSlot(reservedSlot), false);
  assert.equal(isFreeSlot(staleLifecycleSlot), false);
  assert.equal(isReplaceableWarmSlot(staleLifecycleSlot, new Set(), new Set()), false);
  assert.match(validateSlot(reservedSlot) ?? '', /reserved by manual session sess-manual-99/);
  assert.match(
    validateSlotForDispatch(reservedSlot, [reservedSlot]) ?? '',
    /reserved by manual session sess-manual-99/,
  );
  assert.match(
    pickedSlotIneligibility(reservedSlot, 'demo') ?? '',
    /reserved by manual session 'sess-manual-99'/,
  );
  assert.equal(
    findAffinitySlot([reservedSlot], 'demo', 'PROJ-123'),
    null,
    'branch affinity must not steal a manually reserved held slot',
  );

  const rawRow = {
    slot: 'local-demo-1',
    lifecycle: 'held' as const,
    phase: null,
    manual_reservation: reservation,
  };
  assert.equal(slotClaimBlockedByRelease(rawRow), 'occupied');
  const blocker = slotClaimBlocker(rawRow, 'run-incoming', () => undefined);
  assert.equal(blocker?.kind, 'occupied');
  assert.match(blocker?.detail ?? '', /sess-manual-99/);

  // fleet.refresh rebuild preserves manual_reservation and keeps lifecycle='held'
  const refreshed = buildRefreshSlotRow(
    {
      slot: 'local-demo-1',
      machine: 'localhost',
      platform: 'web',
      project: 'demo',
      ssh: 'LOCAL',
      dev: '-',
      devserver: 'OK',
      device: '-',
      cdp: '-',
      fixtures: 'OK',
      branch: 'main',
      agent: 'idle',
      enabled: true,
      mode: 'dispatch',
      dispatchable: true,
    },
    {
      lifecycle: 'held',
      phase: null,
      manual_reservation: reservation,
    },
  ) as Record<string, unknown>;
  assert.equal(refreshed.lifecycle, 'held');
  assert.equal(refreshed.phase, null);
  assert.deepEqual(refreshed.manual_reservation, reservation);

  // fleet.refresh during an active delegated release must NOT clobber phase='releasing'
  const refreshedWhileReleasing = buildRefreshSlotRow(
    {
      slot: 'local-demo-1',
      machine: 'localhost',
      platform: 'web',
      project: 'demo',
      ssh: 'LOCAL',
      dev: '-',
      devserver: 'OK',
      device: '-',
      cdp: '-',
      fixtures: 'OK',
      branch: 'main',
      agent: 'idle',
      enabled: true,
      mode: 'dispatch',
      dispatchable: true,
    },
    {
      lifecycle: 'busy',
      phase: 'releasing',
      releasing_since: '2026-12-07T09:10:00.000Z',
      manual_reservation: reservation,
    },
  ) as Record<string, unknown>;
  assert.equal(refreshedWhileReleasing.lifecycle, 'busy');
  assert.equal(refreshedWhileReleasing.phase, 'releasing');
  assert.deepEqual(refreshedWhileReleasing.manual_reservation, reservation);

  // Stray resetSlot does not wipe manual_reservation
  await withStatusFixture([rawRow]);
  await resetSlot('local-demo-1');
  const afterReset = await readSlotRow('local-demo-1');
  assert.equal(afterReset?.lifecycle, 'held');
  assert.deepEqual(afterReset?.manual_reservation, reservation);
});

test('slot.releaseManual returns a clean slot to ready, refuses mismatched expectedSessionId, and refuses dirty trees unless delegated', async () => {
  const reservation = {
    sessionId: 'sess-owner-1',
    executionNodeId: 'local',
    principalId: 'principal-admin',
    claimedAt: '2026-12-07T09:00:00.000Z',
  };
  await withStatusFixture([
    {
      slot: 'local-demo-1',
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

  // 1. Mismatched expectedSessionId refused without mutating state
  const mismatch = await slotReleaseManual(
    { slotId: 'local-demo-1', expectedSessionId: 'sess-other' },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps(),
  );
  assert.equal(mismatch.released, false);
  assert.match(mismatch.reason ?? '', /sess-owner-1.*sess-other/);
  assert.equal((await readSlotRow('local-demo-1'))?.lifecycle, 'held');

  // 2a. Another principal cannot release while another principal owns the linked session
  const otherPrincipal: Principal = {
    id: 'principal-other',
    subject: { type: 'person', displayName: 'Other Operator' },
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
  let closeCalledByOther = false;
  const wrongPrincipal = await slotReleaseManual(
    { slotId: 'local-demo-1', expectedSessionId: 'sess-owner-1' },
    otherPrincipal,
    () => {},
    baseDeps({
      closeNativeSession: async () => {
        closeCalledByOther = true;
        throw new GatewayMethodError('NOT_FOUND', 'Native session not found for this principal');
      },
    }),
  );
  assert.equal(wrongPrincipal.released, false);
  assert.equal(closeCalledByOther, false);
  assert.match(wrongPrincipal.reason ?? '', /owned by principal principal-admin/);
  assert.equal((await readSlotRow('local-demo-1'))?.lifecycle, 'held');

  // 2b. If closing the live linked session fails, release is refused without mutating slot state
  let releaseCalledOnCloseFail = false;
  const closeFailed = await slotReleaseManual(
    { slotId: 'local-demo-1', expectedSessionId: 'sess-owner-1' },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps({
      closeNativeSession: async () => {
        throw new Error('node unreachable');
      },
      releaseSlot: async () => {
        releaseCalledOnCloseFail = true;
        return { released: true };
      },
    }),
  );
  assert.equal(closeFailed.released, false);
  assert.match(closeFailed.reason ?? '', /Could not close linked manual session.*node unreachable/);
  assert.equal(releaseCalledOnCloseFail, false);
  assert.equal((await readSlotRow('local-demo-1'))?.lifecycle, 'held');

  // 3. Dirty working tree refused safely with dirty metadata (after closing session)
  const closedOnDirty: string[] = [];
  const dirty = await slotReleaseManual(
    { slotId: 'local-demo-1', expectedSessionId: 'sess-owner-1' },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps({
      closeNativeSession: async (p) => {
        closedOnDirty.push(p.sessionId);
      },
      checkWorkingTreeClean: async () => ({ clean: false, detail: '1 uncommitted file: M a.ts' }),
    }),
  );
  assert.deepEqual(closedOnDirty, ['sess-owner-1']);
  assert.equal(dirty.released, false);
  assert.equal(dirty.dirty, true);
  assert.match(dirty.dirtyDetail ?? '', /a\.ts/);
  assert.equal((await readSlotRow('local-demo-1'))?.lifecycle, 'held');

  // 4. Delegation to slot.release closes linked session first and passes typed options
  const delegatedEvents: string[] = [];
  let delegatedParams: SlotReleaseParams | undefined;
  const delegated = await slotReleaseManual(
    {
      slotId: 'local-demo-1',
      expectedSessionId: 'sess-owner-1',
      delegateRelease: true,
      keepWork: true,
    },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps({
      closeNativeSession: async (p) => {
        delegatedEvents.push(`close:${p.sessionId}`);
      },
      releaseSlot: async (p) => {
        delegatedEvents.push(`release:${p.slotId}`);
        delegatedParams = p;
        return { released: true };
      },
    }),
  );
  assert.equal(delegated.released, true);
  assert.deepEqual(delegatedEvents, ['close:sess-owner-1', 'release:local-demo-1']);
  assert.equal(delegatedParams?.slotId, 'local-demo-1');
  assert.equal(delegatedParams?.keepWork, true);

  // 5. Clean release succeeds for the owning principal when session returns NOT_FOUND, returning slot to ready
  const released = await slotReleaseManual(
    { slotId: 'local-demo-1', expectedSessionId: 'sess-owner-1' },
    ADMIN_PRINCIPAL,
    () => {},
    baseDeps({
      closeNativeSession: async () => {
        throw new GatewayMethodError('NOT_FOUND', 'Native session not found for this principal');
      },
      checkWorkingTreeClean: async () => ({ clean: true }),
    }),
  );
  assert.equal(released.released, true);
  const afterRelease = await readSlotRow('local-demo-1');
  assert.equal(afterRelease?.lifecycle, 'ready');
  assert.equal(afterRelease?.phase, null);
  assert.equal(afterRelease?.manual_reservation, null);
});

test('slot.releaseManual with forceReset stops slot resources before the reset and keeps the slot held when one survives', async () => {
  await withStatusFixture([
    {
      slot: 'local-demo-1',
      machine: 'localhost',
      project: 'demo',
      enabled: true,
      lifecycle: 'held',
      phase: null,
      agent: 'idle',
      current_run_id: null,
      manual_reservation: {
        sessionId: 'sess-owner-1',
        executionNodeId: 'local',
        principalId: 'principal-admin',
        claimedAt: '2026-12-07T09:00:00.000Z',
      },
    },
  ]);
  const events: string[] = [];
  let stopped: Partial<SlotCleanupResult> = {};
  const release = (params: Partial<SlotReleaseManualParams>) => {
    events.length = 0;
    return slotReleaseManual(
      { slotId: 'local-demo-1', expectedSessionId: 'sess-owner-1', ...params },
      ADMIN_PRINCIPAL,
      () => {},
      baseDeps({
        closeNativeSession: async () => void events.push('close'),
        cleanupSlot: async ({ slotId }) => {
          // Dispatch must not be able to take the slot while its resources stop.
          assert.equal((await readSlotRow(slotId))?.lifecycle, 'held');
          events.push('cleanup');
          return { ok: true, cleaned: [], skipped: [], ...stopped };
        },
        releaseSlot: async () => {
          events.push('release');
          return { released: true };
        },
      }),
    );
  };

  assert.equal((await release({ forceReset: true })).released, true);
  assert.deepEqual(events, ['close', 'cleanup', 'release']);

  // Already-stopped resources are skipped too, but nothing is left running.
  stopped = { skipped: ['ios-sim'], skippedReason: { 'ios-sim': 'already stopped' } };
  assert.equal((await release({ forceReset: true })).released, true);

  stopped = {
    skipped: ['dev-server'],
    skippedReason: { 'dev-server': 'timeout after 15000ms' },
    notStopped: ['dev-server'],
  };
  const refused = await release({ forceReset: true });
  assert.equal(refused.released, false);
  assert.match(refused.reason ?? '', /dev-server: timeout after 15000ms/);
  assert.deepEqual(events, ['close', 'cleanup']);
  assert.equal((await readSlotRow('local-demo-1'))?.lifecycle, 'held');

  // Parking and a warm reset keep the resources.
  for (const params of [{ keepWork: true }, { forceReset: true, keepWarm: true }]) {
    assert.equal((await release(params)).released, true);
    assert.deepEqual(events, ['close', 'release']);
  }
});

test('checkWorkspaceBaselineClean rejects feature branches and unpushed ahead commits using shell-quoted paths', async () => {
  const seenCommands: string[] = [];
  const vars = makeSlotVars({ repo: "/tmp/slot with $quote's" });

  // 1. Non-baseline feature branch refused even when working tree is clean
  const onFeatureBranch = await checkWorkspaceBaselineClean(
    vars,
    {},
    {
      loadProjectConfig: async () => null,
      execOnSlot: async (_vars, cmd) => {
        seenCommands.push(cmd);
        if (cmd.includes('status --porcelain')) return { stdout: '', stderr: '', exitCode: 0 };
        if (cmd.includes('rev-parse --abbrev-ref HEAD'))
          return { stdout: 'feat/manual-work\n', stderr: '', exitCode: 0 };
        return { stdout: '0\n', stderr: '', exitCode: 0 };
      },
    },
  );
  assert.equal(onFeatureBranch.clean, false);
  assert.match(onFeatureBranch.detail ?? '', /feat\/manual-work/);
  assert.ok(
    seenCommands[0]?.includes(`'/tmp/slot with $quote'\\''s'`),
    `expected POSIX single-quoted repo path, got: ${seenCommands[0]}`,
  );
  assert.match(seenCommands[0] ?? '', /^git --no-optional-locks -C .* status --porcelain$/);

  // 2. Clean on main but ahead of origin/main refused
  const aheadOnMain = await checkWorkspaceBaselineClean(
    vars,
    {},
    {
      loadProjectConfig: async () => null,
      execOnSlot: async (_vars, cmd) => {
        if (cmd.includes('status --porcelain')) return { stdout: '', stderr: '', exitCode: 0 };
        if (cmd.includes('rev-parse --abbrev-ref HEAD'))
          return { stdout: 'main\n', stderr: '', exitCode: 0 };
        if (cmd.includes('rev-list --count')) return { stdout: '2\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
  );
  assert.equal(aheadOnMain.clean, false);
  assert.match(aheadOnMain.detail ?? '', /2 unpushed commits ahead of origin\/main/);

  // 3. Clean on main with 0 commits ahead passes
  const clean = await checkWorkspaceBaselineClean(
    vars,
    {},
    {
      loadProjectConfig: async () => null,
      execOnSlot: async (_vars, cmd) => {
        if (cmd.includes('status --porcelain')) return { stdout: '', stderr: '', exitCode: 0 };
        if (cmd.includes('rev-parse --abbrev-ref HEAD'))
          return { stdout: 'main\n', stderr: '', exitCode: 0 };
        if (cmd.includes('rev-list --count')) return { stdout: '0\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
  );
  assert.equal(clean.clean, true);
});
