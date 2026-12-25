// Process lifecycle for proofs that start their own gateway and node: each workspace process runs
// detached in its own group with its log in the evidence directory, is stopped by group (SIGKILL
// after 5 s), and the proof's cleanup runs once on its normal exit or on SIGINT/SIGTERM. A
// cancelled recipe SIGKILLs the proof's own group within a second, so a reaper outside that group
// finishes the cleanup whenever the proof dies before it. `startIsolatedStack` starts the usual
// gateway and node on a fixture root.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync } from 'node:fs';
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  GatewayClient,
  GatewayConnectionError,
  type GatewayConnection,
} from '../../../packages/cli/src/gateway-client.js';
import { testGatewayIdentity } from '../../lib/test-gateway-identity-source.mjs';

// Set once cleanup begins. A signal can land while the proof is still starting processes; one
// started after cleanup checked for it would outlive the proof.
let stopping = false;

export async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

/** `yarn workspace <name> start` from `root`, logging to `<evidence>/<log>`. */
export function startWorkspaceProcess(
  options: { root: string; evidence: string; env: NodeJS.ProcessEnv },
  workspace: string,
  log: string,
): ChildProcess {
  if (stopping) throw new Error(`The isolated stack is stopping; ${workspace} was not started`);
  const fd = openSync(path.join(options.evidence, log), 'w', 0o600);
  const child = spawn('yarn', ['workspace', workspace, 'start'], {
    cwd: options.root,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: options.env,
  });
  closeSync(fd);
  return child;
}

/** Every process on this host. */
export function listProcesses(): Array<{ pid: number; ppid: number; command: string }> {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }));
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, 'exit');
  process.kill(-child.pid, 'SIGTERM');
  if (!(await Promise.race([stopped.then(() => true), delay(5000).then(() => false)]))) {
    process.kill(-child.pid, 'SIGKILL');
    await stopped;
  }
}

export async function poll<T>(
  description: string,
  read: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(500);
  }
}

/**
 * Stops every process that names this fixture (supervisor, host and runner; all detached), and
 * removes the fixture only once a process list shows none is left. Normal exit and the reaper run
 * the same command. The path is matched as plain text, and passed in the environment so the
 * command does not match itself.
 */
export function fixtureTeardown(fixture: string) {
  const [shell, ...args] = [
    '/bin/sh',
    '-c',
    `owned() {
  all=$(ps -axwwo pid=,command=) && [ -n "$all" ] || return 1
  printf '%s\\n' "$all" | awk 'index($0, ENVIRON["FIXTURE"]) { print $1 }'
}
signal=TERM
i=0
while :; do
  left=$(owned) || { echo 'cannot list processes' >&2; exit 1; }
  [ -z "$left" ] && break
  [ $i -ge 32 ] && { echo "still running:" $left >&2; exit 1; }
  # A failed kill means the process just exited; the next list decides.
  [ $i -eq 0 ] || [ $i -eq 20 ] && { kill -$signal $left 2>/dev/null; signal=KILL; }
  i=$((i + 1))
  sleep 0.25
done
rm -rf "$FIXTURE"`,
  ];
  const env = { PATH: '/usr/bin:/bin', FIXTURE: fixture };
  return {
    argv: [shell!, ...args],
    env,
    run: () => execFileSync(shell!, args, { env, stdio: 'pipe' }),
  };
}

/**
 * Returns `cleanup` made idempotent. A signal runs it too, then fails the proof, so an
 * interrupted proof still stops everything it started.
 */
export function cleanupOnExit(cleanup: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  const run = () => {
    stopping = true;
    return (running ??= cleanup());
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      process.stderr.write(`${signal}: stopping the isolated stack\n`);
      void run()
        .catch((error: unknown) => process.stderr.write(`Cleanup failed: ${String(error)}\n`))
        .finally(() => process.exit(1));
    });
  return run;
}

