#!/usr/bin/env node
// Stops the native hosts a proof's fixture started, with their runners, then removes the fixture.
// Hosts and runners are detached, so no process group of the proof reaches them. Only processes the
// fixture's own homes recorded are signalled, and only while the PID still has the recorded start
// time: a process that merely names the fixture, or one that reused a PID, is left alone.
//
// node fixture-teardown.mjs <fixture> <native home>...
// Plain JavaScript, because the reaper gives it ten seconds. Its environment must be the fixture's:
// `ps` words a start time by locale and time zone.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [fixture, ...homes] = process.argv.slice(2);
if (!fixture || !homes.every((home) => home.startsWith(`${fixture}${path.sep}`)))
  throw new Error('Usage: fixture-teardown.mjs <fixture> <native home in it>...');

/** A record can be written, replaced or removed while its host stops. */
function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

/** The supervisor, host and runners `home` recorded, with their descendants. */
function recorded(home) {
  const records = ['lock/owner.json', 'worker.json', 'cleanup.json']
    .map((name) => read(path.join(home, name)))
    .filter(Boolean)
    .map((text) => JSON.parse(text))
    .flatMap((record) => [record, ...(record.observedProcesses ?? [])]);
  const sessions = path.join(home, 'sessions');
  if (existsSync(sessions))
    for (const name of readdirSync(sessions).filter((name) => name.endsWith('.journal')))
      // The last line has no newline while it is being written.
      for (const line of read(path.join(sessions, name)).split('\n').slice(0, -1))
        if (line.includes('"processes')) {
          const entry = JSON.parse(line);
          records.push(...(entry.processes ?? []), ...(entry.processesAdded ?? []));
        }
  return records.filter(({ pid, identity }) => Number.isInteger(pid) && pid > 1 && identity);
}

/** PIDs of recorded processes that still run. */
function owned() {
  const records = homes.flatMap(recorded);
  if (!records.length) return [];
  const pids = [...new Set(records.map(({ pid }) => pid))].join(',');
  const ps = spawnSync('ps', ['-o', 'pid=,stat=,lstart=', '-p', pids], { encoding: 'utf8' });
  // `ps` exits 1 without a word when none of them runs.
  if (ps.error || (ps.status !== 0 && ps.stderr)) throw ps.error ?? new Error(ps.stderr);
  const running = new Map();
  for (const line of ps.stdout.split('\n')) {
    const [, pid, stat, start] = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line) ?? [];
    if (pid && !stat.startsWith('Z')) running.set(Number(pid), start);
  }
  return [
    ...new Set(
      records
        .filter(({ pid, identity }) => running.get(pid) === identity.trim())
        .map(({ pid }) => pid),
    ),
  ];
}

function signal(pids, name) {
  for (const pid of pids)
    try {
      process.kill(pid, name);
    } catch (error) {
      // It exited since the list was read, which is what this asks for.
      if (error.code !== 'ESRCH') throw error;
    }
}

for (let round = 0, left = owned(); left.length; round++, left = owned()) {
  if (round === 32) throw new Error(`still running: ${left.join(' ')}`);
  if (round === 0) signal(left, 'SIGTERM');
  else if (round >= 20) signal(left, 'SIGKILL');
  await delay(250);
}
rmSync(fixture, { recursive: true, force: true });
