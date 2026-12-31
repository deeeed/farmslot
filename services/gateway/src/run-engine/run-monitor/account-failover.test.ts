// Zero-token proof of automatic account failover: the real monitor, recovery, run store, seat
// ledger and native session manager, with a fake Claude binary and a stand-in quota reading.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import {
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import {
  addNativeProfile,
  listNativeProfiles,
} from '@farmslot/agent-runtime/native/account-profiles';
import {
  decodeRequest,
  NATIVE_HOST_EVAL_CAPSULE_VERSION,
} from '@farmslot/agent-runtime/native/ipc';
import { NativeSessionManager } from '@farmslot/agent-runtime/native/manager';
import { nativeWorkerLaunchDigest } from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AutoFailoverPolicy,
  Methods,
  type NativeProfileInfo,
  type NativeProfileReference,
  type NativeProfileScope,
  primaryRoleForFlow,
  type Principal,
  type PrivacyTier,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'account-failover-')));
process.env.HOME = root;
process.env.FARMSLOT_HOME = path.join(root, 'farm');
delete process.env.FARMSLOT_CONFIG_DIR;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner';

/** Private values a node holds. None may reach the run, the ledger or a journal. */
const TOKEN = 'sk-ant-oat01-never-journaled';
const EMAIL = 'seat-owner@example.invalid';
const RESETS_AT = new Date(Date.now() + 3_600_000).toISOString();

/** Saves its conversation like Claude Code and fails every turn while its seat is spent. */
const binary = path.join(root, 'claude');
writeFileSync(
  binary,
  `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.354 (Claude Code)'); process.exit(0); }
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
const cfg = process.env.CLAUDE_CONFIG_DIR;
const resume = args.indexOf('--resume');
const sid = resume >= 0 ? args[resume + 1] : args[args.indexOf('--session-id') + 1];
const file = path.join(cfg, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), sid + '.jsonl');
if (fs.existsSync(path.join(cfg, 'fails-to-start'))) { fs.rmSync(path.join(cfg, 'fails-to-start')); process.exit(1); }
if (resume >= 0 && !fs.existsSync(file)) { console.error('No conversation found'); process.exit(1); }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
    return;
  }
  if (m.type !== 'user') return;
  send({ ...m, session_id: sid });
  send({ type: 'stream_event', session_id: sid, event: { type: 'message_start', message: { id: 'msg-1' } } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ type: 'user', sessionId: sid }) + '\\n');
  const spent = fs.existsSync(path.join(cfg, 'spent'));
  send({ type: 'result', session_id: sid, subtype: 'success', is_error: spent, result: spent ? 'limit' : 'ok', total_cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 5 } });
});`,
);
chmodSync(binary, 0o700);

const { makeVars } = await import('../../runners/test-fixtures.js');
const cwd = path.join(root, 'repo');
mkdirSync(cwd);
const vars = makeVars({ repo: cwd, remoteRepo: cwd, claudePath: binary });
const manager = new NativeSessionManager(path.join(root, 'state'));
const configHome = currentFarmPaths('node').config;
let projectJson: Record<string, unknown> = {};
let signedOut = new Set<string>();
let loseResumeReply = false;
let beforeClose = async () => {};
let onClose = () => {};
const resumeRequests: Array<Record<string, unknown>> = [];

function launchFor(leaseId: string, profile?: NativeProfileReference): NativeWorkerLaunch {
  return {
    leaseId,
    executable: binary,
    safetyTier: 'full-auto',
    environment: { set: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, unset: [] },
    ...(profile ? {} : { accountLabel: 'none' }),
  };
}

