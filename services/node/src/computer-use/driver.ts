// driver.ts: the pinned cua-driver process, started bounded and always stopped by pid.
import { createHash } from 'node:crypto';
import { createReadStream, watch } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import type { ComputerUseDriverPin } from '@farmslot/protocol';

import {
  endProcess,
  exitedWithin,
  isSameProcess,
  type ProcessIdentity,
  processIdentity,
  run,
} from './host.js';

const START_TIMEOUT_MS = 8_000;
const CALL_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 2_000;
const REPLY_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * Telemetry and update checks off, and the driver's script and unrestricted modes
 * disabled, on every process this service starts from the driver binary.
 */
const DRIVER_ENV = {
  DO_NOT_TRACK: '1',
  CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
  CUA_DRIVER_RS_UPDATE_CHECK: '0',
  CUA_DRIVER_DISABLE_RUN_SCRIPT: '1',
  CUA_DRIVER_DISABLE_UNRESTRICTED: '1',
} as const;

export interface DriverPaths {
  socket: string;
  pidFile: string;
  manifest: string;
  log: string;
}

export function driverPaths(directory: string): DriverPaths {
  return {
    socket: path.join(directory, 'driver.sock'),
    pidFile: path.join(directory, 'driver.pid'),
    manifest: path.join(directory, 'manifest.yaml'),
    log: path.join(directory, 'driver.log'),
  };
}

export const driverExecutable = (app: string) => path.join(app, 'Contents/MacOS/cua-driver');

/** SHA-256 of the installed driver executable, or null when the app is not there. */
export async function measureDriver(app: string): Promise<string | null> {
  const hash = createHash('sha256');
  try {
    await pipeline(createReadStream(driverExecutable(app)), hash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return hash.digest('hex');
}

/** Throws unless the whole app is signed by the pinned team. */
export async function verifyDriverSignature(
  app: string,
  pin: Pick<ComputerUseDriverPin, 'teamId'>,
): Promise<void> {
  await run('/usr/bin/codesign', [
    '--verify',
    '--strict',
    `-R=anchor apple generic and identifier "com.trycua.driver" and certificate leaf[subject.OU] = "${pin.teamId}"`,
    app,
  ]);
}

/** Turn the driver's saved telemetry setting off and confirm it is off. */
export async function requireTelemetryOff(app: string): Promise<void> {
  const cli = (args: string[]) => run(driverExecutable(app), args, { env: DRIVER_ENV });
  await cli(['telemetry', 'disable']);
  const status = JSON.parse(await cli(['telemetry', 'status', '--json'])) as { enabled?: unknown };
  if (status.enabled !== false) throw new Error('cua-driver telemetry is still on');
}

export type DriverReply =
  | { ok: true; result: Record<string, unknown>; screenshot?: string }
  | { ok: false; code: string; message: string };

interface WireReply {
  ok?: unknown;
  error?: unknown;
  result?: {
    content?: Array<{ type?: string; text?: string; data?: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown> & {
      code?: unknown;
      refusal?: { code?: unknown; message?: unknown };
    };
  };
}

function parseReply(line: string): DriverReply {
  const reply = JSON.parse(line) as WireReply;
  if (reply.ok !== true)
    return { ok: false, code: 'DRIVER_REFUSED', message: String(reply.error ?? 'refused') };
  const { content = [], isError, structuredContent = {} } = reply.result ?? {};
  if (isError || structuredContent.status === 'refused') {
    const code = structuredContent.refusal?.code ?? structuredContent.code;
    const text = structuredContent.refusal?.message ?? content.find((item) => item.text)?.text;
    return {
      ok: false,
      code: typeof code === 'string' ? code : 'DRIVER_ERROR',
      message: String(text ?? 'the driver reported an error'),
    };
  }
  const screenshot = content.find((item) => item.type === 'image')?.data;
  return { ok: true, result: structuredContent, ...(screenshot ? { screenshot } : {}) };
}

/** Send one line of JSON to a private socket and read the one line it answers. */
export function askSocket(
  socketPath: string,
  name: string,
  request: unknown,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const socket = net.connect(socketPath);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`${name} timed out`)));
    socket.once('error', reject);
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk) => {
      size += chunk.length;
      if (size > REPLY_LIMIT_BYTES) {
        socket.destroy(new Error(`${name} answered more than ${REPLY_LIMIT_BYTES} bytes`));
        return;
      }
      const end = chunk.indexOf(10);
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
      if (end < 0) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
      socket.destroy();
    });
    socket.once('close', () => reject(new Error(`the connection closed on ${name}`)));
  });
}

/** One tool call over the driver's private socket (newline-delimited JSON). */
export async function callDriver(
  socketPath: string,
  name: string,
  args: Record<string, unknown>,
): Promise<DriverReply> {
  const request = { method: 'call', name, args };
  return parseReply(await askSocket(socketPath, name, request, CALL_TIMEOUT_MS));
}

