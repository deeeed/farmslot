import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import { Methods, type Principal, type Run, type RunDecision } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { resolveAgentTarget, upsertAgentContext } from '../agents/contexts.js';
import {
  clearGatewayListenAddressForTests,
  setGatewayListenAddress,
} from '../core/listen-address.js';
import { GatewayMethodError } from '../core/method-error.js';
import { rewriteStatusFile } from '../core/state.js';
import { decisionResolve } from '../methods/decisions.js';
import { restartNativeWorkerContexts } from '../runners/native/worker-restart.js';
import {
  archiveRun,
  createRun,
  deleteRun,
  persistRunNow,
  runsDirectory,
  updateRun,
} from '../runs/store.js';

import { ownsLocalNativeProfile } from './native-owner.js';
import { standaloneWaitTargets } from './native-standalone.js';
import { assertNativeWorkerRpcAccess } from './native-worker-access.js';
import {
  assertNativeRunOwner,
  requireNativeProfileOwner,
  resolveNativeOwnerPosture,
  resolveReviewWorkspaceOwner,
} from './native-worker-owner.js';
import { runWithSessionOriginator } from './work-originator.js';

const owner: Principal = {
  id: 'native-owner-test',
  subject: { type: 'person', displayName: 'Owner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const other: Principal = {
  id: 'other-admin-test',
  subject: { type: 'service', displayName: 'Other' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const supervisor: Principal = {
  id: 'person-admin-test',
  subject: { type: 'person', displayName: 'Admin person' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

test('fresh native restart retains closed history after the slot was detached', async (t) => {
  const { params, runs } = setup(t);
  const run = runWithSessionOriginator(owner, () => createRun({ ...params, transport: 'native' }));
  runs.push(run);
  const binding = {
    sessionId: randomUUID(),
    generation: randomUUID(),
    leaseId: randomUUID(),
    commandId: randomUUID(),
    ownerPrincipalId: owner.id,
    executionNodeId: 'local',
    closedAt: new Date().toISOString(),
  };
  updateRun(run.id, {
    status: 'cancelled',
    slotId: null,
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'idle',
        slotId: 'detached-native-fixture',
        runId: run.id,
        nativeSession: binding,
      },
    ],
  });
  await restartNativeWorkerContexts(run.id, () => {});
  assert.equal(run.agentContexts?.[0]?.nativeSession, undefined);
  assert.deepEqual(run.agentContexts?.[0]?.nativeSessionHistory, [binding]);
  await restartNativeWorkerContexts(run.id, () => {});
  assert.deepEqual(run.agentContexts?.[0]?.nativeSessionHistory, [binding]);
});

test('decision-only resolution checks the resolved native run owner before effects', async (t) => {
  const { params, runs } = setup(t);
  const run = runWithSessionOriginator(owner, () => createRun({ ...params, transport: 'native' }));
  runs.push(run);
  const decision: RunDecision = {
    id: randomUUID(),
    type: 'monitor_timeout',
    title: 'Continue',
    description: 'Fixture',
    createdAt: new Date().toISOString(),
    actions: [{ id: 'continue', label: 'Continue', style: 'primary' }],
  };
  updateRun(run.id, { status: 'blocked', decisions: [decision] });
  await assert.rejects(
    runWithSessionOriginator(other, () =>
      decisionResolve({
        decisionId: decision.id,
        actionId: 'continue',
      }),
    ),
    /another principal/,
  );
  assert.equal(run.decisions[0]?.resolvedAt, undefined);
  assert.equal(run.status, 'blocked');
  // Owner reaches normal action validation; the ownership guard does not blanket-refuse.
  await assert.rejects(
    runWithSessionOriginator(owner, () =>
      decisionResolve({
        decisionId: decision.id,
        actionId: 'invalid',
      }),
    ),
    /Action not found/,
  );
  // Supervision consumes the real gate without changing native execution ownership.
  // Monitoring has no suspended engine to restart in this fixture.
  updateRun(run.id, { status: 'monitoring' });
  await runWithSessionOriginator(supervisor, () =>
    decisionResolve({ decisionId: decision.id, actionId: 'continue' }),
  );
  assert.equal(run.decisions[0]?.resolvedAction, 'continue');
  assert.ok(run.decisions[0]?.resolvedAt);
  assert.equal(run.nativeOwnerPrincipalId, owner.id);
});

function setup(t: TestContext) {
  const previous = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
  const runs: Run[] = [];
  t.after(async () => {
    for (const run of runs) {
      updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
      await deleteRun(run.id);
    }
    if (previous === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previous;
  });
  return {
    runs,
    params: {
      flowType: 'dev' as const,
      project: 'native-worker-test',
      ticketOrPr: `PROJ-${randomUUID()}`,
    },
  };
}

test('native ownership comes from the authenticated creator and survives durable/internal handoff', async (t) => {
  const { params, runs } = setup(t);
  assert.throws(() => createRun({ ...params, transport: 'native' }), /principal.*own/);
  assert.throws(
    () => runWithSessionOriginator(other, () => createRun({ ...params, transport: 'native' })),
    /principal.*own/,
  );
  const forged = { ...params, transport: 'native' as const, nativeOwnerPrincipalId: owner.id };
  assert.throws(
    () => runWithSessionOriginator(owner, () => createRun(forged)),
    /cannot be supplied/,
  );
  const run = runWithSessionOriginator(owner, () => createRun({ ...params, transport: 'native' }));
  runs.push(run);
  await persistRunNow(run, 'native ownership test');
  const stored = JSON.parse(await readFile(path.join(runsDirectory(), `${run.id}.json`), 'utf8'));
  assert.equal(stored.nativeOwnerPrincipalId, owner.id);
  assert.equal(stored.transport, 'native');
  const child = createRun({
    ...params,
    ticketOrPr: `${params.ticketOrPr}-child`,
    parentRunId: run.id,
  });
  runs.push(child);
  assert.equal(child.transport, 'native');
  assert.equal(child.nativeOwnerPrincipalId, owner.id);
  assert.throws(
    () => runWithSessionOriginator(other, () => createRun({ ...params, parentRunId: run.id })),
    /another principal/,
  );
  assert.throws(() => updateRun(run.id, { transport: 'tmux' }), /fixed for the run/);
  assert.throws(() => updateRun(run.id, { nativeOwnerPrincipalId: other.id }), /cannot be changed/);
  const terminal = { ...run, transport: 'native' as const, nativeOwnerPrincipalId: undefined };
  assert.throws(
    () => runWithSessionOriginator(owner, () => assertNativeRunOwner(terminal)),
    /no recorded profile owner/,
  );
});

test('generic native run and slot targets enforce ownership without blocking node registration or tmux runs', async (t) => {
  const { params, runs } = setup(t);
  const native = runWithSessionOriginator(owner, () =>
    createRun({ ...params, transport: 'native', slotId: 'native-owner-fixture' }),
  );
  const tmux = createRun({
    ...params,
    ticketOrPr: `${params.ticketOrPr}-tmux`,
    slotId: 'tmux-owner-fixture',
  });
  runs.push(native, tmux);
  const slotRow = (fields: Record<string, unknown>) =>
    rewriteStatusFile((current) => ({
      ...current,
      slots: [
        ...(current?.slots ?? []).filter((row) => row.slot !== native.slotId),
        { slot: native.slotId, ...fields },
      ],
    }));
  t.after(() =>
    rewriteStatusFile((current) => ({
      ...current,
      slots: (current?.slots ?? []).filter((row) => row.slot !== native.slotId),
    })),
  );
  for (const status of ['created', 'slot-finding'] as const) {
    updateRun(native.id, { status });
    await slotRow({ current_run_id: tmux.id, handoff_run_id: null });
    await runWithSessionOriginator(other, () =>
      assertNativeWorkerRpcAccess(Methods.SLOT_RELEASE, { slotId: native.slotId }),
    );
    for (const claim of [
      { current_run_id: native.id, handoff_run_id: null },
      { current_run_id: tmux.id, handoff_run_id: native.id },
    ]) {
      await slotRow(claim);
      await assert.rejects(
        runWithSessionOriginator(other, () =>
          assertNativeWorkerRpcAccess(Methods.SLOT_RELEASE, { slotId: native.slotId }),
        ),
        /another principal/,
      );
    }
  }
  assert.equal(tmux.transport, undefined);
  assert.equal(tmux.nativeOwnerPrincipalId, undefined);
  await assert.rejects(
    resolveAgentTarget(native.slotId!, { runId: native.id }),
    /Use native session controls/,
  );
  await assert.rejects(
    resolveAgentTarget(native.slotId!, { runId: native.id, target: 'fixture:0' }),
    /Use native session controls/,
  );
  const binding = {
    sessionId: randomUUID(),
    leaseId: randomUUID(),
    executionNodeId: 'local',
    ownerPrincipalId: owner.id,
    commandId: randomUUID(),
  };
  await assert.rejects(
    upsertAgentContext(native.id, 'dev', {
      nativeSession: binding,
      target: { session: 'fixture', target: 'fixture:0' },
    }),
    /cannot also have a tmux target/,
  );
  await assert.rejects(
    upsertAgentContext(native.id, 'dev', {
      nativeSession: { ...binding, ownerPrincipalId: other.id },
      target: null,
    }),
    /must preserve its run owner/,
  );
  await runWithSessionOriginator(owner, () =>
    assertNativeWorkerRpcAccess(Methods.RUN_CANCEL, { runId: native.id }),
  );
  await runWithSessionOriginator(other, async () => {
    await assert.rejects(
      assertNativeWorkerRpcAccess(Methods.RUN_CANCEL, { runId: native.id }),
      /another principal/,
    );
    await assert.rejects(
      assertNativeWorkerRpcAccess(Methods.RUN_BULK_DELETE, { runIds: [tmux.id, native.id] }),
      /another principal/,
    );
    await assert.rejects(
      assertNativeWorkerRpcAccess(Methods.SLOT_RELEASE, { slotId: native.slotId }),
      /another principal/,
    );
    await assert.rejects(
      assertNativeWorkerRpcAccess(Methods.RUNTIME_POSTURE_APPLY, {
        target: { slotId: native.slotId },
      }),
      /another principal/,
    );
    await assertNativeWorkerRpcAccess(Methods.RUN_CANCEL, { runId: tmux.id });
    await assertNativeWorkerRpcAccess('node.connect', { machine: 'native-owner-fixture' });
    await assertNativeWorkerRpcAccess(Methods.GATEWAY_PING, {});
  });
  updateRun(native.id, { status: 'done', completedAt: new Date().toISOString() });
  await runWithSessionOriginator(other, () =>
    assertNativeWorkerRpcAccess(Methods.SLOT_RELEASE, { slotId: native.slotId }),
  );
  updateRun(native.id, {
    agentContexts: native.agentContexts?.map((context) => ({ ...context, nativeSession: binding })),
  });
  assert.throws(() => updateRun(native.id, { agentContexts: [] }), /before confirmed close/);
  assert.throws(() => updateRun(native.id, { slotId: null }), /before changing its slot/);
  assert.throws(
    () => updateRun(native.id, { project: 'different-project' }),
    /before changing its slot/,
  );
  await assert.rejects(deleteRun(native.id), /before confirmed close/);
  await assert.rejects(archiveRun(native.id), /before confirmed close/);
  updateRun(native.id, {
    agentContexts: native.agentContexts?.map((context) => ({
      ...context,
      nativeSession: {
        ...binding,
        closedAt: new Date().toISOString(),
        recovery: {
          fromGeneration: randomUUID(),
          commandId: randomUUID(),
          requestedAt: new Date().toISOString(),
        },
      },
    })),
  });
  await assert.rejects(deleteRun(native.id), /before confirmed close/);
  assert.throws(() => updateRun(native.id, { agentContexts: [] }), /before confirmed close/);
  await runWithSessionOriginator(other, () =>
    assert.rejects(
      assertNativeWorkerRpcAccess(Methods.SLOT_RELEASE, { slotId: native.slotId }),
      /another principal/,
    ),
  );
  updateRun(native.id, {
    agentContexts: native.agentContexts?.map((context) => ({
      ...context,
      nativeSession: { ...binding, closedAt: new Date().toISOString() },
    })),
  });
  await runWithSessionOriginator(other, () =>
    assertNativeWorkerRpcAccess(Methods.SLOT_RELEASE, { slotId: native.slotId }),
  );
});

test('native worker configuration is copied, persisted and cannot silently change runner or directory binding', async (t) => {
  const { params, runs } = setup(t);
  const nativeProfile = {
    executionNodeId: 'local',
    runner: 'claude',
    profileId: 'work',
    accountContextId: randomUUID(),
  };
  assert.throws(
    () =>
      runWithSessionOriginator(owner, () =>
        createRun({
          ...params,
          nativeProfile,
        }),
      ),
    /requires native worker transport/,
  );
  assert.throws(
    () =>
      runWithSessionOriginator(owner, () =>
        createRun({
          ...params,
          transport: 'native',
          runner: 'codex',
          nativeProfile,
        }),
      ),
    /another worker runner/,
  );
  for (const invalid of [null, false, '', { ...nativeProfile, directory: '/unexpected' }]) {
    const request = { ...params, transport: 'native' as const, nativeProfile };
    Reflect.set(request, 'nativeProfile', invalid);
    assert.throws(
      () => runWithSessionOriginator(owner, () => createRun(request)),
      /Invalid native profile reference/,
    );
  }
  const request = Object.freeze({
    ...params,
    transport: 'native' as const,
    nativeProfile,
  });
  const run = runWithSessionOriginator(owner, () => createRun(request));
  runs.push(run);
  assert.equal(Object.hasOwn(request, 'runner'), false);
  assert.equal(run.metrics.runner, nativeProfile.runner);
  assert.deepEqual(run.nativeProfile, nativeProfile);
  assert.notEqual(run.nativeProfile, nativeProfile);
  await persistRunNow(run, 'native profile test');
  const stored = JSON.parse(await readFile(path.join(runsDirectory(), `${run.id}.json`), 'utf8'));
  assert.deepEqual(stored.nativeProfile, nativeProfile);
  assert.throws(
    () =>
      updateRun(run.id, {
        nativeProfile: { ...nativeProfile, accountContextId: randomUUID() },
      }),
    /configuration is fixed/,
  );
  assert.doesNotThrow(() => updateRun(run.id, { nativeProfile: { ...nativeProfile } }));
});

test('native review bindings preserve a tmux worker and do not grant native worker or fix authority', async (t) => {
  const { params, runs } = setup(t);
  const run = runWithSessionOriginator(owner, () => createRun({ ...params, transport: 'tmux' }));
  runs.push(run);
  const worker = {
    id: 'dev',
    role: 'dev' as const,
    label: 'Dev',
    status: 'working' as const,
    slotId: 'owner-fixture',
    runId: run.id,
  };
  const reviewer = {
    id: 'review-native',
    role: 'review' as const,
    label: 'Review',
    status: 'complete' as const,
    slotId: 'owner-fixture',
    runId: run.id,
    nativeSession: {
      sessionId: randomUUID(),
      generation: randomUUID(),
      leaseId: randomUUID(),
      commandId: randomUUID(),
      ownerPrincipalId: owner.id,
      executionNodeId: 'local',
      closedAt: new Date().toISOString(),
    },
  };
  updateRun(run.id, { agentContexts: [worker, reviewer] });
  assert.doesNotThrow(() => runWithSessionOriginator(owner, () => assertNativeRunOwner(run)));
  assert.throws(
    () => runWithSessionOriginator(other, () => assertNativeRunOwner(run)),
    /another principal/,
  );
  assert.equal(run.transport, 'tmux');
  assert.equal(run.nativeOwnerPrincipalId, undefined);
  assert.equal(run.createdByPrincipalId, owner.id);
  assert.deepEqual(run.agentContexts?.[0], worker);
  try {
    updateRun(run.id, { agentContexts: [worker, { ...reviewer, role: 'review-fix' }] });
    assert.throws(
      () => runWithSessionOriginator(owner, () => assertNativeRunOwner(run)),
      /Only independent reviewers/,
    );
  } finally {
    updateRun(run.id, { agentContexts: [worker, reviewer] });
  }
});

test('requireNativeProfileOwner reports actionable mismatch and enforces fail-closed multi-user isolation vs opt-in single-operator local posture', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'native-owner-posture-'));
  const savedHome = process.env.FARMSLOT_HOME;
  const savedOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const savedPosture = process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  const savedHost = process.env.GATEWAY_HOST;
  const savedTrustProxy = process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
  const savedAllowAnyHost = process.env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST;
  process.env.FARMSLOT_HOME = home;
  t.after(() => {
    clearGatewayListenAddressForTests();
    if (savedHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = savedHome;
    if (savedOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = savedOwner;
    if (savedPosture === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
    else process.env.FARMSLOT_NATIVE_OWNER_POSTURE = savedPosture;
    if (savedHost === undefined) delete process.env.GATEWAY_HOST;
    else process.env.GATEWAY_HOST = savedHost;
    if (savedTrustProxy === undefined) delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
    else process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS = savedTrustProxy;
    if (savedAllowAnyHost === undefined)
      delete process.env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST;
    else process.env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST = savedAllowAnyHost;
    rmSync(home, { recursive: true, force: true });
  });

  // Unconfigured owner under explicit strict posture fails closed with actionable guidance.
  delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  assert.equal(resolveNativeOwnerPosture(), 'single-person');
  process.env.FARMSLOT_NATIVE_OWNER_POSTURE = 'strict';
  assert.equal(resolveNativeOwnerPosture(), 'strict');
  assert.throws(
    () => requireNativeProfileOwner('arthur'),
    (err: unknown) =>
      err instanceof GatewayMethodError &&
      err.code === 'AUTH_FORBIDDEN' &&
      /FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID is not configured/.test(err.message),
  );

  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;

  // Solo loopback unactivated store: explicit owner binding rejects local-admin; single-operator-local admits only local-admin.
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'farm-automation';
  process.env.GATEWAY_HOST = '127.0.0.1';
  delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
  assert.throws(
    () => requireNativeProfileOwner('local-admin'),
    (err: unknown) =>
      err instanceof GatewayMethodError &&
      err.code === 'AUTH_FORBIDDEN' &&
      /current principal 'local-admin' does not match configured native runner owner 'farm-automation'/.test(
        err.message,
      ) &&
      Boolean(err.userAction?.includes('FARMSLOT_NATIVE_OWNER_POSTURE=single-operator-local')),
  );
  assert.equal(ownsLocalNativeProfile('local-admin'), false);

  process.env.FARMSLOT_NATIVE_OWNER_POSTURE = 'single-operator-local';
  assert.equal(resolveNativeOwnerPosture(), 'single-operator-local');
  assert.equal(requireNativeProfileOwner('local-admin'), 'local-admin');
  assert.equal(ownsLocalNativeProfile('local-admin'), true);
  assert.throws(() => requireNativeProfileOwner('stranger'), /AUTH_FORBIDDEN|does not match/);
  assert.throws(() => requireNativeProfileOwner(undefined), /no authenticated principal/);

  // Unactivated solo gateway with unset GATEWAY_HOST + FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST=1 fails closed.
  delete process.env.GATEWAY_HOST;
  process.env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST = '1';
  assert.throws(() => requireNativeProfileOwner('local-admin'), /does not match/);
  assert.equal(ownsLocalNativeProfile('local-admin'), false);
  delete process.env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST;
  process.env.GATEWAY_HOST = '127.0.0.1';

  // Activated EMPTY store (latched activation with zero principals) must reject virtual local-admin.
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime);
  writer.latchActivation();
  assert.throws(() => requireNativeProfileOwner('local-admin'), /does not match/);
  assert.equal(ownsLocalNativeProfile('local-admin'), false);
  assert.equal(ownsLocalNativeProfile('local-admin', { principals: [] }), false);

  // Activated single-operator loopback store: 1 person admin + configured automation service + node.
  const adminRole = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
  writer.createPrincipal(
    { type: 'service', displayName: 'Automation' },
    adminRole,
    'farm-automation',
  );
  writer.createPrincipal({ type: 'person', displayName: 'Arthur' }, adminRole, 'arthur');
  writer.createPrincipal(
    {
      type: 'node',
      displayName: 'Remote node',
      machine: 'macpro',
      nativeOwnerPrincipalId: 'farm-automation',
    },
    [],
  );

  // Once activated, virtual local-admin is rejected; sole gen-0 admin person is allowed under single-operator-local.
  assert.throws(() => requireNativeProfileOwner('local-admin'), /does not match/);
  assert.equal(ownsLocalNativeProfile('local-admin'), false);
  assert.equal(requireNativeProfileOwner('arthur'), 'arthur');
  assert.equal(ownsLocalNativeProfile('arthur'), true);
  assert.equal(requireNativeProfileOwner('farm-automation'), 'farm-automation');

  // Explicit owner binding (or unknown posture value) rejects arthur.
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  assert.throws(
    () => requireNativeProfileOwner('arthur'),
    /current principal 'arthur' does not match configured native runner owner 'farm-automation'/,
  );
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  process.env.FARMSLOT_NATIVE_OWNER_POSTURE = 'invalid-value';
  assert.equal(resolveNativeOwnerPosture(), 'strict');
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);

  // Non-loopback host, unset GATEWAY_HOST on activated gateway (all-interfaces bind), and proxy trust strictly fail closed.
  process.env.FARMSLOT_NATIVE_OWNER_POSTURE = 'single-operator-local';
  delete process.env.GATEWAY_HOST;
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  // Mirrors services/gateway/src/index.ts passing host=undefined when activated and GATEWAY_HOST is unset.
  setGatewayListenAddress(undefined, 7777);
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  // Explicit non-loopback listener snapshot also fails closed.
  setGatewayListenAddress('192.168.1.10', 7777);
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  // Explicit loopback listener snapshot restores single-operator-local access even if GATEWAY_HOST is unset.
  setGatewayListenAddress('127.0.0.1', 7777);
  assert.equal(requireNativeProfileOwner('arthur'), 'arthur');
  assert.equal(ownsLocalNativeProfile('arthur'), true);
  clearGatewayListenAddressForTests();
  process.env.GATEWAY_HOST = '0.0.0.0';
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  process.env.GATEWAY_HOST = '127.0.0.1';
  process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS = '1';
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;

  // Extra service principal fails closed.
  const extraServiceContext = [
    ...runtime.snapshot().principals,
    {
      id: 'ci-bot',
      subject: { type: 'service' as const, displayName: 'CI Bot' },
      roles: adminRole,
    },
  ];
  assert.throws(
    () => requireNativeProfileOwner('arthur', { principals: extraServiceContext }),
    /does not match/,
  );
  assert.equal(ownsLocalNativeProfile('arthur', { principals: extraServiceContext }), false);

  // Non-admin RBAC principal fails closed.
  const rbacContext = [
    ...runtime.snapshot().principals,
    {
      id: 'ops-viewer',
      subject: { type: 'person' as const, displayName: 'Viewer' },
      roles: [{ role: 'operator' as const, scope: { kind: 'global' as const } }],
    },
  ];
  assert.throws(
    () => requireNativeProfileOwner('arthur', { principals: rbacContext }),
    /does not match/,
  );

  // Multi-user deployment (2nd person admin) fails closed; configured owner still succeeds.
  writer.createPrincipal({ type: 'person', displayName: 'Bob' }, adminRole, 'bob');
  assert.throws(() => requireNativeProfileOwner('arthur'), /does not match/);
  assert.throws(() => requireNativeProfileOwner('bob'), /does not match/);
  assert.equal(ownsLocalNativeProfile('arthur'), false);
  assert.equal(requireNativeProfileOwner('farm-automation'), 'farm-automation');

  // Reused retired ID (generation > 0) still fails closed even in a single-person topology.
  const reusedStore = [
    {
      id: 'farm-automation',
      subject: { type: 'service' as const, displayName: 'Automation' },
      roles: adminRole,
    },
    {
      id: 'arthur',
      generation: 1,
      subject: { type: 'person' as const, displayName: 'Arthur' },
      roles: adminRole,
    },
  ];
  assert.throws(
    () => requireNativeProfileOwner('arthur', { principals: reusedStore }),
    /arthur is a replacement identity/,
  );
  assert.equal(ownsLocalNativeProfile('arthur', { principals: reusedStore }), false);
});

test('single-person gateway owns the local node by default on any bind; multi-person, proxy trust, strict and explicit owners fail closed', (t) => {
  const adminRole = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
  const arthur: Principal = {
    id: 'arthur',
    subject: { type: 'person', displayName: 'Arthur' },
    roles: adminRole,
  };
  const node: Principal = {
    id: 'node-mini',
    subject: { type: 'node', displayName: 'mini', machine: 'mini' },
    roles: [],
  };
  const solo = [arthur, node];
  const check = (
    principalId: string,
    env: NodeJS.ProcessEnv,
    principals = solo,
    listenHost = '0.0.0.0',
  ) => {
    const context = { env, principals, isActivated: true, listenHost };
    const owns = ownsLocalNativeProfile(principalId, context);
    let required: string | undefined;
    try {
      required = requireNativeProfileOwner(principalId, context);
    } catch (error) {
      if (!(error instanceof GatewayMethodError) || error.code !== 'AUTH_FORBIDDEN') throw error;
    }
    assert.equal(required !== undefined, owns, `${principalId} profile/ownership agree`);
    return owns;
  };

  // Activated, bound on 0.0.0.0 / LAN, one person, no owner env: that person owns the local node.
  assert.equal(check('arthur', {}), true);
  assert.equal(
    ownsLocalNativeProfile('arthur', {
      env: {},
      principals: solo,
      isActivated: true,
      listenHost: '100.64.0.7',
    }),
    true,
  );
  assert.equal(check('node-mini', {}), false);
  assert.equal(check('stranger', {}), false);
  // A sole non-admin person or a replacement identity never qualifies.
  assert.equal(check('arthur', {}, [{ ...arthur, roles: [] }]), false);
  assert.equal(check('arthur', {}, [{ ...arthur, generation: 1 }]), false);

  // Second person principal: strict fail-closed.
  const bob: Principal = { ...arthur, id: 'bob', subject: { type: 'person', displayName: 'Bob' } };
  assert.equal(check('arthur', {}, [...solo, bob]), false);
  assert.equal(check('bob', {}, [...solo, bob]), false);
  // Proxy trust: strict fail-closed.
  assert.equal(check('arthur', { FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1' }), false);
  // Explicit single-operator-local grants no implicit default owner on any bind, loopback included.
  const singleOperator = { FARMSLOT_NATIVE_OWNER_POSTURE: 'single-operator-local' };
  assert.equal(check('arthur', singleOperator), false);
  assert.equal(check('arthur', singleOperator, solo, '192.168.1.10'), false);
  assert.equal(check('arthur', singleOperator, solo, '127.0.0.1'), false);
  assert.equal(
    ownsLocalNativeProfile('local-admin', {
      env: singleOperator,
      principals: [],
      isActivated: false,
      listenHost: '127.0.0.1',
    }),
    false,
  );
  // Explicit strict posture: fail-closed even with one person.
  assert.equal(check('arthur', { FARMSLOT_NATIVE_OWNER_POSTURE: 'strict' }), false);
  // Explicit owner binding wins over the default.
  assert.equal(check('arthur', { FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'farm-automation' }), false);
  assert.equal(check('arthur', { FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'arthur' }), true);

  // Unactivated (unauthenticated) solo gateway: virtual local-admin only on loopback.
  const unactivated = (listenHost: string) =>
    ownsLocalNativeProfile('local-admin', {
      env: {},
      principals: [],
      isActivated: false,
      listenHost,
    });
  assert.equal(unactivated('127.0.0.1'), true);
  assert.equal(unactivated('0.0.0.0'), false);

  // Review workspace owner resolves from the real credential store with no owner env.
  const home = mkdtempSync(path.join(tmpdir(), 'single-person-owner-'));
  const saved = {
    home: process.env.FARMSLOT_HOME,
    owner: process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID,
    posture: process.env.FARMSLOT_NATIVE_OWNER_POSTURE,
    host: process.env.GATEWAY_HOST,
  };
  t.after(() => {
    clearGatewayListenAddressForTests();
    for (const [key, value] of [
      ['FARMSLOT_HOME', saved.home],
      ['FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID', saved.owner],
      ['FARMSLOT_NATIVE_OWNER_POSTURE', saved.posture],
      ['GATEWAY_HOST', saved.host],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  process.env.GATEWAY_HOST = '0.0.0.0';
  delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  setGatewayListenAddress(undefined, 7777);
  const writer = new CredentialStoreWriter(new CredentialStoreRuntime({ FARMSLOT_HOME: home }));
  writer.latchActivation();
  writer.createPrincipal(arthur.subject, adminRole, 'arthur');
  assert.equal(
    runWithSessionOriginator(arthur, () => resolveReviewWorkspaceOwner()),
    'arthur',
  );
  process.env.FARMSLOT_NATIVE_OWNER_POSTURE = 'strict';
  assert.throws(
    () => runWithSessionOriginator(arthur, () => resolveReviewWorkspaceOwner()),
    /requires an owned execution node/,
  );
});

test('standalone wait targets reuse the cached snapshot owner without rescanning principals', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'standalone-wait-targets-'));
  const savedHome = process.env.FARMSLOT_HOME;
  const savedOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const savedPosture = process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  const savedHost = process.env.GATEWAY_HOST;
  t.after(() => {
    clearGatewayListenAddressForTests();
    for (const [key, value] of [
      ['FARMSLOT_HOME', savedHome],
      ['FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID', savedOwner],
      ['FARMSLOT_NATIVE_OWNER_POSTURE', savedPosture],
      ['GATEWAY_HOST', savedHost],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  process.env.GATEWAY_HOST = '0.0.0.0';
  delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  clearGatewayListenAddressForTests();
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  new CredentialStoreWriter(runtime).createPrincipal(
    { type: 'person', displayName: 'Arthur' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'arthur',
  );
  const snapshot = runtime.snapshot();
  let scans = 0;
  const principals = new Proxy(snapshot.principals, {
    get(target, key, receiver) {
      if (key === 'filter' || key === 'find' || key === 'map' || key === Symbol.iterator)
        scans += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const store = { ...snapshot, principals };
  const first = standaloneWaitTargets(store);
  assert.deepEqual(first.get('local'), { owner: 'arthur', issuance: 'arthur' });
  assert.ok(scans > 0);
  const scansAfterMiss = scans;
  assert.equal(standaloneWaitTargets(store), first);
  assert.equal(scans, scansAfterMiss, 'a cache hit scans no principals');
  // Binding the listener changes the bind classification, so the pre-bind entry misses.
  setGatewayListenAddress('127.0.0.1', 7777);
  const bound = standaloneWaitTargets(store);
  assert.notEqual(bound, first);
  assert.deepEqual(bound.get('local'), { owner: 'arthur', issuance: 'arthur' });
  // A changed owner policy misses the cache instead of reusing a stale owner.
  process.env.FARMSLOT_NATIVE_OWNER_POSTURE = 'strict';
  assert.equal(standaloneWaitTargets(store).get('local'), undefined);
});