async function route(owner: string, method: string, params: Record<string, unknown>) {
  const id = String(params.sessionId);
  switch (method) {
    case Methods.NATIVE_SESSION_READ:
      return manager.read(owner, id, undefined, 500);
    case NATIVE_WORKER_CLOSE:
      await beforeClose();
      {
        const { launch: _launch, ...rest } = params;
        const request = decodeRequest({ method, owner, id, ...rest });
        assert.ok(request.method === NATIVE_WORKER_CLOSE);
        await manager.closeWorker(
          owner,
          id,
          request.generation,
          request.leaseId,
          request.ifFailedCommandId,
        );
      }
      onClose();
      return { session: manager.inspect(owner, id) };
    case NATIVE_WORKER_RESUME: {
      resumeRequests.push(params);
      const { launch, executionNodeId: _node, ...rest } = params;
      // The node decodes the request before its manager sees it, so this does too.
      const request = decodeRequest({ method, owner, params: rest, launch });
      assert.equal(request.method, NATIVE_WORKER_RESUME);
      if (request.method !== NATIVE_WORKER_RESUME) throw new Error('unreachable');
      const session = await manager.resumeWorker(owner, request.params, request.launch);
      if (loseResumeReply) {
        loseResumeReply = false;
        throw new Error('reply lost');
      }
      return { session };
    }
    case NATIVE_WORKER_SEND:
      return manager.send(owner, id, String(params.commandId), String(params.text));
    case Methods.NATIVE_PROFILE_LIST:
      return { profiles: listNativeProfiles(configHome) };
    case Methods.NATIVE_PROFILE_STATUS: {
      const profile = listNativeProfiles(configHome).find((item) => item.id === params.profileId);
      return {
        profile,
        account: {
          runner: 'claude',
          installed: true,
          login: signedOut.has(String(params.profileId)) ? 'signed-out' : 'authenticated',
          identity: { email: EMAIL },
        },
      };
    }
    default:
      throw new Error(`Unexpected native call ${method}`);
  }
}

/** The seats' own quota reading; the ledger write behind it is the real one. */
const seatResets = new Map<string, string>();
await import('../../runtime/mock-pty.test-support.js');
// Each stand-in is in place before a module that uses it loads, so the order below matters.
const node = await import('../../runners/native/node.js');
mock.module('../../runners/native/node.js', {
  namedExports: { ...node, routeNativeExecution: route },
});
const config = await import('../../core/config.js');
const loaders = { loadSlotVars: async () => vars, loadProjectVars: async () => ({ projectJson }) };
mock.module('../../core/config.js', { namedExports: { ...config, ...loaders } });
const core = await import('../../core/index.js');
mock.module('../../core/index.js', { namedExports: { ...core, ...loaders } });
const io = await import('../../core/slot-io.js');
mock.module('../../core/slot-io.js', { namedExports: { ...io, slotRealpath: async () => cwd } });
const { hostMarkAccountExhausted } = await import('../../runners/provider-account-host.js');
const seats = await import('../../runners/runner-seats.js');
mock.module('../../runners/runner-seats.js', {
  namedExports: {
    ...seats,
    exhaustedSeatResetsAt: async (_vars: unknown, _runner: string, label: string) =>
      seatResets.get(label) ?? null,
    markSeatExhausted: async (options: { label: string; provider: string }) =>
      hostMarkAccountExhausted({
        ...options,
        vars,
        resetsAt: seatResets.get(options.label) ?? null,
      }),
  },
});
const launchModule = await import('../../runners/native/worker-launch.js');
mock.module('../../runners/native/worker-launch.js', {
  namedExports: {
    ...launchModule,
    prepareNativeWorkerLaunch: async (input: {
      leaseId: string;
      profile?: NativeProfileReference;
    }) => ({ launch: launchFor(input.leaseId, input.profile) }),
  },
});
const execute = await import('../../methods/dispatch/execute.js');
mock.module('../../methods/dispatch/execute.js', {
  namedExports: { ...execute, enforceDispatchPressureGate: async () => {} },
});
// The preflight reads the slot's checkout and login shell, which this fixture does not have.
const preflight = await import('../worker-launch-preflight.js');
mock.module('../worker-launch-preflight.js', {
  namedExports: { ...preflight, admitWorkerLaunch: async () => async () => {} },
});
const { isAccountExhausted, exhaustionLedgerPath } =
  await import('../../runners/usage-exhaustion-ledger.js');