/** Resolves when the driver has written its pid and opened its socket. */
async function driverReady(directory: string, paths: DriverPaths): Promise<number> {
  const signal = AbortSignal.timeout(START_TIMEOUT_MS);
  const ready = async () => {
    const written = await Promise.all([
      readFile(paths.pidFile, 'utf8'),
      stat(paths.socket).then((entry) => entry.isSocket()),
    ]).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null; // Not written yet; the watcher fires again.
      throw error;
    });
    const pid = Number(written?.[0].trim());
    return written?.[1] && Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  };
  return new Promise((resolve, reject) => {
    const watcher = watch(directory, { signal });
    const settle = (finish: () => void) => {
      watcher.close();
      signal.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = () =>
      settle(() => reject(new Error(`cua-driver did not start; see ${paths.log}`)));
    const check = () =>
      ready().then(
        (pid) => pid !== null && settle(() => resolve(pid)),
        (error: unknown) => settle(() => reject(error)),
      );
    signal.addEventListener('abort', onAbort, { once: true });
    watcher.on('error', (error) => {
      if (!signal.aborted) settle(() => reject(error));
    });
    watcher.on('change', check);
    void check();
  });
}

/**
 * Start the driver through LaunchServices, so macOS checks CuaDriver's own permissions and
 * not the node service's. It is therefore not our child: the pid file is how we own it.
 */
export async function startDriver(
  app: string,
  directory: string,
  paths: DriverPaths,
): Promise<ProcessIdentity> {
  await run('/usr/bin/open', [
    '-n',
    '-g',
    '--stdout',
    paths.log,
    '--stderr',
    paths.log,
    ...Object.entries(DRIVER_ENV).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    app,
    '--args',
    'serve',
    '--socket',
    paths.socket,
    '--pid-file',
    paths.pidFile,
    '--permission-mode',
    'bounded',
    '--capability-manifest',
    paths.manifest,
    '--approve-capability-manifest',
    '--no-permissions-gate',
    '--no-automation-prompts',
    '--no-overlay',
  ]);
  const identity = await processIdentity(await driverReady(directory, paths));
  if (!identity || path.basename(identity.executable) !== 'cua-driver')
    throw new Error('the started process is not cua-driver');
  return identity;
}

/** Calls `exited` once when the driver goes away: it keeps this connection open until then. */
export function watchDriver(socketPath: string, exited: () => void): () => void {
  const socket = net.connect(socketPath);
  // `close` follows every error and says the same thing.
  socket.on('error', (error) => console.warn(`[computer-use] driver watch: ${error.message}`));
  socket.once('close', exited);
  return () => {
    socket.off('close', exited);
    socket.destroy();
  };
}

const DRIVER_IN_APP = '/CuaDriver.app/Contents/MacOS/cua-driver';

/**
 * Every driver serving our socket. A driver whose start failed half way, or whose node service
 * crashed, may have no usable pid file, so its own executable and arguments identify it. A shell
 * or a search that only mentions them is another executable and does not match.
 */
export async function runningDrivers(paths: DriverPaths): Promise<ProcessIdentity[]> {
  const listed = await run('/bin/ps', ['-axww', '-o', 'pid=,args=']);
  const serving = `${DRIVER_IN_APP} serve --socket ${paths.socket} --pid-file ${paths.pidFile} `;
  const found = await Promise.all(
    listed
      .split('\n')
      .filter((line) => line.includes(serving))
      .map(async (line) => {
        const [, pid, args] = /^\s*(\d+)\s(.*)$/.exec(line) ?? [];
        const identity = await processIdentity(Number(pid));
        const executable = identity?.executable;
        return executable?.endsWith(DRIVER_IN_APP) &&
          args.startsWith(`${executable}${serving.slice(DRIVER_IN_APP.length)}`)
          ? identity
          : null;
      }),
  );
  return found.filter((entry) => entry !== null);
}

/**
 * Revoke, then stop, then confirm the exit. `revoke --all` alone leaves the process running.
 * A driver that ignores both is killed. True once it is gone. Only the driver a lease recorded
 * is asked through its own executable; any other one is just ended.
 */
export async function stopDriver(
  driver: ProcessIdentity,
  paths: DriverPaths,
  recorded: ProcessIdentity | undefined,
): Promise<boolean> {
  if (driver.pid !== recorded?.pid || driver.start !== recorded.start)
    return endProcess(driver, STOP_TIMEOUT_MS);
  if (await isSameProcess(driver)) {
    const steps = [
      ['revoke', '--all', '--socket', paths.socket],
      ['stop', '--socket', paths.socket, '--expected-pid', String(driver.pid)],
    ];
    for (const args of steps) {
      try {
        await run(driver.executable, args, { env: DRIVER_ENV, timeoutMs: STOP_TIMEOUT_MS });
      } catch (error) {
        // Not final: the pid check below ends a driver that no longer answers.
        console.warn(`[computer-use] driver ${args[0]} failed: ${(error as Error).message}`);
      }
    }
    if (!(await exitedWithin(driver, STOP_TIMEOUT_MS)) && !(await endProcess(driver, 0)))
      return false;
  }
  return true;
}

export async function removeDriverFiles(paths: DriverPaths): Promise<void> {
  const files = [paths.socket, `${paths.socket}.lock`, paths.pidFile, paths.manifest];
  await Promise.all(files.map((file) => rm(file, { force: true })));
}
