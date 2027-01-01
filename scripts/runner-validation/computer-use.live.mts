#!/usr/bin/env tsx
// Live canary for computer use (ADR-090): a real gateway, node service, cua-driver and Calculator.
// Nothing is mocked. It uses its own home, pool, project and node, and never the farm's.
//
//   yarn tsx scripts/runner-validation/computer-use.live.mts [--out <dir>] [--archive <tar.gz>]
//   … --break <check>   sabotage one check: the canary must then fail at exactly that check
//   … --prove-breaks    run every sabotage, one after the other
//
// It needs an unlocked Mac with the driver's two macOS permissions, and it stops when another
// app comes to the front. Nobody locks the screen here: services/node's guarded-call.test.ts covers
// the lock, and a person can run its locked-screen-test.ts.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, truncate } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { COMPUTER_USE_EVIDENCE_FILE } from '@farmslot/recipe-runner/runtime/computer-use';
import {
  COMPUTER_USE_BROKER_SOCKET,
  type ComputerUseEvidence,
  computerUseRuntimeDir,
  type RuntimeCapabilityAcquireResult,
} from '@farmslot/protocol';

import { endProcess } from '../../services/node/src/computer-use/host.js';
import { readLease } from '../../services/node/src/computer-use/lease-file.js';

import { runAppRecipe, validatePackage } from './lib/computer-use-recipes.mjs';
import {
  CAPABILITY,
  type ComputerUseStack,
  MACHINE,
  runningDrivers,
  SLOTS,
  startComputerUseStack,
} from './lib/computer-use-stack.mjs';
import { listProcesses, poll, writeJson } from './lib/isolated-stack.mjs';

const CHECKS = [
  'signature',
  'queue',
  'wrong-run',
  'driver',
  'other-app',
  'sum',
  'focus',
  'locked-input',
  'link-drop',
  'evidence',
  'node-crash',
  'driver-exit',
  'revoke',
] as const;
type Check = (typeof CHECKS)[number];
/** ADR-090's target for the seven steps a run pays for; only their total is a limit. */
const BUDGET_MS: Partial<Record<Check, number>> = {
  queue: 1500,
  driver: 3000,
  'other-app': 500,
  sum: 4000,
  'locked-input': 100,
  'link-drop': 2000,
  evidence: 1500,
};
const TOTAL_BUDGET_MS = 15_000;

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    archive: { type: 'string' },
    break: { type: 'string' },
    'prove-breaks': { type: 'boolean', default: false },
  },
});
const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.resolve(root, values.out ?? `temp/computer-use-canary/${Date.now()}`);
const broken = CHECKS.find((name) => name === values.break);
if (values.break && !broken) throw new Error(`--break takes one of: ${CHECKS.join(', ')}`);

function proveBreaks(): void {
  const rows = CHECKS.map((name) => {
    const child = spawnSync(
      process.execPath,
      [
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        '--break',
        name,
        '--out',
        path.join(out, name),
        ...(values.archive ? ['--archive', values.archive] : []),
      ],
      { cwd: root, encoding: 'utf8', timeout: 180_000 },
    );
    const failedAt = /^FAILED AT (\S+)/m.exec(child.stdout)?.[1];
    return { name, failedAt, ok: child.status !== 0 && failedAt === name };
  });
  console.table(rows);
  if (rows.some((row) => !row.ok)) process.exitCode = 1;
}

const uid = process.getuid?.() ?? 0;
const runtimeDir = computerUseRuntimeDir(uid);
const driverSocket = path.join(runtimeDir, 'driver.sock');
const calculators = () =>
  listProcesses().filter(({ command }) => command.includes('Calculator.app/Contents/MacOS/'));

function assertNothingLeft(): void {
  assert.deepEqual(runningDrivers(), [], 'no driver process is left');
  assert.equal(existsSync(driverSocket), false, 'the driver socket is gone');
  assert.equal(existsSync(path.join(runtimeDir, COMPUTER_USE_BROKER_SOCKET)), false);
  assert.deepEqual(calculators(), [], 'the launched Calculator is gone');
}