const { rewriteStatusFile } = await import('../../core/state.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');
const { registerRunEngineMethodPorts } = await import('../method-ports.js');
const { checkAgentLive } = await import('./liveness.js');
const { buildInitialMonitorState } = await import('./state-persistence.js');
const { resolveMonitorDecision } = await import('./runtime.js');
const { createMonitorLoopContext, observeUntilRunnerAvailable } = await import('./loop-context.js');

after(() => rmSync(root, { recursive: true, force: true }));

interface Seat {
  id: string;
  scope?: NativeProfileScope;
  priority?: number;
}

/** A run whose worker, on the first seat, has just failed a turn because that seat is spent. */
async function exhaustedWorker(
  t: TestContext,
  options: {
    seats: Seat[];
    privacyTier?: PrivacyTier;
    policy?: AutoFailoverPolicy;
    project?: Record<string, unknown>;
    spent?: boolean;
    /** The worker kept an earlier run's account; this run names none. */
    inherited?: boolean;
  },
) {
  resumeRequests.length = 0;
  signedOut = new Set();
  loseResumeReply = false;
  beforeClose = async () => {};
  onClose = () => {};
  projectJson = options.project ?? {};
  rmSync(exhaustionLedgerPath(configHome), { force: true });
  rmSync(path.join(configHome, 'provider-accounts.json'), { force: true });
  const suffix = randomUUID().slice(0, 8);
  const named = (id: string) => `${id}-${suffix}`;
  const profiles: NativeProfileInfo[] = [];
  for (const seat of options.seats)
    profiles.push(
      await addNativeProfile(
        {
          profileId: named(seat.id),
          runner: 'claude',
          ...(seat.scope ? { scope: seat.scope } : {}),
          ...(seat.priority === undefined ? {} : { failoverPriority: seat.priority }),
        },
        configHome,
      ),
    );
  const source = profiles[0]!;
  writeFileSync(path.join(source.directory, 'spent'), '');
  seatResets.clear();
  if (options.spent !== false) seatResets.set(source.id, RESETS_AT);
  const reference: NativeProfileReference = {
    executionNodeId: 'local',
    runner: 'claude',
    profileId: source.id,
    accountContextId: source.accountContextId,
  };
  registerRunEngineMethodPorts({
    providerAccountsSnapshot: async () => ({
      checkedAt: new Date().toISOString(),
      machines: [
        {
          machine: vars.machine,
          checkedAt: new Date().toISOString(),
          runners: [
            {
              runner: 'claude',
              status: 'bound',
              activeLabel: source.id,
              seats: profiles.map(
                (profile, index): ProviderRunnerUsageMirror => ({
                  accountEmail: null,
                  accountIdentity: `claude:org:${profile.id}`,
                  remainingPercent: index ? 80 : 0,
                  usedPercent: index ? 20 : 100,
                  resetsAt: RESETS_AT,
                  loginMethod: 'subscription',
                  source: 'native-rpc',
                  seat: {
                    profile: profile.id,
                    active: index === 0,
                    ...(profile.scope ? { scope: profile.scope } : {}),
                    ...(profile.failoverPriority === undefined
                      ? {}
                      : { failoverPriority: profile.failoverPriority }),
                  },
                }),
              ),
            },
          ],
        },
      ],
    }),
  });

  const leaseId = randomUUID();
  const launch = launchFor(leaseId, reference);
  const session = await manager.ensure(
    'owner',
    {
      sessionId: randomUUID(),
      runner: 'claude',
      cwd,
      profileId: source.id,
      accountContextId: source.accountContextId,
    },
    launch,
  );
  await manager.send('owner', session.id, 'first-turn', 'Do the task');
  const deadline = Date.now() + 4000;
  while (!manager.read('owner', session.id).commands[0]?.outcome) {
    assert.ok(Date.now() < deadline, 'the first turn settles');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const principal: Principal = {
    id: 'owner',
    subject: { type: 'person', displayName: 'Owner' },
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
  const run = runWithSessionOriginator(principal, () =>
    createRun({
      flowType: 'dev',
      mode: 'autonomous',
      project: 'account-failover',
      ticketOrPr: `FAILOVER-${suffix}`,
      transport: 'native',
      slotId: vars.slotId,
      runner: 'claude',
      model: 'opus',
      ...(options.inherited ? {} : { nativeProfile: reference }),
      ...(options.privacyTier ? { privacyTier: options.privacyTier } : {}),
      ...(options.policy ? { autoFailover: options.policy } : {}),
    }),
  );
  updateRun(run.id, {
    status: 'monitoring',
    taskFile: 'tasks/dev/TASK.md',
    activeTaskFile: 'tasks/dev/TASK.md',
    agentContexts: [
      {
        id: 'worker',
        role: primaryRoleForFlow('dev'),
        label: 'Worker',
        status: 'working',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        model: 'opus',
        taskFile: 'tasks/dev/TASK.md',
        runnerSessionId: session.nativeSessionId,
        nativeSession: {
          sessionId: session.id,
          leaseId,
          generation: session.generation,
          commandId: 'first-turn',
          ownerPrincipalId: 'owner',
          executionNodeId: 'local',
          acceptedAt: new Date().toISOString(),
          launchDigest: nativeWorkerLaunchDigest(launch),
          safetyTier: 'full-auto',
          profile: reference,
        },
      },
    ],
  });
  await rewriteStatusFile((status) => ({
    ...status,
    slots: [
      ...(status?.slots ?? []).filter((entry) => entry.slot !== vars.slotId),
      { slot: vars.slotId, current_run_id: run.id },
    ],
  }));

  const controller = new AbortController();
  const delivered: string[] = [];
  const ctx = createMonitorLoopContext({
    runId: run.id,
    slotId: vars.slotId,
    signal: controller.signal,
    initialRun: getRun(run.id)!,
    config: {} as Parameters<typeof createMonitorLoopContext>[0]['config'],
    terminalContract: null,
    state: buildInitialMonitorState(undefined, Date.now()),
    gateWaitMs: 0,
    observations: {
      deliverResume: async (_run, _slot, message) => {
        delivered.push(String(message));
        return 'confirmed';
      },
    },
  });
  const observe = () =>
    observeUntilRunnerAvailable(ctx, () =>
      checkAgentLive(vars.slotId, 'claude', run.id, undefined, 'worker'),
    );
  t.after(async () => {
    controller.abort();
    await manager.close('owner', session.id);
    updateRun(run.id, {
      status: 'done',
      agentContexts: getRun(run.id)!.agentContexts?.map((entry) => ({
        ...entry,
        nativeSession: {
          ...entry.nativeSession!,
          closedAt: new Date().toISOString(),
          recovery: undefined,
        },
      })),
    });
    await deleteRun(run.id);
    await rewriteStatusFile((status) => ({
      ...status,
      slots: (status?.slots ?? []).filter((entry) => entry.slot !== vars.slotId),
    }));
  });
  /** The operator's card, once the monitor holds on it. */
  const card = async () => {
    const until = Date.now() + 4000;
    for (;;) {
      const decision = getRun(run.id)?.decisions[0];
      if (decision) return decision;
      assert.ok(Date.now() < until, 'the operator is asked');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  /** The monitor goes on by itself; a card fails at once instead of holding the test. */
  const continuesAlone = async () => {
    const observing = observe();
    const asked = async () => {
      const decision = await card();
      resolveMonitorDecision(decision.id, 'abort');
      return `asked: ${JSON.stringify(getRun(run.id)!.providerFallbacks)}`;
    };
    assert.equal(await Promise.race([observing, asked()]), 'working');
  };
  /** The monitor holds for the operator: the worker, its account and its conversation stay put. */
  const asksInstead = async () => {
    const observing = observe();
    const decision = await card();
    assert.equal(resumeRequests.length, 0);
    const current = manager.inspect('owner', session.id);
    assert.equal(current.generation, session.generation);
    assert.equal(current.profileId, source.id);
    assert.equal(getRun(run.id)!.nativeProfile?.profileId, source.id);
    for (const profile of profiles.slice(1))
      assert.equal(existsSync(path.join(profile.directory, 'projects')), false);
    resolveMonitorDecision(decision.id, 'abort');
    assert.equal(await observing, 'aborted');
    return decision;
  };
  const events = () =>
    manager
      .read('owner', session.id, undefined, 500)
      .events.filter(({ type }) => type === 'account.switched');
  return {
    run,
    session,
    profiles,
    named,
    observe,
    card,
    continuesAlone,
    asksInstead,
    events,
    delivered,
  };
}

const offeredSeats = (decision: { payload?: unknown }) =>
  (
    (decision.payload as { targets?: Array<{ accountLabel?: string }> } | undefined)?.targets ?? []
  ).map(({ accountLabel }) => accountLabel);

test('a spent worker continues on the best healthy seat of its runner, scope and tier', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    privacyTier: 'employer',
    seats: [
      { id: 'work-a', scope: 'work' },
      { id: 'mine', priority: 0 },
      { id: 'work-signed-out', scope: 'work', priority: 1 },
      { id: 'work-third', scope: 'work', priority: 3 },
      { id: 'work-second', scope: 'work', priority: 2 },
    ],
  });
  const { run, session, named } = worker;
  signedOut.add(named('work-signed-out'));
  await worker.continuesAlone();

  const current = getRun(run.id)!;
  assert.deepEqual(current.decisions, []);
  assert.deepEqual(worker.delivered, []);
  assert.equal(isAccountExhausted(named('work-a'), { home: configHome, provider: 'claude' }), true);

  // The same conversation continues on the next generation, on the chosen seat.
  const moved = manager.inspect('owner', session.id);
  assert.equal(moved.profileId, named('work-second'));
  assert.equal(moved.nativeSessionId, session.nativeSessionId);
  assert.notEqual(moved.generation, session.generation);
  const binding = current.agentContexts![0]!.nativeSession!;
  assert.equal(binding.profile?.profileId, named('work-second'));
  assert.equal(binding.generation, moved.generation);
  assert.equal(binding.recovery, undefined);
  assert.equal(current.nativeProfile?.profileId, named('work-second'));
  assert.equal(current.metrics.providerAccountLabel, named('work-second'));

  // One audit event on the node, and one receipt on the run that says who was refused.
  const switched = worker.events();
  assert.equal(switched.length, 1);
  const audit = switched[0]!.data as Record<string, unknown>;
  assert.equal(audit.trigger, 'quota-exhausted');
  assert.equal(audit.fromProfileId, named('work-a'));
  assert.equal(audit.toProfileId, named('work-second'));
  assert.equal(audit.scope, 'work');
  assert.equal(audit.privacyTier, 'employer');
  assert.equal((audit.costBeforeSwitch as { usd: number }).usd, 0.25);
  const [receipt, ...more] = current.providerFallbacks!;
  assert.deepEqual(more, []);
  assert.equal(receipt!.outcome, 'auto_switched');
  assert.equal(receipt!.cause, 'usage_limit');
  assert.equal(receipt!.answer?.target?.accountLabel, named('work-second'));
  assert.equal(receipt!.answer?.target?.model, 'opus');
  assert.ok(!receipt!.candidates.some(({ accountLabel }) => accountLabel === named('mine')));
  assert.deepEqual(receipt!.refused, [
    { provider: 'claude', tier: 'personal', reason: 'privacy_tier' },
  ]);

  // The next poll sees a healthy worker and changes nothing.
  await worker.continuesAlone();
  assert.equal(resumeRequests.length, 1);

  const records = [
    JSON.stringify(current),
    ...readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && path.join(entry.parentPath, entry.name) !== binary)
      .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8')),
  ];
  for (const text of records) {
    assert.ok(!text.includes(TOKEN));
    assert.ok(!text.includes(EMAIL));
  }
});

