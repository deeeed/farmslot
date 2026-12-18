import { execFile } from 'node:child_process';
import { lstat, readFile, unlink } from 'node:fs/promises';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BROKER_HELLO_FRAME_TYPE = 0x13;

export interface ParsedLockMarker {
  kind: 'broker' | 'direct';
  pid?: number;
  startedAtMs?: number;
  socketPath?: string;
  command?: string;
}

export interface BrokerHelloDocument {
  protocolVersion: number;
  brokerVersion: string;
  brokerPid: number;
  brokerStartedAtUnixSeconds?: number;
  activeSessionCount?: number;
}

export type BrokerProbeOutcome =
  | { kind: 'hello'; hello: BrokerHelloDocument }
  | { kind: 'enoent' }
  | { kind: 'refused' }
  | { kind: 'timeout' }
  | { kind: 'error'; message: string };

export interface ProcessObservation {
  pid: number;
  ageMs?: number;
  command: string;
}

/** Parse a capture-helper lock marker line (`broker ...` or `direct ...`). */
export function parseCaptureLockMarker(text: string): ParsedLockMarker | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('broker ')) {
    const pid = parseNumericToken(trimmed, /\bpid=(\d+)/u);
    const startedSec = parseNumericToken(trimmed, /\bstarted=(\d+)/u);
    const socketMatch = /\bsocket=(.+)$/u.exec(trimmed);
    const socketPath = socketMatch?.[1]?.trim() || undefined;
    return {
      kind: 'broker',
      ...(pid !== undefined ? { pid } : {}),
      ...(startedSec !== undefined ? { startedAtMs: startedSec * 1000 } : {}),
      ...(socketPath ? { socketPath } : {}),
    };
  }
  if (trimmed.startsWith('direct ')) {
    const pid = parseNumericToken(trimmed, /\bpid=(\d+)/u);
    const startedSec = parseNumericToken(trimmed, /\bstarted=(\d+)/u);
    const cmdMatch = /\bcommand=([^\s]+)/u.exec(trimmed);
    return {
      kind: 'direct',
      ...(pid !== undefined ? { pid } : {}),
      ...(startedSec !== undefined ? { startedAtMs: startedSec * 1000 } : {}),
      ...(cmdMatch?.[1] ? { command: cmdMatch[1] } : {}),
    };
  }
  return null;
}

/** Parse POSIX `ps -o etime=` (`mm:ss`, `hh:mm:ss`, or `dd-hh:mm:ss`) into milliseconds. */
export function parsePsEtimeMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(trimmed);
  if (!match) return undefined;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  if (![days, hours, minutes, seconds].every(Number.isFinite)) return undefined;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

export function extractCaptureCommand(commandLine: string | undefined): string | undefined {
  if (!commandLine) return undefined;
  const match =
    /\bcapture-helper(?:\.js)?\s+(stream|capture|record|daemon|snapshot|doctor)\b/u.exec(
      commandLine,
    );
  return match?.[1];
}

export async function recycleIdleDaemon(
  pid: number,
  socketPath: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      await unlinkOwnedSocket(socketPath);
      return true;
    }
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      await unlinkOwnedSocket(socketPath);
      return true;
    }
    await delay(50);
  }
  return !isPidAlive(pid);
}

export async function unlinkOwnedSocket(socketPath: string): Promise<void> {
  const st = await lstatIfPresent(socketPath);
  if (!st?.isSocket()) return;
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) return;
  try {
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function probeBrokerSocket(
  socketPath: string,
  timeoutMs: number,
): Promise<BrokerProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ path: socketPath });
    const finish = (outcome: BrokerProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') finish({ kind: 'enoent' });
      else if (error.code === 'ECONNREFUSED') finish({ kind: 'refused' });
      else finish({ kind: 'error', message: error.message });
    });
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 5) return;
      const frameType = buffer[0];
      const payloadLength = buffer.readUInt32BE(1);
      if (frameType !== BROKER_HELLO_FRAME_TYPE || payloadLength > 65_536) {
        finish({ kind: 'error', message: `unexpected broker frame header (type=${frameType})` });
        return;
      }
      if (buffer.length < 5 + payloadLength) return;
      try {
        const parsed: unknown = JSON.parse(buffer.subarray(5, 5 + payloadLength).toString('utf8'));
        const hello = parseBrokerHelloDocument(parsed);
        if (!hello) {
          finish({ kind: 'error', message: 'invalid broker hello payload' });
          return;
        }
        finish({ kind: 'hello', hello });
      } catch (error) {
        finish({
          kind: 'error',
          message: `invalid broker hello JSON: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    });
    socket.on('end', () =>
      finish({ kind: 'error', message: 'broker closed connection before hello' }),
    );
  });
}

export async function readLockMarker(lockPath: string): Promise<ParsedLockMarker | null> {
  try {
    const content = await readFile(lockPath, 'utf8');
    return parseCaptureLockMarker(content);
  } catch (error) {
    // Missing or unreadable lock file means no marker is available for preflight.
    if (isExpectedFsMiss(error)) return null;
    throw error;
  }
}

export async function lstatIfPresent(targetPath: string) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    // Missing socket path means no broker socket is currently bound.
    if (isExpectedFsMiss(error)) return null;
    throw error;
  }
}

function isExpectedFsMiss(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES';
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function resolveProcessAgeMs(
  pid: number,
  startedAtMs: number | undefined,
  now: () => number,
): Promise<number | undefined> {
  if (startedAtMs !== undefined) return Math.max(0, now() - startedAtMs);
  const info = await inspectProcess(pid);
  return info?.ageMs;
}

export async function inspectProcess(pid: number): Promise<ProcessObservation | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'etime=,command='], {
      timeout: 2_000,
    });
    const line = stdout.trim();
    if (!line) return null;
    const match = /^(\S+)\s+(.*)$/u.exec(line);
    if (!match) return null;
    return {
      pid,
      ageMs: parsePsEtimeMs(match[1]!),
      command: match[2]!.trim(),
    };
  } catch {
    // Process exited or ps is unavailable on this host; treat metadata as unavailable.
    return null;
  }
}

export async function findLegacyCaptureHelperHolders(
  lockPath: string,
): Promise<ProcessObservation[]> {
  if (!(await lstatIfPresent(lockPath))) return [];
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,etime=,command='], {
      timeout: 2_000,
    });
    const results: ProcessObservation[] = [];
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const command = match[3]!.trim();
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const subcommand = extractCaptureCommand(command);
      if (!subcommand || subcommand === 'daemon') continue;
      results.push({ pid, ageMs: parsePsEtimeMs(match[2]!), command });
    }
    return results;
  } catch {
    // ps is unavailable on this host; fall back to normal capture-slot wait.
    return [];
  }
}

function parseBrokerHelloDocument(value: unknown): BrokerHelloDocument | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.brokerPid !== 'number' || typeof record.protocolVersion !== 'number') {
    return undefined;
  }
  return {
    protocolVersion: record.protocolVersion,
    brokerVersion: typeof record.brokerVersion === 'string' ? record.brokerVersion : '',
    brokerPid: record.brokerPid,
    ...(typeof record.brokerStartedAtUnixSeconds === 'number'
      ? { brokerStartedAtUnixSeconds: record.brokerStartedAtUnixSeconds }
      : {}),
    ...(typeof record.activeSessionCount === 'number'
      ? { activeSessionCount: record.activeSessionCount }
      : {}),
  };
}

function parseNumericToken(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}
