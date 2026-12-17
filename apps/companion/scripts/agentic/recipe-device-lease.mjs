#!/usr/bin/env node
// recipe-device-lease.mjs begin <recipe pid> | release: free what a recipe run holds on its simulator.
//
// agent-device starts its XCTest runner detached, so an interrupted recipe leaves the runner (and
// a daemon still holding the session) on the simulator: the next run fails "Device is already in
// use by session ...". `begin` records the daemon that existed before the run and first releases a
// previous run whose recipe process is gone (and refuses while that recipe still runs); `release`
// stops the daemon and the AgentDeviceRunner xcodebuilds on this simulator only if this run
// started them. The state dir is the recipe runner's own (`resolveAgentDeviceStateDir`).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveAgentDeviceStateDir } from '@farmslot/adapter-rn';

export function parseProcessTable(text) {
  return text
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
}

/** The XCTest runners agent-device launched against this simulator. */
export function simulatorRunnerPids(table, simulator) {
  return table
    .filter(
      ({ command }) =>
        command.includes('xcodebuild') &&
        command.includes('AgentDeviceRunner') &&
        command.includes(`id=${simulator}`),
    )
    .map(({ pid }) => pid);
}

/** Runners on this simulator the run started: ones already there before it are left alone. */
export function runnersToStop(table, simulator, lease) {
  const before = new Set(lease.runnerPidsBefore ?? []);
  return simulatorRunnerPids(table, simulator).filter((pid) => !before.has(pid));
}

/** The daemon to stop: alive now, an agent-device process, and not the one present before the run. */
export function daemonToStop(table, lease, currentDaemonPid) {
  if (!currentDaemonPid || currentDaemonPid === lease.daemonPidBefore) return null;
  const entry = table.find(({ pid }) => pid === currentDaemonPid);
  return entry?.command.includes('agent-device') ? currentDaemonPid : null;
}

const leasePath = (simulator) => join(tmpdir(), `farmslot-recipe-lease-${simulator}.json`);
const processTable = () =>
  parseProcessTable(execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }));

/** The daemon in the state dir the recipe runner gives agent-device for this simulator. */
function daemonPid(simulator) {
  const file = join(resolveAgentDeviceStateDir(simulator), 'daemon.json');
  if (!existsSync(file)) return null;
  const pid = Number(JSON.parse(readFileSync(file, 'utf8')).pid);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: the process is gone, which is the answer; anything else is a real failure.
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function terminate(pids) {
  for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
}

async function release(simulator, lease) {
  const table = processTable();
  const daemon = daemonToStop(table, lease, daemonPid(simulator));
  const pids = [...(daemon ? [daemon] : []), ...runnersToStop(table, simulator, lease)];
  await terminate(pids);
  rmSync(leasePath(simulator), { force: true });
  return { simulator, stopped: pids };
}

async function main([step, recipePid]) {
  const simulator = process.env.IOS_SIMULATOR;
  if (!simulator) throw new Error('Set IOS_SIMULATOR to the leased simulator.');
  const file = leasePath(simulator);
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (step === 'release')
    return previous ? release(simulator, previous) : { simulator, stopped: [] };
  if (step !== 'begin' || !/^\d+$/u.test(recipePid ?? ''))
    throw new Error('Usage: recipe-device-lease.mjs begin <recipe pid> | release');
  const recovered =
    previous && !alive(previous.recipePid) ? await release(simulator, previous) : null;
  if (previous && !recovered) {
    throw new Error(
      `Simulator ${simulator} is leased by running recipe ${previous.recipePid}; wait for it or stop it first.`,
    );
  }
  const lease = {
    recipePid: Number(recipePid),
    daemonPidBefore: daemonPid(simulator),
    runnerPidsBefore: simulatorRunnerPids(processTable(), simulator),
  };
  writeFileSync(file, JSON.stringify(lease), { mode: 0o600 });
  return { simulator, recovered: recovered?.stopped ?? [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
}
