// locked-screen-test.ts: an optional check, run by a person at the Mac. Readiness does not need it.
//
// Both modes lease the Mac through the node's own runtime and prove that Calculator answers a
// read, a click and a key press in the background.
//   --permissions-only   stops there: it never locks the screen and writes no receipt.
//   without it           asks the person to lock the screen. The driver must then refuse the click
//                        and the key press, and the node must refuse the read and end its lease.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';

import {
  COMPUTER_USE_BROKER_SOCKET,
  COMPUTER_USE_CREDENTIAL_FILE,
  type ComputerUseBrokerReply,
  type ComputerUseDriverPin,
  type ComputerUseTool,
} from '@farmslot/protocol';

import { askSocket, callDriver, driverPaths, type DriverReply } from './driver.js';
import {
  appPids,
  consoleLocked,
  endProcess,
  isSameProcess,
  osBuild,
  type ProcessIdentity,
  processIdentity,
  run,
  runningPids,
} from './host.js';
import { openRuntimeDir } from './lease-file.js';
import { driverApp } from './readiness.js';
import { ComputerUseRuntime, leaseSession } from './runtime.js';

const PERSON_TIMEOUT_MS = 5 * 60_000;
/** A refused call also waits for the lease's teardown. */
const BROKER_TIMEOUT_MS = 30_000;
const CALCULATOR = 'com.apple.calculator';
const WINDOW_TIMEOUT_MS = 10_000;
const TOOLS: ComputerUseTool[] = [
  'launch_app',
  'list_windows',
  'get_window_state',
  'click',
  'press_key',
];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'permissions-only': { type: 'boolean', default: false } },
});
const [app, receiptPath, pinnedSha256, teamId] = positionals;
if (!app || !receiptPath || !pinnedSha256 || !teamId) {
  console.error(
    'usage: locked-screen-test [--permissions-only] <CuaDriver.app> <receipt.json> <sha256> <team id>',
  );
  process.exit(2);
}

/** Control-C still stops the driver and Calculator. */
const interrupted = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => interrupted.abort(new Error(`stopped by ${signal}`)));

type Send = (tool: ComputerUseTool, args: Record<string, unknown>) => Promise<DriverReply>;

/** The driver's own word for a locked session. Any other error proves nothing about the lock. */
const refusedByLock = (reply: DriverReply) =>
  !reply.ok && (reply.code === 'screen_locked' || reply.message.startsWith('screen_locked'));
const describe = (reply: DriverReply) =>
  reply.ok ? 'accepted' : `${reply.code}: ${reply.message}`;

