// locked-screen-test.ts: the manual proof that the installed driver refuses a locked Mac.
//
// A person runs it at the Mac: it starts the bounded driver on Calculator, asks them to lock
// the screen, then tries a read, a click and a key press. All three must be refused and the
// display must not change. Only then does it write the receipt that lets this node be ready.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  callDriver,
  driverPaths,
  type DriverReply,
  measureDriver,
  requireTelemetryOff,
  startDriver,
} from './driver.js';
import { consoleLocked, osBuild, processIdentity, runningPids } from './host.js';
import { type LeaseRecord, openRuntimeDir, thisProcess, updateLease } from './lease-file.js';
import { renderCapabilityManifest } from './manifest.js';
import { signedByPin } from './readiness.js';
import { endOwnLease, takeMac } from './teardown.js';

const PERSON_TIMEOUT_MS = 5 * 60_000;
const CALCULATOR = 'com.apple.calculator';
const session = 'locked-screen-test';

const [app, receiptPath, pinnedSha256, teamId] = process.argv.slice(2);
if (!app || !receiptPath || !pinnedSha256 || !teamId) {
  console.error('usage: locked-screen-test <CuaDriver.app> <receipt.json> <sha256> <team id>');
  process.exit(2);
}

/** Control-C still stops the driver and Calculator. */
const interrupted = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => interrupted.abort(new Error(`stopped by ${signal}`)));

/** The driver's own word for a locked session. Any other error proves nothing about the lock. */
const refusedByLock = (reply: DriverReply) =>
  !reply.ok && (reply.code === 'screen_locked' || reply.message.startsWith('screen_locked'));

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

async function call(socket: string, tool: string, args: Record<string, unknown>) {
  const reply = await callDriver(socket, tool, { ...args, session });
  if (!reply.ok) throw new Error(`${tool} failed on an unlocked screen: ${reply.message}`);
  return reply.result;
}

interface Element {
  automation_id?: string;
  element_token?: string;
}

async function test(socket: string, record: LeaseRecord, directory: string): Promise<void> {
  await call(socket, 'start_session', {});
  const before = await runningPids();
  const { pid, windows } = (await call(socket, 'launch_app', { bundle_id: CALCULATOR })) as {
    pid: number;
    windows: Array<{ window_id: number }>;
  };
  const identity = await processIdentity(pid);
  if (identity && !before.has(pid)) {
    record.apps.push(identity);
    await updateLease(directory, record);
  }
  const window = { pid, window_id: windows[0]?.window_id };
  const target = { kind: 'window', ...window };
  const read = { ...window, tree_format: 'elements', include_screenshot: false };
  /** What the display shows and a token for a button. Each read makes older tokens stale. */
  const look = async () => {
    const elements = (await call(socket, 'get_window_state', read)).elements as Element[];
    const button = elements.find((entry) => entry.automation_id === 'Seven');
    const shown = elements.find((entry) => entry.automation_id?.startsWith('StandardInputView'));
    if (!button?.element_token || !shown?.automation_id)
      throw new Error('Calculator did not show its buttons and display');
    const click = { element_token: button.element_token, target, delivery_mode: 'background' };
    return { shown: shown.automation_id, click };
  };
  const key = { key: '7', target, delivery_mode: 'background' };
  // Each input has to work unlocked, or its refusal later would prove nothing.
  const first = await look();
  await call(socket, 'click', first.click);
  const clicked = await look();
  if (clicked.shown === first.shown) throw new Error('a click did nothing on the unlocked screen');
  await call(socket, 'press_key', key);
  const unlocked = await look();
  if (unlocked.shown === clicked.shown)
    throw new Error('a key press did nothing on the unlocked screen');

  console.log('Lock the screen now (Control-Command-Q). Wait 10 seconds, then unlock it.');
  await waitForLock(true);
  const results: Array<{ tool: string; refused: boolean; detail: string }> = [];
  for (const [tool, args] of [
    ['click', unlocked.click],
    ['press_key', key],
    ['get_window_state', read],
  ] as const) {
    const reply = await callDriver(socket, tool, { ...args, session });
    results.push({
      tool,
      refused: refusedByLock(reply),
      detail: reply.ok ? 'accepted' : `${reply.code}: ${reply.message}`,
    });
  }
  if (!(await consoleLocked())) throw new Error('the screen was unlocked too early; run it again');
  await waitForLock(false);
  for (const { tool, refused, detail } of results)
    console.log(`${refused ? 'refused' : 'NOT REFUSED'} ${tool}: ${detail}`);
  if (results.some((entry) => !entry.refused))
    throw new Error('not every call was refused as screen_locked; this node must stay blocked');
  if ((await look()).shown !== unlocked.shown) throw new Error('the display changed while locked');
}

async function main(): Promise<void> {
  const sha256 = await measureDriver(app);
  if (sha256 !== pinnedSha256 || !(await signedByPin(app, { teamId })))
    throw new Error(`${app} is not the pinned driver`);
  if (await consoleLocked()) throw new Error('start this with the screen unlocked');
  const directory = await openRuntimeDir();
  const paths = driverPaths(directory);
  const record: LeaseRecord = {
    leaseId: session,
    runId: session,
    slotId: session,
    expiresAt: new Date(Date.now() + 3 * PERSON_TIMEOUT_MS).toISOString(),
    owner: await thisProcess(),
    apps: [],
  };
  const { held, leftover } = await takeMac(directory, record);
  if (held || leftover) throw new Error(leftover ?? 'a computer-use lease is running on this Mac');
  let survived: string | null;
  try {
    await requireTelemetryOff(app);
    const manifest = renderCapabilityManifest({
      bundleIds: [CALCULATOR],
      executables: [],
      tools: ['launch_app', 'get_window_state', 'click', 'press_key'],
      expiresAfterMs: 3 * PERSON_TIMEOUT_MS,
      idleTimeoutMs: 2 * PERSON_TIMEOUT_MS,
    });
    await writeFile(paths.manifest, manifest, { mode: 0o600 });
    record.driver = await startDriver(app, directory, paths);
    await updateLease(directory, record);
    await test(paths.socket, record, directory);
  } finally {
    survived = await endOwnLease(directory, record);
    if (survived) console.error(survived);
  }
  if (survived) throw new Error('the driver did not stop, so there is no receipt');
  const receipt = { sha256, osBuild: await osBuild(), at: new Date().toISOString() };
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(`Passed. Wrote ${receiptPath}`);
  console.log('Reconnect the node, or press Check again in Command Center, to update readiness.');
}

main().catch((error: Error) => {
  console.error(`locked-screen test failed: ${error.message}`);
  process.exitCode = 1;
});
