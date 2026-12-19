// One `idb_companion` per simulator, spoken to over gRPC on a private Unix socket (ADR-081 §4.3):
// `<nodeStateDir>/idb/` is 0700, the socket 0600, and there is never a TCP listener. Only builds
// verified against the hand-written codec are accepted. Holders share a process by reference.

import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import http2 from 'node:http2';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { DeviceControlRefusal } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { resolveLoginEnvironment } from './exec.js';
import { decodeScreenPoints, grpcFrame, grpcUnframe, type PointSize } from './idb-hid-codec.js';

const run = promisify(execFile);

/** `idb_companion --version` of every build the codec and HID behaviour were verified on. */
const VERIFIED_BUILDS: ReadonlyArray<{ build_date: string; build_time: string }> = [
  // Homebrew facebook/fb/idb-companion 1.5.0.b3.
  { build_date: 'Aug 19 2026', build_time: '14:00:24' },
];
const VERSION_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_000;
const STDERR_TAIL_BYTES = 2_048;
/** `sockaddr_un.sun_path` is 104 bytes on macOS, NUL included. */
const MAX_SOCKET_PATH_BYTES = 103;
const SOCKET_PREFIX = 'fsidb-';

const unavailable = (message: string) => new DeviceControlRefusal('INPUT_UNAVAILABLE', message);