/** A failed check can leave its lease behind. End what a node of this canary recorded, no more. */
async function endLeftLease(nodePids: readonly number[]): Promise<void> {
  const lease = await readLease(runtimeDir);
  if (!lease || !nodePids.includes(lease.owner.pid)) return;
  // By start time and executable too, so a reused pid is never ended.
  for (const entry of [...(lease.driver ? [lease.driver] : []), ...lease.apps])
    await endProcess(entry, 0);
}

const timings: Partial<Record<Check, number>> = {};
let current: Check = 'signature';
async function check(name: Check, work: () => Promise<void>): Promise<void> {
  current = name;
  const started = performance.now();
  await work();
  const ms = Math.round(performance.now() - started);
  timings[name] = ms;
  const budget = BUDGET_MS[name];
  console.log(`ok ${name} ${ms} ms${budget ? ` (target ${budget})` : ''}`);
}

function acquire(stack: ComputerUseStack, slot: 'a' | 'b', run = stack.runs[slot]) {
  return stack.gateway.call<RuntimeCapabilityAcquireResult>('runtime.capability.acquire', {
    slotId: SLOTS[slot],
    capabilityId: CAPABILITY,
    ownerRunId: run,
    proofRequirement: {
      capabilityId: CAPABILITY,
      reason: 'computer-use canary',
      mode: 'mutating',
    },
    queueOnConflict: true,
    revalidateHealth: true,
  });
}
function release(stack: ComputerUseStack, slot: 'a' | 'b') {
  return stack.gateway.call('runtime.capability.release', {
    slotId: SLOTS[slot],
    ownerRunId: stack.runs[slot],
    force: true,
  });
}
async function mustAcquire(stack: ComputerUseStack, slot: 'a' | 'b'): Promise<void> {
  const result = await acquire(stack, slot);
  assert(result.ok, result.ok ? '' : `slot ${slot} was refused: ${result.conflict.reason}`);
}

const calculator = 'com.apple.calculator';
const press = (testId: string) => ({ action: 'ui.press', test_id: testId });
const key = (value: string) => ({ action: 'ui.key_press', key: value });
const DISPLAY = 'StandardInputView;value:5';

