// host.ts: facts about this Mac that decide whether a recipe may touch it.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOST_PROBE_TIMEOUT_MS = 5_000;

export async function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    env: { ...process.env, LC_ALL: 'C', ...options.env },
    timeout: options.timeoutMs ?? HOST_PROBE_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

/** Whether the login screen covers the desktop. Throws when macOS does not say. */
export async function consoleLocked(): Promise<boolean> {
  const root = await run('/usr/sbin/ioreg', ['-n', 'Root', '-d1']);
  const value = /"IOConsoleLocked" = (Yes|No)/.exec(root)?.[1];
  if (!value) throw new Error('macOS did not report whether the screen is locked');
  return value === 'Yes';
}

/**
 * macOS's count of focus changes in this login session. Comparing it, instead of the app in
 * front, also shows an app that came to the front for a moment and was put back.
 */
export async function focusChanges(): Promise<string> {
  const seed = /^\s*frontApplicationSeed=(\d+)$/m.exec(
    await run('/usr/bin/lsappinfo', ['metainfo']),
  )?.[1];
  if (!seed) throw new Error('macOS did not report its focus-change count (lsappinfo metainfo)');
  return seed;
}

export async function osBuild(): Promise<string> {
  return (await run('/usr/bin/sw_vers', ['-buildVersion'])).trim();
}

/** Names of the audio devices that have an input. */
export async function audioInputs(): Promise<string[]> {
  const report = JSON.parse(
    await run('/usr/sbin/system_profiler', ['SPAudioDataType', '-json'], { timeoutMs: 15_000 }),
  ) as {
    SPAudioDataType?: Array<{ _items?: Array<{ _name: string; coreaudio_device_input?: number }> }>;
  };
  return (report.SPAudioDataType ?? [])
    .flatMap((group) => group._items ?? [])
    .filter((device) => (device.coreaudio_device_input ?? 0) > 0)
    .map((device) => device._name);
}

export interface ProcessIdentity {
  pid: number;
  /** Start time: a reused pid never matches it. */
  start: string;
  executable: string;
}

/** The process at `pid`, or null when it is gone. */
export async function processIdentity(pid: number): Promise<ProcessIdentity | null> {
  let line: string;
  try {
    line = await run('/bin/ps', ['-o', 'stat=,lstart=,comm=', '-p', String(pid)]);
  } catch (error) {
    // ps exits 1 with no output when the pid does not exist; anything else is a real failure.
    if ((error as { code?: unknown }).code === 1) return null;
    throw error;
  }
  const match = /^\s*(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.+?)\s*$/.exec(line);
  if (!match) throw new Error(`cannot read process ${pid}`);
  if (match[1].startsWith('Z')) return null;
  return { pid, start: match[2].replace(/\s+/g, ' '), executable: match[3] };
}

export async function isSameProcess(expected: ProcessIdentity): Promise<boolean> {
  const current = await processIdentity(expected.pid);
  return current?.start === expected.start && current.executable === expected.executable;
}

export async function runningPids(): Promise<Set<number>> {
  return new Set((await run('/bin/ps', ['-axo', 'pid='])).trim().split(/\s+/).map(Number));
}

/** Processes of the apps with this bundle id. */
export async function appPids(bundleId: string): Promise<number[]> {
  const found = await run('/usr/bin/lsappinfo', ['find', `bundleid=${bundleId}`]);
  const pids: number[] = [];
  for (const [asn] of found.matchAll(/ASN:0x[0-9a-f]+-0x[0-9a-f]+/gi)) {
    const pid = /\bpid = (\d+)/.exec(
      await run('/usr/bin/lsappinfo', ['info', '-only', 'pid', asn]),
    );
    if (pid) pids.push(Number(pid[1]));
  }
  return pids;
}

const EXIT_POLL_MS = 25;

/** Wait for a process this service did not spawn, which has no exit event to listen for. */
export async function exitedWithin(target: ProcessIdentity, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await isSameProcess(target)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
  }
  return true;
}

function signal(pid: number, name: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** End exactly this process, never a newer one that took its pid. True once it is gone. */
export async function endProcess(target: ProcessIdentity, graceMs: number): Promise<boolean> {
  if (!(await isSameProcess(target))) return true;
  signal(target.pid, 'SIGTERM');
  if (await exitedWithin(target, graceMs)) return true;
  if (await isSameProcess(target)) signal(target.pid, 'SIGKILL');
  return exitedWithin(target, 2_000);
}