test('a personal seat never takes over employer work', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    privacyTier: 'employer',
    seats: [{ id: 'work-a', scope: 'work' }, { id: 'mine' }],
  });
  assert.deepEqual(offeredSeats(await worker.asksInstead()), []);
  const [receipt] = getRun(worker.run.id)!.providerFallbacks!;
  assert.equal(receipt!.outcome, 'no_target');
  assert.deepEqual(receipt!.refused, [
    { provider: 'claude', tier: 'personal', reason: 'privacy_tier' },
  ]);
});

test('an employer seat never takes over personal work', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    privacyTier: 'personal',
    seats: [{ id: 'mine' }, { id: 'work-a', scope: 'work' }],
  });
  assert.deepEqual(offeredSeats(await worker.asksInstead()), []);
});

test('a seat of another scope in the same tier is offered, not taken', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    privacyTier: 'employer',
    seats: [
      { id: 'work-a', scope: 'work' },
      { id: 'org-a', scope: 'org' },
    ],
  });
  assert.deepEqual(offeredSeats(await worker.asksInstead()), [worker.named('org-a')]);
});

test('with every other seat signed out the operator is asked', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    seats: [{ id: 'mine-a' }, { id: 'mine-b' }],
  });
  signedOut.add(worker.named('mine-b'));
  await worker.asksInstead();
});