async function companionCommand(): Promise<{ file: string; env: NodeJS.ProcessEnv }> {
  const login = await resolveLoginEnvironment();
  // launchd gives the node a PATH without Homebrew.
  const PATH = [login.PATH, process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin']
    .filter(Boolean)
    .join(':');
  return { file: 'idb_companion', env: { ...process.env, ...login, PATH } };
}

/** Why input is not available here, or null when the installed build is a verified one. */
export async function idbCompanionProblem(): Promise<string | null> {
  const { file, env } = await companionCommand();
  let version: { build_date?: unknown; build_time?: unknown };
  try {
    const { stdout } = await run(file, ['--version'], { env, timeout: VERSION_TIMEOUT_MS });
    version = JSON.parse(stdout) as typeof version;
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (missing) return 'idb_companion is not installed on this machine.';
    return `idb_companion --version failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const verified = VERIFIED_BUILDS.some(
    (build) => build.build_date === version.build_date && build.build_time === version.build_time,
  );
  return verified
    ? null
    : `idb_companion build ${String(version.build_date)} ${String(version.build_time)} is not verified for input.`;
}

/** A companion outlives a node that was SIGKILLed; its socket name carries that node's pid. */
async function killOrphanCompanions(): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await run('pgrep', ['-fl', `grpc-domain-sock .*/${SOCKET_PREFIX}[0-9]+-`]));
  } catch (error) {
    // pgrep exits 1 when nothing matches: there is no companion at all.
    if ((error as { code?: unknown }).code === 1) return;
    throw error;
  }
  for (const line of stdout.split('\n')) {
    const match = new RegExp(`^(\\d+) .*/${SOCKET_PREFIX}(\\d+)-[0-9a-f]+\\.sock`).exec(line);
    if (match && !processAlive(Number(match[2]))) process.kill(Number(match[1]), 'SIGTERM');
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: gone. EPERM: alive under another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `dispose` removes what this call created; a long state dir falls back to a private tmp dir. */
export async function privateSocketPath(
  stateDir = path.dirname(currentFarmPaths('node').state.nodeLink),
): Promise<{ socket: string; dispose(): Promise<void> }> {
  const name = `${SOCKET_PREFIX}${process.pid}-${randomBytes(3).toString('hex')}.sock`;
  const socket = path.join(stateDir, 'idb', name);
  if (Buffer.byteLength(socket) <= MAX_SOCKET_PATH_BYTES) {
    await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(socket), 0o700);
    return { socket, dispose: () => rm(socket, { force: true }) };
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'fsidb-'));
  return {
    socket: path.join(dir, name),
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}

/** One client-streaming `hid` call. Writing keeps it open; `finish` waits for the device's ack. */
export class HidStream {
  private failure: Error | null = null;
  private readonly settled: Promise<void>;

  constructor(
    private readonly stream: http2.ClientHttp2Stream,
    onData?: (chunk: Buffer) => void,
  ) {
    let status: string | undefined;
    let detail = '';
    const readStatus = (headers: http2.IncomingHttpHeaders) => {
      if (headers['grpc-status'] === undefined) return;
      status = String(headers['grpc-status']);
      detail = String(headers['grpc-message'] ?? '');
    };
    // A call refused outright carries its status in the headers, any other in the trailers.
    stream.on('response', readStatus);
    stream.on('trailers', readStatus);
    stream.on('data', (chunk: Buffer) => onData?.(chunk));
    stream.on('error', (error: Error) => {
      this.failure ??= unavailable(`idb call failed: ${error.message}`);
    });
    this.settled = new Promise((resolve) => {
      stream.once('close', () => {
        if (status !== '0') {
          this.failure ??= unavailable(`idb returned gRPC status ${status ?? 'none'} ${detail}`);
        }
        resolve();
      });
    });
  }

  write(event: Buffer): void {
    if (this.failure) throw this.failure;
    if (!this.stream.writable) throw unavailable('the idb call is closed');
    this.stream.write(grpcFrame(event));
  }

  async finish(): Promise<void> {
    this.stream.setTimeout(CALL_TIMEOUT_MS, () => {
      this.failure ??= unavailable(`idb did not answer within ${CALL_TIMEOUT_MS} ms`);
      this.stream.close(http2.constants.NGHTTP2_CANCEL);
    });
    this.stream.end();
    await this.settled;
    if (this.failure) throw this.failure;
  }
}

export class IdbCompanion {
  private constructor(
    readonly udid: string,
    private readonly child: ChildProcess,
    private readonly session: http2.ClientHttp2Session,
    private readonly dispose: () => Promise<void>,
  ) {}

  static async start(udid: string): Promise<IdbCompanion> {
    const problem = await idbCompanionProblem();
    if (problem) throw unavailable(problem);
    await killOrphanCompanions();
    const { file, env } = await companionCommand();
    const { socket, dispose } = await privateSocketPath();
    const child = spawn(
      'sh',
      [
        '-c',
        'umask 177; exec "$0" --udid "$1" --grpc-domain-sock "$2" --log-level info --terminate-offline true',
        file,
        udid,
        socket,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      await companionReady(child, socket);
    } catch (error) {
      await stopChild(child);
      await dispose();
      throw error;
    }
    const session = http2.connect('http://localhost', { createConnection: () => connect(socket) });
    // A broken session fails every open stream, and those report it to their callers.
    session.on('error', (error: Error) => console.warn(`[idb] ${udid} session: ${error.message}`));
    return new IdbCompanion(udid, child, session, dispose);
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null && !this.session.closed;
  }

  private request(method: string, onData?: (chunk: Buffer) => void): HidStream {
    if (!this.alive) throw unavailable('idb_companion is no longer running');
    const stream = this.session.request({
      ':method': 'POST',
      ':path': `/idb.CompanionService/${method}`,
      'content-type': 'application/grpc+proto',
      te: 'trailers',
    });
    return new HidStream(stream, onData);
  }

  openHid(): HidStream {
    return this.request('hid');
  }

  async sendHid(events: readonly Buffer[]): Promise<void> {
    const stream = this.openHid();
    for (const event of events) stream.write(event);
    await stream.finish();
  }

  async screenPoints(): Promise<PointSize> {
    const chunks: Buffer[] = [];
    const call = this.request('describe', (chunk) => chunks.push(chunk));
    call.write(Buffer.alloc(0));
    await call.finish();
    return decodeScreenPoints(grpcUnframe(Buffer.concat(chunks)));
  }

  async close(): Promise<void> {
    this.session.destroy();
    await stopChild(this.child);
    await this.dispose();
  }
}

/** The companion prints one JSON line naming its socket once it accepts calls. */
async function companionReady(child: ChildProcess, socket: string): Promise<void> {
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES);
  });
  const line = await new Promise<string>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(
      () => reject(unavailable(`idb_companion was not ready within ${START_TIMEOUT_MS} ms`)),
      START_TIMEOUT_MS,
    );
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(unavailable(`idb_companion could not start: ${error.message}`));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(unavailable(`idb_companion exited (${code ?? signal}): ${stderr.trim()}`));
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const end = stdout.indexOf('\n');
      if (end === -1) return;
      clearTimeout(timer);
      resolve(stdout.slice(0, end));
    });
  });
  const ready = JSON.parse(line) as { grpc_path?: unknown };
  if (ready.grpc_path !== socket) {
    throw unavailable(`idb_companion reported another endpoint: ${line}`);
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
  await exited;
  clearTimeout(timer);
}

// ─── shared by reference ───

const companions = new Map<string, { starting: Promise<IdbCompanion>; holders: number }>();

/** Every successful acquire needs one `releaseIdbCompanion`; the last one stops the process. */
export async function acquireIdbCompanion(udid: string): Promise<IdbCompanion> {
  const existing = companions.get(udid);
  if (existing) {
    const companion = await existing.starting;
    if (companion.alive && companions.get(udid) === existing) {
      existing.holders++;
      return companion;
    }
    if (companions.get(udid) === existing) {
      companions.delete(udid);
      await companion.close();
    }
    return acquireIdbCompanion(udid);
  }
  const entry = { starting: IdbCompanion.start(udid), holders: 1 };
  companions.set(udid, entry);
  try {
    return await entry.starting;
  } catch (error) {
    if (companions.get(udid) === entry) companions.delete(udid);
    throw error;
  }
}

export async function releaseIdbCompanion(companion: IdbCompanion): Promise<void> {
  const entry = companions.get(companion.udid);
  if (entry && (await entry.starting) === companion) {
    entry.holders--;
    if (entry.holders > 0) return;
    companions.delete(companion.udid);
  }
  await companion.close();
}