type ReaperEntry =
  | { kind: 'group'; value: number }
  | { kind: 'command'; value: { argv: string[]; env: NodeJS.ProcessEnv } }
  | { kind: 'path'; value: string }
  | { kind: 'done' };

// Runs in its own process group. Its stdin is a pipe from the proof: an entry per owned resource,
// then 'done' once the proof cleaned up itself. If the pipe closes first, the proof died (a recipe
// cancel's SIGKILL included): stop the groups, run the commands, remove the paths.
const REAPER = String.raw`
const { execFileSync } = require('node:child_process');
const { rmSync } = require('node:fs');
const plan = { group: [], command: [], path: [] };
let done = false;
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  for (let end; (end = pending.indexOf('\n')) >= 0; pending = pending.slice(end + 1)) {
    const entry = JSON.parse(pending.slice(0, end));
    if (entry.kind === 'done') done = true;
    else plan[entry.kind].push(entry.value);
  }
});
process.stdin.on('end', () => {
  if (done) return;
  const signal = (name) => {
    // ESRCH is the only expected failure: that group already exited.
    for (const group of plan.group) try { process.kill(-group, name); } catch {}
  };
  signal('SIGTERM');
  setTimeout(() => {
    signal('SIGKILL');
    for (const { argv, env } of plan.command)
      // The expected failure is a server that is already gone; there is nowhere to report others.
      try { execFileSync(argv[0], argv.slice(1), { env, stdio: 'ignore', timeout: 10000 }); } catch {}
    for (const path of plan.path) rmSync(path, { recursive: true, force: true });
  }, 3000);
});
`;

export interface Reaper {
  /** A detached process group to stop if the proof dies. */
  group(pid: number | undefined): void;
  command(argv: string[], env: NodeJS.ProcessEnv): void;
  path(path: string): void;
  /** The proof stopped everything itself: the reaper exits without touching anything. */
  done(): void;
}