test('no policy asks, off offers nothing, and a project can opt in', async (t) => {
  await t.test('default', async (nested) => {
    const worker = await exhaustedWorker(nested, { seats: [{ id: 'a' }, { id: 'b' }] });
    assert.deepEqual(offeredSeats(await worker.asksInstead()), [worker.named('b')]);
  });
  await t.test('off', async (nested) => {
    const worker = await exhaustedWorker(nested, {
      policy: 'off',
      project: { auto_failover: 'same-runner-only' },
      seats: [{ id: 'a' }, { id: 'b' }],
    });
    assert.equal((await worker.asksInstead()).payload, undefined);
    assert.equal(getRun(worker.run.id)!.providerFallbacks, undefined);
  });
  await t.test('project', async (nested) => {
    const worker = await exhaustedWorker(nested, {
      project: { auto_failover: 'same-runner-only' },
      seats: [{ id: 'a' }, { id: 'b' }],
    });
    await worker.continuesAlone();
    assert.equal(worker.events().length, 1);
  });
});

test('a failed turn on a seat with quota left is not a quota failure', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    spent: false,
    seats: [{ id: 'a' }, { id: 'b' }],
  });
  await worker.continuesAlone();
  assert.equal(resumeRequests.length, 0);
  assert.equal(
    isAccountExhausted(worker.named('a'), { home: configHome, provider: 'claude' }),
    false,
  );
});