async function canary(stack: ComputerUseStack): Promise<void> {
  // Before the node's first look at the driver, so that it reports the Mac as blocked by itself.
  const restoreTeam = broken === 'signature' ? undefined : await stack.breakPin('teamId');
  await stack.startNode();
  await check('signature', async () => {
    const refused = await acquire(stack, 'a');
    assert.equal(refused.ok, false, 'a driver of another signing team is refused');
    assert.match(JSON.stringify(refused), /is not signed by team/);
    await poll(
      'the node to report the blocker',
      async () => (await stack.health())?.status === 'blocked' || undefined,
      10_000,
      50,
    );
    assert.deepEqual(runningDrivers(), [], 'an untrusted driver is never started');
    await release(stack, 'a');
  });
  await restoreTeam?.();

  await check('wrong-run', async () => {
    for (const run of [stack.runs.b, 'no-such-run']) {
      const refused = await acquire(stack, 'a', broken === 'wrong-run' ? stack.runs.a : run);
      assert.equal(refused.ok, false, `run ${run} may not lease slot A's Mac`);
      assert.match(JSON.stringify(refused), /is not working in/);
    }
    assert.deepEqual(runningDrivers(), [], 'no driver was started');
  });

  // The lease's acquire starts the driver, so its time is counted under `driver`.
  const restorePin = broken === 'driver' ? await stack.breakPin('executableSha256') : undefined;
  await check('driver', async () => {
    await mustAcquire(stack, 'a');
    const health = await poll(
      'the node to report the lease',
      async () => {
        const seen = await stack.health();
        return seen?.lease ? seen : undefined;
      },
      2000,
      20,
    );
    const pin = JSON.parse(
      await readFile(path.join(root, 'scripts/computer-use/cua-driver.pin.json'), 'utf8'),
    ) as { executableSha256: string };
    assert.equal(health.sha256, pin.executableSha256, 'the running driver is the pinned one');
    assert.equal(health.status, 'ready');
    assert.equal(health.lockedScreenRefusalVerified, false, 'ready without a locked-screen test');
    assert.equal(health.lease?.slotId, SLOTS.a);
    assert.equal(runningDrivers().length, 1);
    const opened = await runAppRecipe(stack, calculator, 'open', { open: launch });
    assert.equal(opened.result.status, 'pass', opened.detail);
    assert.equal(calculators().length, 1, 'Calculator is open');
  });
  await restorePin?.();

  await check('queue', async () => {
    if (broken === 'queue') await release(stack, 'a');
    const second = await acquire(stack, 'b');
    assert(!second.ok && second.conflict.kind === 'scoped-wait', JSON.stringify(second));
    assert.equal(second.conflict.owner.runId, stack.runs.a);
    assert.equal(second.conflict.position, 1);
  });

  await check('other-app', async () => {
    const other = await runAppRecipe(stack, 'com.apple.TextEdit', 'other-app', { open: launch });
    assert.equal(other.result.status, 'fail', 'TextEdit is not in the profile');
    assert.match(other.detail, /TextEdit' is outside the capability manifest/);
  });

  let sum: Awaited<ReturnType<typeof runAppRecipe>> | undefined;
  await check('sum', async () => {
    // Buttons, not keys: macOS may show a tip over Calculator, and the tip takes the keys.
    sum = await runAppRecipe(
      stack,
      calculator,
      'sum',
      {
        two: press('Two'),
        plus: press('Add'),
        three: broken === 'sum' ? press('Four') : press('Three'),
        equals: press('Equals'),
        display: { action: 'ui.wait_for', test_id: DISPLAY, timeout_ms: 1500 },
      },
      { record: true, ...(broken === 'focus' ? { onNode: stealFocus } : {}) },
    );
    if (broken === 'focus') return;
    assert.equal(sum.result.status, 'pass', sum.detail);
  });
  assert(sum);
  const recorded = sum;
  const evidence = JSON.parse(
    await readFile(path.join(recorded.artifactsDir, COMPUTER_USE_EVIDENCE_FILE), 'utf8'),
  ) as ComputerUseEvidence;

  await check('focus', async () => {
    assert.equal(evidence.focusViolations, 0, 'nothing came to the front');
    assert.equal(evidence.teardown, 'active');
    const sent = evidence.actions.filter(({ deliveryMode }) => deliveryMode === 'background');
    assert.deepEqual(
      sent.map(({ tool, ok }) => [tool, ok]),
      [
        ['click', true],
        ['click', true],
        ['click', true],
        ['click', true],
      ],
    );
  });

  await check('locked-input', async () => {
    const locked = await runAppRecipe(stack, calculator, 'locked-input', {
      two: { ...key('2'), ...(broken === 'locked-input' ? {} : { locked_input: true }) },
    });
    assert.equal(locked.result.status, 'fail', 'locked_input is refused');
    assert.match(locked.detail, /LOCKED_INPUT_FORBIDDEN/);
    assert.equal(locked.evidence, undefined, 'the node was never asked');
  });

  await release(stack, 'b');
  await check('link-drop', async () => {
    if (broken !== 'link-drop') stack.dropNodeLink();
    await poll(
      'the driver to stop after the link dropped',
      async () => (runningDrivers().length === 0 && !existsSync(driverSocket)) || undefined,
      2000,
      20,
    );
    assertNothingLeft();
  });

  await check('evidence', async () => {
    if (broken === 'evidence') await truncate(path.join(recorded.artifactsDir, recorded.video), 1);
    await validatePackage(recorded);
  });

  await check('node-crash', async () => {
    await poll('the node to reconnect', async () => stack.connected() || undefined, 10_000, 50);
    await poll(
      'the ended lease to be released',
      async () => ((await acquire(stack, 'a')).ok ? true : undefined),
      10_000,
      200,
    );
    const opened = await runAppRecipe(stack, calculator, 'crash', { open: launch });
    assert.equal(opened.result.status, 'pass', opened.detail);
    await stack.killNode();
    assert.equal(runningDrivers().length, 1, 'macOS keeps the driver when the node service dies');
    if (broken !== 'node-crash') await stack.startNode();
    assertNothingLeft();
  });

  const leaseAgain = () =>
    poll(
      'the ended lease to be released',
      async () => ((await acquire(stack, 'a')).ok ? true : undefined),
      10_000,
      200,
    );
  await check('driver-exit', async () => {
    await leaseAgain();
    const opened = await runAppRecipe(stack, calculator, 'driver-exit', { open: launch });
    assert.equal(opened.result.status, 'pass', opened.detail);
    // Between two calls, when nothing would ask the driver anything.
    if (broken !== 'driver-exit')
      for (const { pid } of runningDrivers()) process.kill(pid, 'SIGKILL');
    await poll(
      'the lease to end with its driver',
      async () => (await stack.health())?.lastStop?.reason === 'driver-exited' || undefined,
      5000,
      20,
    );
    assertNothingLeft();
    // While an app is opening, when the driver dies before it can say what it opened.
    await leaseAgain();
    const opening = runAppRecipe(stack, calculator, 'driver-exit-launch', { open: launch });
    await poll('the app to open', async () => calculators().length > 0 || undefined, 5000, 5);
    for (const { pid } of runningDrivers()) process.kill(pid, 'SIGKILL');
    assert.equal((await opening).result.status, 'fail');
    // Nobody can say whose app that is: it stays open, and the Mac is not free until it is gone.
    const blocked = await poll(
      'the lease to end',
      async () => {
        const health = await stack.health();
        return health?.lease ? undefined : health;
      },
      15_000,
      20,
    );
    assert.deepEqual(runningDrivers(), [], 'no driver process is left');
    const [unsure] = calculators();
    assert(unsure, "an app that may be a person's stays open");
    assert.equal(blocked.lastStop?.clean, false);
    assert.ok(blocked.blockers.join(' ').includes(`may be yours: Calculator (${unsure.pid})`));
    process.kill(unsure.pid);
    await poll('Calculator to quit', async () => !calculators().length || undefined, 5000, 20);
    await stack.gateway.call('computerUse.revoke', { machine: MACHINE });
    assertNothingLeft();
  });

  await check('revoke', async () => {
    await leaseAgain();
    if (broken !== 'revoke') {
      const waiting = await acquire(stack, 'b');
      assert.equal(waiting.ok, false, 'the second run waits');
      // While an app is opening: the stop must not leave it behind.
      const opening = runAppRecipe(stack, calculator, 'revoked', { open: launch });
      await poll('the app to open', async () => calculators().length > 0 || undefined, 5000, 5);
      const revoked = await stack.gateway.call<{ stopped: boolean; releasedLeaseIds: string[] }>(
        'computerUse.revoke',
        { machine: MACHINE },
      );
      assert.equal(revoked.stopped, true);
      assert.equal(revoked.releasedLeaseIds.length, 2, 'the holder and the waiting run');
      await opening;
    }
    assertNothingLeft();
    assert.equal((await stack.health())?.lastStop?.reason, 'revoked');
  });
}

const launch = { action: 'app.lifecycle', command: 'launch' };
/** Bring Calculator itself to the front, half way: macOS gives focus back once it is stopped. */
function stealFocus(node: string): void {
  if (node === 'plus') execFileSync('/usr/bin/open', ['-b', calculator]);
}

async function main(): Promise<void> {
  await mkdir(out, { recursive: true });
  assert.equal(process.platform, 'darwin', 'this canary needs a Mac');
  assert.deepEqual(runningDrivers(), [], 'no other computer-use lease may be active on this Mac');
  assert.deepEqual(calculators(), [], 'close Calculator first: the canary opens its own');
  const stack = await startComputerUseStack({
    root,
    evidence: out,
    ...(values.archive ? { archive: values.archive } : {}),
    ...(broken === 'other-app' ? { extraApps: ['com.apple.TextEdit'] } : {}),
  });
  try {
    await canary(stack);
    const paid = Object.keys(BUDGET_MS).reduce(
      (sum, name) => sum + (timings[name as Check] ?? 0),
      0,
    );
    await writeJson(path.join(out, 'result.json'), { pass: true, paidMs: paid, timings });
    console.log(`PASS: ${paid} ms of ${TOTAL_BUDGET_MS} ms; evidence in ${out}`);
    assert(paid <= TOTAL_BUDGET_MS, `the seven steps took ${paid} ms`);
  } catch (error) {
    console.log(`FAILED AT ${current}`);
    await writeJson(path.join(out, 'result.json'), {
      pass: false,
      failedAt: current,
      error: String(error),
      timings,
    });
    throw error;
  } finally {
    await stack.cleanup();
    await endLeftLease(stack.nodePids);
  }
}

if (values['prove-breaks']) proveBreaks();
else await main();
