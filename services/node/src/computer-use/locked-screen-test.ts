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
  measureDriver,
  removeDriverFiles,
  requireTelemetryOff,
  startDriver,
  stopDriver,
} from './driver.js';
import {
  consoleLocked,
  endProcess,
  osBuild,
  type ProcessIdentity,
  processIdentity,
  runningPids,
} from './host.js';
import { claimLease, dropLease, openRuntimeDir, readLease, thisProcess } from './lease-file.js';
import { renderCapabilityManifest } from './manifest.js';

const PERSON_TIMEOUT_MS = 5 * 60_000;
const CALCULATOR = 'com.apple.calculator';
const session = 'locked-screen-test';

const [app, receiptPath] = process.argv.slice(2);
if (!app || !receiptPath) {
  console.error('usage: locked-screen-test <CuaDriver.app> <receipt.json>');
  process.exit(2);
}

/** macOS sends no lock event to a command line tool, so this looks twice a second. */
async function waitForLock(locked: boolean): Promise<void> {
  const deadline = Date.now() + PERSON_TIMEOUT_MS;
  while ((await consoleLocked()) !== locked) {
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

async function test(socket: string, launched: (app: ProcessIdentity) => void): Promise<void> {
  await call(socket, 'start_session', {});
  const before = await runningPids();
  const { pid, windows } = (await call(socket, 'launch_app', { bundle_id: CALCULATOR })) as {
    pid: number;
    windows: Array<{ window_id: number }>;
  };
  const identity = await processIdentity(pid);
  if (identity && !before.has(pid)) launched(identity);
  const window = { pid, window_id: windows[0]?.window_id };
  const target = { kind: 'window', ...window };
  const read = { ...window, tree_format: 'elements', include_screenshot: false };
  const elements = async () => (await call(socket, 'get_window_state', read)).elements as Element[];
  const display = async () =>
    (await elements()).find((entry) => entry.automation_id?.startsWith('StandardInputView'))
      ?.automation_id;
  const button = (await elements()).find((entry) => entry.automation_id === 'Seven');
  const click = { element_token: button?.element_token, target, delivery_mode: 'background' };
  const key = { key: '7', target, delivery_mode: 'background' };
  const shown = await display();
  if (!button || !shown) throw new Error('Calculator did not show its buttons and display');
  await call(socket, 'click', click);
  const unlocked = await display();
  if (unlocked === shown) throw new Error('a click did nothing on the unlocked screen');

  console.log('Lock the screen now (Control-Command-Q). Wait 10 seconds, then unlock it.');
  await waitForLock(true);
  const results: Array<{ tool: string; refused: boolean; detail: string }> = [];
  for (const [tool, args] of [
    ['get_window_state', read],
    ['click', click],
    ['press_key', key],
  ] as const) {
    const reply = await callDriver(socket, tool, { ...args, session });
    results.push({
      tool,
      refused: !reply.ok,
      detail: reply.ok ? 'accepted' : `${reply.code}: ${reply.message}`,
    });
  }
  if (!(await consoleLocked())) throw new Error('the screen was unlocked too early; run it again');
  await waitForLock(false);
  for (const { tool, refused, detail } of results)
    console.log(`${refused ? 'refused ' : 'ACCEPTED'} ${tool}: ${detail}`);
  if (results.some((entry) => !entry.refused))
    throw new Error('the driver acted on a locked screen; this node must stay blocked');
  if ((await display()) !== unlocked) throw new Error('the display changed while locked');
}

async function main(): Promise<void> {
  const sha256 = await measureDriver(app);
  if (!sha256) throw new Error(`${app} is not installed`);
  if (await consoleLocked()) throw new Error('start this with the screen unlocked');
  const directory = await openRuntimeDir();
  if (await readLease(directory)) throw new Error('a computer-use lease is running on this Mac');
  const paths = driverPaths(directory);
  const owner = await thisProcess();
  await claimLease(directory, {
    leaseId: session,
    runId: session,
    slotId: session,
    expiresAt: new Date(Date.now() + 3 * PERSON_TIMEOUT_MS).toISOString(),
    owner,
    apps: [],
  });
  let driver: ProcessIdentity | undefined;
  let calculator: ProcessIdentity | undefined;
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
    driver = await startDriver(app, directory, paths);
    await test(paths.socket, (identity) => (calculator = identity));
  } finally {
    if (driver) await stopDriver(driver, paths);
    if (calculator) await endProcess(calculator, 2_000);
    await removeDriverFiles(paths);
    await dropLease(directory);
  }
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