test('a switch whose reply was lost is finished once, when the operator continues', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    seats: [{ id: 'a' }, { id: 'b' }],
  });
  loseResumeReply = true;
  const observing = worker.observe();
  const decision = await worker.card();
  const pending = getRun(worker.run.id)!.agentContexts![0]!.nativeSession!;
  assert.equal(pending.recovery?.accountSwitch?.profile.profileId, worker.named('b'));
  assert.equal(pending.profile?.profileId, worker.named('a'));
  // Continue on the card also answers its receipt; the switch still settles that receipt.
  updateRun(worker.run.id, {
    providerFallbacks: getRun(worker.run.id)!.providerFallbacks!.map((receipt) => ({
      ...receipt,
      outcome: 'declined' as const,
    })),
  });
  resolveMonitorDecision(decision.id, 'continue');
  assert.equal(await observing, 'working');
  const settled = getRun(worker.run.id)!;
  const binding = settled.agentContexts![0]!.nativeSession!;
  assert.equal(binding.recovery, undefined);
  assert.equal(binding.profile?.profileId, worker.named('b'));
  assert.equal(settled.nativeProfile?.profileId, worker.named('b'));
  assert.equal(settled.providerFallbacks!.at(-1)!.outcome, 'auto_switched');
  assert.equal(resumeRequests.length, 1);
  assert.equal(worker.events().length, 1);
  assert.equal(manager.read('owner', worker.session.id).commands.length, 2);
  assert.deepEqual(worker.delivered, []);
});