export function startReaper(): Reaper {
  const reaper = spawn(process.execPath, ['-e', REAPER], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  reaper.unref();
  const pipe = reaper.stdin as Socket;
  pipe.unref();
  const send = (entry: ReaperEntry) => pipe.write(`${JSON.stringify(entry)}\n`);
  return {
    group: (pid) => {
      if (pid) send({ kind: 'group', value: pid });
    },
    command: (argv, env) => send({ kind: 'command', value: { argv, env } }),
    path: (path) => send({ kind: 'path', value: path }),
    done: () => {
      send({ kind: 'done' });
      pipe.end();
    },
  };
}

/** Makes `dir` a shared clone of `root` with its code linked in, for a fixture root or a slot. */
export async function linkCheckout(
  root: string,
  dir: string,
  note: string,
  options: { packageManager?: boolean } = {},
): Promise<void> {
  execFileSync('git', ['clone', '--shared', '--no-checkout', root, dir], { stdio: 'pipe' });
  // Support bundles reject paths resolving outside FARMSLOT_ROOT. Keep framework scripts
  // inside the fixture too, including newly added support paths, without weakening that guard.
  await cp(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  for (const entry of ['services', 'packages', 'node_modules'])
    await symlink(path.join(root, entry), path.join(dir, entry));
  // The launch preflight checks a slot's package manager the way a worker would run it. A fixture
  // whose slots PREPARE for real has none: PREPARE would install this repo's dependencies.
  if (options.packageManager !== false)
    for (const entry of ['package.json', '.yarnrc.yml', '.yarn', 'yarn.lock', '.nvmrc'])
      if (existsSync(path.join(root, entry)))
        await symlink(path.join(root, entry), path.join(dir, entry));
  await writeFile(path.join(dir, 'CLAUDE.md'), `# ${note}\n`);
}

/**
 * A minimal CLI distribution of `root`'s own sources under the fixture. Task initialization pins
 * it, so the proof neither needs an installed farmslot nor runs another revision of it. Returns the
 * executable for FARMSLOT_CLI.
 */
export async function installCheckoutCli(root: string, fixture: string): Promise<string> {
  const distribution = path.join(fixture, 'installation');
  const cli = path.join(distribution, 'packages/cli');
  const runtime = path.join(distribution, 'packages/agent-runtime');
  await mkdir(cli, { recursive: true });
  await mkdir(runtime, { recursive: true });
  await writeFile(path.join(distribution, 'yarn.lock'), '');
  await writeFile(path.join(distribution, 'DEPLOYED-REVISION.json'), '{}');
  const copy = (from: string, to: string) =>
    cp(from, to, { recursive: true, filter: (file) => !file.endsWith('.test.ts') });
  const runtimeSource = path.join(root, 'packages/agent-runtime');
  await copyFile(path.join(runtimeSource, 'package.json'), path.join(runtime, 'package.json'));
  for (const dir of ['src', 'scripts', 'bin'])
    await copy(path.join(runtimeSource, dir), path.join(runtime, dir));
  for (const dir of ['src', 'bin'])
    await copy(path.join(root, 'packages/cli', dir), path.join(cli, dir));
  await writeJson(path.join(cli, 'package.json'), {
    name: '@farmslot/cli',
    version: '1.0.0',
    type: 'module',
  });
  const config = JSON.parse(
    await readFile(path.join(root, 'packages/cli/tsconfig.json'), 'utf8'),
  ) as { extends?: string; compilerOptions: { paths: Record<string, string[]> } };
  config.extends = path.join(root, 'apps/command-center/tsconfig.base.json');
  const { paths } = config.compilerOptions;
  for (const [name, entries] of Object.entries(paths))
    paths[name] = entries.map((entry) => path.resolve(root, 'packages/cli', entry));
  paths['@farmslot/agent-runtime'] = [path.join(runtime, 'src/index.ts')];
  paths['@farmslot/agent-runtime/*'] = [path.join(runtime, 'src/*')];
  await writeJson(path.join(cli, 'tsconfig.json'), config);
  return path.join(cli, 'bin/farmslot.mjs');
}

/** Replace the fixture's symlinked path with a real copy, splitting symlinked parents into real dirs. */
export async function materialize(root: string, fixture: string, relative: string) {
  const parts = relative.split('/');
  if (!existsSync(path.join(root, relative))) return;
  let current = fixture;
  for (let index = 0; index < parts.length; index++) {
    const next = path.join(current, parts[index]!);
    const source = path.join(root, ...parts.slice(0, index + 1));
    const stat = await lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (index === parts.length - 1) {
      if (stat?.isSymbolicLink()) await unlink(next);
      if (!stat || stat.isSymbolicLink())
        await cp(source, next, { recursive: true, dereference: true });
    } else if (stat?.isSymbolicLink()) {
      await unlink(next);
      await mkdir(next);
      for (const entry of await readdir(source))
        await symlink(path.join(source, entry), path.join(next, entry));
    }
    current = next;
  }
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

/** Writes `file` whole: a temporary file renamed into place. */
export async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  await writeFile(pending, content);
  await rename(pending, file);
}

/** Writes `file` whole unless it exists, even if it appears meanwhile; false when it does. */
export async function publishIfAbsent(file: string, content: string): Promise<boolean> {
  await mkdir(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  await writeFile(pending, content);
  try {
    await link(pending, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  } finally {
    await rm(pending, { force: true });
  }
}

/** Connects to a gateway that is starting on `url`, failing at once if its process exits. */
export async function connectGateway(options: {
  url: string;
  token: string;
  gateway: ChildProcess;
  log: string;
  budgetMs: number;
}): Promise<GatewayConnection> {
  const { gateway, log } = options;
  const client = new GatewayClient({
    url: options.url,
    timeout: 30_000,
    credential: { token: options.token },
  });
  return poll(
    'the isolated gateway',
    async () => {
      if (gateway.exitCode !== null)
        throw new Error(`Isolated gateway exited (${gateway.exitCode}); see ${log}`);
      try {
        return await client.connect();
      } catch (error) {
        // Connection refusal is expected while the gateway starts on its isolated port.
        if (!(error instanceof GatewayConnectionError)) throw error;
        return undefined;
      }
    },
    options.budgetMs,
  );
}

/** A node principal for `machine` and the credential its node connects with. */
export async function issueNodeCredential(
  connection: GatewayConnection,
  machine: string,
  displayName: string,
): Promise<{ principalId: string; secret: string }> {
  const { principal } = await connection.call<{ principal: { id: string } }>('principal.create', {
    subject: { type: 'node', machine, displayName },
    roles: [],
  });
  const { secret } = await connection.call<{ secret: string }>('credential.issue', {
    principalId: principal.id,
    displayName,
  });
  return { principalId: principal.id, secret };
}

/** What the proof's cleanup stops; `startIsolatedStack` records each part as it starts. */
export interface IsolatedStackParts {
  gateway?: ChildProcess;
  node?: ChildProcess;
  connection?: GatewayConnection;
}

/**
 * Starts the proof's gateway on `fixture` (its projects, pool, runs, dispatch queue and home) and,
 * given `node`, that machine's node on its own credential. Each part goes into `parts` and the
 * reaper as it starts, so cleanup stops it even when startup fails or is interrupted.
 */
export async function startIsolatedStack(
  options: {
    root: string;
    evidence: string;
    env: NodeJS.ProcessEnv;
    fixture: string;
    reaper?: Reaper;
    gatewayEnv?: NodeJS.ProcessEnv;
    node?: { machine: string; env?: NodeJS.ProcessEnv };
  },
  parts: IsolatedStackParts,
): Promise<{ connection: GatewayConnection; port: number; token: string }> {
  const { root, evidence, env, fixture } = options;
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const token = testGatewayIdentity(path.join(fixture, 'home'), url);
  const start = (workspace: string, log: string, extra: NodeJS.ProcessEnv) => {
    const child = startWorkspaceProcess(
      { root, evidence, env: { ...env, ...extra } },
      workspace,
      log,
    );
    options.reaper?.group(child.pid);
    return child;
  };
  const gateway = (parts.gateway = start('@farmslot/gateway', 'gateway.log', {
    FARMSLOT_ROOT: fixture,
    FARMSLOT_HOME: path.join(fixture, 'home'),
    FARMSLOT_PROJECTS_DIR: path.join(fixture, 'projects'),
    FARMSLOT_POOL_DIR: path.join(fixture, 'pool'),
    FARMSLOT_RUNS_DIR: path.join(fixture, 'runs'),
    FARMSLOT_DISPATCH_QUEUE_FILE: path.join(fixture, 'queue.json'),
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: String(port),
    FARMSLOT_GATEWAY_PROFILE: 'proof',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
    ...options.gatewayEnv,
  }));
  const connection = (parts.connection = await connectGateway({
    url,
    token,
    gateway,
    log: 'gateway.log',
    budgetMs: 60_000,
  }));
  if (options.node) {
    const { machine } = options.node;
    const credential = await issueNodeCredential(connection, machine, `${machine} fixture node`);
    const nodeRoot = path.join(fixture, 'node');
    await mkdir(nodeRoot, { recursive: true });
    parts.node = start('@farmslot/node', 'node.log', {
      FARMSLOT_ROOT: nodeRoot,
      FARMSLOT_HOME: path.join(nodeRoot, 'home'),
      FARMSLOT_NODE_TOKEN: credential.secret,
      GATEWAY_URL: url,
      MACHINE_NAME: machine,
      SCREEN_CONTROL_SOCKET: path.join(fixture, 'screen.sock'),
      ...options.node.env,
    });
  }
  return { connection, port, token };
}
