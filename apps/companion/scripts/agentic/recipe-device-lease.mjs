#!/usr/bin/env node
// recipe-device-lease.mjs begin <recipe pid> | release: free what a recipe run holds on its simulator.
//
// agent-device starts its XCTest runner detached, so an interrupted recipe leaves the runner (and
// a daemon still holding the session) on the simulator: the next run fails "Device is already in
// use by session ...". `begin` records the recipe, its agent-device state dir (the recipe runner's
// own, `resolveAgentDeviceStateDir`) and the daemon already there, after first releasing a previous
// run whose recipe process is gone (and refusing while that recipe still runs). `release` reads the
// lease's own state dir and stops only what the lease provably owns: a daemon that appeared during
// the run, and AgentDeviceRunner xcodebuilds on this simulator descended from that daemon or the
// recipe. Anything else, or anything under a lease without that record, is left running.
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

/** Runners on this simulator whose process ancestry reaches one of `ownerPids`. */
export function ownedRunnerPids(table, simulator, ownerPids) {
  const parentOf = new Map(table.map(({ pid, ppid }) => [pid, ppid]));
  const owners = new Set(ownerPids.filter((pid) => Number.isInteger(pid) && pid > 1));
  const owned = (pid) => {
    const seen = new Set();
    for (let parent = parentOf.get(pid); parent > 1 && !seen.has(parent); ) {
      if (owners.has(parent)) return true;
      seen.add(parent);
      parent = parentOf.get(parent);
    }
    return false;
  };
  return simulatorRunnerPids(table, simulator).filter(owned);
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

/** The daemon recorded in an agent-device state dir. */
function daemonPid(stateDir) {
  const file = join(stateDir, 'daemon.json');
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

/** What a lease provably owns; nothing for a lease that did not record its state dir. */
export function ownedByLease(table, simulator, lease, currentDaemonPid) {
  if (typeof lease.stateDir !== 'string' || !Number.isInteger(lease.recipePid)) return [];
  const daemon = daemonToStop(table, lease, currentDaemonPid);
  const runners = ownedRunnerPids(table, simulator, [daemon, lease.recipePid]);
  return [...(daemon ? [daemon] : []), ...runners];
}

async function release(simulator, lease) {
  const current = typeof lease.stateDir === 'string' ? daemonPid(lease.stateDir) : null;
  const pids = ownedByLease(processTable(), simulator, lease, current);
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
  const stateDir = resolveAgentDeviceStateDir(simulator);
  const lease = { recipePid: Number(recipePid), stateDir, daemonPidBefore: daemonPid(stateDir) };
  writeFileSync(file, JSON.stringify(lease), { mode: 0o600 });
  return { simulator, recovered: recovered?.stopped ?? [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
}