test('an unsent switch is refused once the tier narrows', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    seats: [{ id: 'a' }, { id: 'b' }],
  });
  // The project narrows after the operator's targets were read and the switch was recorded.
  onClose = () => {
    projectJson = { privacy_tier: 'local' };
  };
  const observing = worker.observe();
  const decision = await worker.card();
  assert.equal(resumeRequests.length, 0);
  const binding = getRun(worker.run.id)!.agentContexts![0]!.nativeSession!;
  assert.equal(binding.recovery?.accountSwitch?.profile.profileId, worker.named('b'));
  resolveMonitorDecision(decision.id, 'abort');
  assert.equal(await observing, 'aborted');
  assert.equal(worker.events().length, 0);
});

test('input that arrives before the stop keeps the worker and its account', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    seats: [{ id: 'a' }, { id: 'b' }],
  });
  beforeClose = async () => {
    await manager.send('owner', worker.session.id, 'operator-turn', 'One more thing');
  };
  const observing = worker.observe();
  const decision = await worker.card();
  assert.equal(resumeRequests.length, 0);
  const current = manager.inspect('owner', worker.session.id);
  assert.equal(current.generation, worker.session.generation);
  assert.notEqual(current.processStopped, true);
  resolveMonitorDecision(decision.id, 'abort');
  assert.equal(await observing, 'aborted');
});

test("the worker's own seat decides the scope, not the one its run was configured with", async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    inherited: true,
    seats: [{ id: 'work-a', scope: 'work' }, { id: 'mine' }],
  });
  const observing = worker.observe();
  const decision = await worker.card();
  assert.deepEqual(offeredSeats(decision), []);
  assert.equal(resumeRequests.length, 0);
  resolveMonitorDecision(decision.id, 'abort');
  assert.equal(await observing, 'aborted');
});

test('a replacement process that fails to start is started again on Continue', async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    seats: [{ id: 'a' }, { id: 'b' }],
  });
  writeFileSync(path.join(worker.profiles[1]!.directory, 'fails-to-start'), '');
  const observing = worker.observe();
  const decision = await worker.card();
  const failed = manager.inspect('owner', worker.session.id);
  assert.notEqual(failed.generation, worker.session.generation);
  assert.equal(failed.processStopped, true);
  resolveMonitorDecision(decision.id, 'continue');
  assert.equal(await observing, 'working');
  const run = getRun(worker.run.id)!;
  const binding = run.agentContexts![0]!.nativeSession!;
  assert.equal(binding.recovery, undefined);
  assert.equal(binding.profile?.profileId, worker.named('b'));
  assert.equal(run.providerFallbacks![0]!.outcome, 'auto_switched');
  assert.equal(manager.inspect('owner', worker.session.id).state !== 'failed', true);
  assert.equal(resumeRequests.length, 2);
  assert.equal(worker.events().length, 1);
});

test("a trial worker's resume carries the eval capsule version its host must have", async (t) => {
  const worker = await exhaustedWorker(t, {
    policy: 'same-runner-only',
    seats: [{ id: 'a' }, { id: 'b' }],
  });
  writeFileSync(path.join(worker.profiles[1]!.directory, 'fails-to-start'), '');
  const observing = worker.observe();
  const decision = await worker.card();
  // An eval run never switches accounts by itself, so it becomes a trial before the next resume.
  updateRun(worker.run.id, {
    engineState: {
      ...getRun(worker.run.id)!.engineState,
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'experiment',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'trial',
      },
    },
  });
  resolveMonitorDecision(decision.id, 'continue');
  assert.equal(await observing, 'working');
  assert.deepEqual(
    resumeRequests.map((request) => request.evalCapsuleVersion),
    [undefined, NATIVE_HOST_EVAL_CAPSULE_VERSION],
  );
});