/** macOS sends no lock event to a command line tool, so this looks twice a second. */
async function waitForLock(locked: boolean): Promise<void> {
  const deadline = Date.now() + PERSON_TIMEOUT_MS;
  while ((await consoleLocked()) !== locked) {
    interrupted.signal.throwIfAborted();
    if (Date.now() > deadline)
      throw new Error(`the screen was not ${locked ? 'locked' : 'unlocked'} in 5 minutes`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function must(send: Send, tool: ComputerUseTool, args: Record<string, unknown>) {
  interrupted.signal.throwIfAborted();
  const reply = await send(tool, args);
  if (!reply.ok) throw new Error(`${tool} failed on an unlocked screen: ${describe(reply)}`);
  return reply.result;
}

/** Open Calculator, and refuse one that somebody else opened meanwhile: it is not ours to drive. */
async function openCalculator(send: Send, opened?: (calculator: ProcessIdentity) => void) {
  const before = await runningPids();
  const launched = await must(send, 'launch_app', { bundle_id: CALCULATOR });
  const pid = Number(launched.pid);
  if (before.has(pid)) throw new Error('Calculator was opened by someone else; close it first');
  const calculator = await processIdentity(pid);
  if (!calculator) throw new Error('Calculator exited right after launch');
  opened?.(calculator);
  // The driver can answer before the window is there.
  const deadline = Date.now() + WINDOW_TIMEOUT_MS;
  for (let { windows } = launched; ; ) {
    const found = (windows as Array<{ window_id: number; layer: number }> | undefined)?.find(
      ({ layer }) => layer === 0,
    );
    if (found) return { calculator, window: { pid, window_id: found.window_id } };
    if (Date.now() > deadline) throw new Error('Calculator opened no window');
    await new Promise((resolve) => setTimeout(resolve, 100));
    ({ windows } = await must(send, 'list_windows', { pid }));
  }
}
type Window = Awaited<ReturnType<typeof openCalculator>>['window'];

const readOf = (window: Window) => ({
  ...window,
  tree_format: 'elements',
  include_screenshot: false,
});
const keyOf = (window: Window) => ({
  key: '7',
  target: { kind: 'window', ...window },
  delivery_mode: 'background',
});

/** What the display shows, and a click on a button. Each read makes older clicks stale. */
async function look(send: Send, window: Window) {
  const { elements } = (await must(send, 'get_window_state', readOf(window))) as {
    elements: Array<{ automation_id?: string; element_token?: string }>;
  };
  const button = elements.find((entry) => entry.automation_id === 'Seven');
  const shown = elements.find((entry) => entry.automation_id?.startsWith('StandardInputView'));
  if (!button?.element_token || !shown?.automation_id)
    throw new Error('Calculator did not show its buttons and display');
  const { target, delivery_mode } = keyOf(window);
  const click = { element_token: button.element_token, target, delivery_mode };
  return { shown: shown.automation_id, click };
}

/** Each input has to work unlocked, or its refusal later would prove nothing. */
async function proveInput(send: Send, window: Window) {
  const first = await look(send, window);
  await must(send, 'click', first.click);
  const clicked = await look(send, window);
  if (clicked.shown === first.shown) throw new Error('a click did nothing on the unlocked screen');
  await must(send, 'press_key', keyOf(window));
  const pressed = await look(send, window);
  if (pressed.shown === clicked.shown)
    throw new Error('a key press did nothing on the unlocked screen');
  return pressed;
}

const runtime = new ComputerUseRuntime(
  { toolsDir: path.resolve(app, '../..'), receiptPath },
  () => undefined,
);

/** Lease the Mac as a run does: the pin, the signature and both permissions are checked here. */
async function lease(pin: ComputerUseDriverPin, slotRepo: string) {
  const health = await runtime.start({
    pin,
    policy: 'dedicated',
    runId: 'locked-screen-test',
    slotId: 'locked-screen-test',
    slotRepo,
    profile: {
      allowedApps: [{ bundleId: CALCULATOR }],
      allowedTools: TOOLS,
      expiresAfterMs: 3 * PERSON_TIMEOUT_MS,
      idleTimeoutMs: 2 * PERSON_TIMEOUT_MS,
      preconditions: { audioInput: false, microphone: false },
    },
  });
  if (!health.lease) throw new Error('the lease ended at once');
  const directory = await openRuntimeDir();
  const session = leaseSession(health.lease.leaseId);
  const credential = await readFile(
    path.join(slotRepo, '.git', COMPUTER_USE_CREDENTIAL_FILE),
    'utf8',
  );
  /** Straight to the driver, past the node's guard. */
  const raw: Send = (tool, args) =>
    callDriver(driverPaths(directory).socket, tool, { ...args, session });
  /** The way a recipe goes: through the node's guard. */
  const guarded: Send = async (tool, args) => {
    const answer = await askSocket(
      path.join(directory, COMPUTER_USE_BROKER_SOCKET),
      tool,
      { op: 'call', credential, tool, args },
      BROKER_TIMEOUT_MS,
    );
    const reply = JSON.parse(answer) as ComputerUseBrokerReply;
    if (reply.ok && !('result' in reply)) throw new Error('the node answered another question');
    return reply;
  };
  return { raw, guarded };
}

/** The node must refuse a read, which the driver allows on a locked Mac, and end its lease. */
async function proveNodeRefusal(guarded: Send, window: Window): Promise<void> {
  const reply = await guarded('get_window_state', readOf(window));
  const { lease: held, lastStop } = runtime.health();
  console.log(`node guard, get_window_state: ${describe(reply)}`);
  if (reply.ok || reply.code !== 'SCREEN_LOCKED')
    throw new Error('the node did not refuse a read of the locked screen');
  if (held || lastStop?.reason !== 'screen-locked' || !lastStop.clean)
    throw new Error('the node did not end its lease on the locked screen');
}

async function proveLocked(
  pin: ComputerUseDriverPin,
  slotRepo: string,
  opened: (calculator: ProcessIdentity) => void,
): Promise<void> {
  const first = await lease(pin, slotRepo);
  // Opened past the node, so that it outlives the lease and its display can be read at the end.
  const { calculator, window } = await openCalculator(first.raw, opened);
  await must(first.guarded, 'get_window_state', readOf(window));
  const unlocked = await proveInput(first.raw, window);

  console.log('Lock the screen now (Control-Command-Q). Wait 15 seconds, then unlock it.');
  await waitForLock(true);
  const clicked = await first.raw('click', unlocked.click);
  const pressed = await first.raw('press_key', keyOf(window));
  const read = await first.raw('get_window_state', readOf(window));
  console.log(`driver, click: ${describe(clicked)}`);
  console.log(`driver, press_key: ${describe(pressed)}`);
  console.log(`driver, get_window_state (for information): ${describe(read)}`);
  await proveNodeRefusal(first.guarded, window);
  if (!(await consoleLocked())) throw new Error('the screen was unlocked too early; run it again');
  if (![clicked, pressed].every(refusedByLock))
    throw new Error('the driver did not refuse every input as screen_locked');

  await waitForLock(false);
  const second = await lease(pin, slotRepo);
  // Not launched again: that would open a new one that nobody here closes.
  if (!(await isSameProcess(calculator))) throw new Error('Calculator quit during the test');
  if ((await look(second.raw, window)).shown !== unlocked.shown)
    throw new Error('the display changed while locked');
}

/** Whatever is left running fails the check, and the throwaway checkout always goes. */
async function cleanUp(calculator: ProcessIdentity | undefined, slotRepo: string): Promise<void> {
  const [stopped] = await Promise.allSettled([runtime.stop('released')]);
  const [quit] = await Promise.allSettled([calculator ? endProcess(calculator, 2_000) : true]);
  await rm(slotRepo, { recursive: true, force: true });
  if (stopped.status === 'rejected') throw stopped.reason;
  if (quit.status === 'rejected') throw quit.reason;
  if (!quit.value) throw new Error(`Calculator (${calculator?.pid}) is still running`);
}

async function main(): Promise<void> {
  const permissionsOnly = values['permissions-only'];
  const plist = path.join(app, 'Contents/Info.plist');
  const pin: ComputerUseDriverPin = {
    version: (
      await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist])
    ).trim(),
    executableSha256: pinnedSha256,
    teamId,
    // Only the installer uses these.
    url: '',
    archiveSha256: '',
  };
  const expected = driverApp({ toolsDir: path.resolve(app, '../..'), receiptPath }, pin);
  if (path.resolve(app) !== expected) throw new Error(`the pinned driver belongs at ${expected}`);
  if ((await appPids(CALCULATOR)).length)
    throw new Error('close Calculator first: this test opens its own');

  // The lease leaves its secret in a checkout; this one exists only for the test.
  const slotRepo = await realpath(await mkdtemp(path.join(tmpdir(), 'locked-screen-test-')));
  let calculator: ProcessIdentity | undefined;
  try {
    await promisify(execFile)('/usr/bin/git', ['init', '--quiet', slotRepo]);
    if (permissionsOnly) {
      const { guarded } = await lease(pin, slotRepo);
      const { window } = await openCalculator(guarded);
      await proveInput(guarded, window);
    } else await proveLocked(pin, slotRepo, (opened) => (calculator = opened));
  } finally {
    await cleanUp(calculator, slotRepo);
  }
  if (permissionsOnly) {
    console.log('Passed: Accessibility, Screen Recording and background input work.');
    return;
  }
  const receipt = {
    sha256: pinnedSha256,
    osBuild: await osBuild(),
    at: new Date().toISOString(),
  };
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(`Passed. Wrote ${receiptPath}`);
}

main().catch((error: Error) => {
  console.error(`locked-screen test failed: ${error.message}`);
  process.exitCode = 1;
});
