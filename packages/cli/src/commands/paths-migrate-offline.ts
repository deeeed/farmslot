/** Proof that no gateway, node or native chat host is using either home of a migration. */
import { execFile } from 'node:child_process';
import { readFile, readlink, realpath } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { TERMINAL_RUN_STATUSES } from '@farmslot/protocol/contracts/runs';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { expandHome } from '@farmslot/protocol/node/farmslot-home';

import { children, hasCode, info, within } from './paths-migrate-io.js';
import type { MigrationPlan } from './paths-migrate-plan.js';
import { json, record, translate } from './paths-migrate-rewrite.js';

const run = promisify(execFile);
/** Command lines by process id. Worker prompts can make these long. */
type Processes = Map<number, string>;

const SERVICE_ENTRY = /(?:^|\s)((?:\S*\/)?(?:src|dist)\/index\.[cm]?[jt]s)(?=\s|$)/;
const NATIVE_ENTRY = /(?:^|[\s/])native\/(host|supervisor)\.[cm]?[jt]s\s+(.+)$/;
const CLI_RUNTIME = /(?:^|\/)(?:node|bun|tsx|farmslot)(?:\s|$)/;
const SERVICE_PACKAGE = /^@farmslot\/(?:node|gateway)(?:-|$)/;

async function runningProcesses(): Promise<Processes> {
  const { stdout } = await run('ps', ['-axww', '-o', 'pid=', '-o', 'command='], {
    maxBuffer: 256 << 20,
  });
  const result: Processes = new Map();
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match && Number(match[1]) !== process.pid) result.set(Number(match[1]), match[2]);
  }
  return result;
}
async function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error(`Cannot establish offline state on port ${port}`));
    });
    socket.once('error', (error) => {
      if (hasCode(error, 'ECONNREFUSED')) resolve(false);
      else reject(error);
    });
  });
}

/** Bare id, `<pid>:<token>` or a JSON claim: the three forms Farmslot has written. */
async function lockOwner(file: string): Promise<number> {
  const raw = (await readFile(file, 'utf8')).trim();
  const pid = Number((/^(\d+)(?::|$)/.exec(raw) ?? /^\{.*?"pid"\s*:\s*(\d+)/s.exec(raw))?.[1]);
  if (!Number.isInteger(pid) || pid <= 0)
    throw new Error(`Cannot establish offline state from lock: ${file}`);
  return pid;
}
/** Only files Farmslot itself writes. Checkouts below these roots own `*.lock` files too. */
async function assertLocksFree(plan: MigrationPlan, processes: Processes): Promise<void> {
  const homes = new Set([plan.sourceHome, plan.targetHome]);
  const services = new Set([plan.legacy.state.gatewayLock]);
  const commands = new Set<string>();
  const presence: string[] = [];
  for (const home of homes) {
    services.add(path.join(home, 'state', 'gateway.lock'));
    for (const directory of ['', 'config', 'node-link', 'state/node-link'])
      for (const name of ['gateway.pid', 'node.pid'])
        services.add(path.join(home, directory, name));
    for (const directory of ['', 'config']) {
      for (const name of ['credentials.lock', 'auth-setup.lock'])
        commands.add(path.join(home, directory, name));
      presence.push(...(await children(path.join(home, directory, 'gateways.live'))));
    }
  }
  for (const runs of runDirectories(plan))
    for (const file of await children(runs))
      if (/^gateway-.*\.pid$/.test(path.basename(file))) services.add(file);
  // A recorded id can outlive its process and be reused, so its owner must look like the writer.
  for (const file of [...services, ...commands]) {
    if (!(await info(file))?.isFile()) continue;
    const pid = await lockOwner(file);
    const command = processes.get(pid) ?? '';
    if (commands.has(file) ? CLI_RUNTIME.test(command) : await isService(pid, command))
      throw new Error(`Instance gateway or node is running (pid ${pid}): ${file}`);
  }
  for (const file of presence) {
    if (!file.endsWith('.json')) continue;
    const value = await json(file);
    if (
      record(value) &&
      typeof value.pid === 'number' &&
      (await isService(value.pid, processes.get(value.pid) ?? ''))
    )
      throw new Error(`Instance gateway is running (pid ${value.pid}): ${file}`);
  }
}
function runDirectories(plan: MigrationPlan): Set<string> {
  const { runs } = plan.legacy.state;
  return new Set([runs, translate(runs, plan.mappings)]);
}
/** Runs under `archive/` are history whatever their last status was. */
async function assertRunsTerminal(plan: MigrationPlan): Promise<void> {
  for (const runs of runDirectories(plan))
    for (const file of await children(runs)) {
      if (!file.endsWith('.json') || !(await info(file))?.isFile()) continue;
      const value = await json(file);
      if (
        record(value) &&
        typeof value.id === 'string' &&
        path.basename(file) === `${value.id}.json` &&
        !TERMINAL_RUN_STATUSES.some((status) => status === value.status)
      )
        throw new Error(`Non-terminal run ${value.id}: ${String(value.status)}`);
    }
}

type Environment = (name: string) => string[];
/** A process's initial environment; `gone` once it exited, undefined when it is not readable. */
async function environment(
  pid: number,
  command: string,
): Promise<Environment | 'gone' | undefined> {
  if (process.platform === 'linux') {
    let entries: string[];
    try {
      entries = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
    } catch (error) {
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ESRCH')) return 'gone';
      if (hasCode(error, 'EACCES') || hasCode(error, 'EPERM')) return undefined;
      throw error;
    }
    return (name) =>
      entries.filter((entry) => entry.startsWith(`${name}=`)).map((e) => e.slice(name.length + 1));
  }
  let output: string;
  try {
    output = (
      await run('ps', ['-Eww', '-p', String(pid), '-o', 'command='], { maxBuffer: 64 << 20 })
    ).stdout.trimEnd();
  } catch (error) {
    // ps exits 1 without output when the process no longer exists.
    if (error instanceof Error && 'code' in error && error.code === 1) return 'gone';
    throw error;
  }
  const values = output.startsWith(command) ? output.slice(command.length) : '';
  if (!values.trim()) return undefined;
  // Values are space separated and unquoted: report every candidate rather than guess one.
  return (name) =>
    [...values.matchAll(new RegExp(` ${name}=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)`, 'g'))].map(
      (match) => match[1],
    );
}
async function realFile(file: string): Promise<string> {
  return (await info(file)) ? realpath(file) : path.resolve(file);
}
/** A process's own working directory; undefined when it cannot be read. */
async function workingDirectory(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') return await readlink(`/proc/${pid}/cwd`);
    const { stdout } = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
    return /^n(\/.*)$/m.exec(stdout)?.[1];
  } catch (error) {
    // The process exited, or belongs to another user. The caller treats both as unknown.
    if (error instanceof Error && 'code' in error) return undefined;
    throw error;
  }
}
/** Resolve a path as the process itself does, not relative to this command. */
async function processPath(pid: number, value: string): Promise<string | undefined> {
  const expanded = expandHome(value.trim());
  if (path.isAbsolute(expanded)) return realFile(expanded);
  const directory = await workingDirectory(pid);
  return directory && realFile(path.join(directory, expanded));
}
/** The Farmslot package an entrypoint belongs to, or undefined when no manifest identifies it. */
async function entryPackage(
  pid: number,
  entry: string,
  env: Environment,
): Promise<string | undefined> {
  const file = await processPath(pid, entry);
  if (file) {
    const manifest = path.join(file, '../../package.json');
    try {
      const value = await json(manifest);
      if (record(value) && typeof value.name === 'string') return value.name;
    } catch (error) {
      // No readable manifest identifies this code; the caller then judges it by environment.
      if (
        !(error instanceof SyntaxError) &&
        !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].some((code) => hasCode(error, code))
      )
        throw error;
    }
  }
  return env('npm_package_name')[0];
}
async function usesHome(
  pid: number,
  env: Environment,
  homes: Set<string>,
  explicit: boolean,
): Promise<boolean> {
  let selected = env('FARMSLOT_HOME').filter((value) => value.trim());
  if (!selected.length && !explicit) {
    const fallback = path.relative(homedir(), currentFarmPaths('node', {}).home);
    const users = env('HOME');
    selected = (users.length ? users : [homedir()]).map((user) => path.join(user, fallback));
  }
  for (const value of selected) {
    const home = await processPath(pid, value);
    // A home that cannot be resolved may be this one.
    if (!home || homes.has(home)) return true;
  }
  return false;
}
/** Whether a recorded id still belongs to a gateway or node. Unidentified code may be one. */
async function isService(pid: number, command: string): Promise<boolean> {
  const entry = SERVICE_ENTRY.exec(command)?.[1];
  if (!entry) return false;
  const env = await environment(pid, command);
  if (env === 'gone') return false;
  const owner = await entryPackage(pid, entry, env ?? (() => []));
  return owner === undefined || SERVICE_PACKAGE.test(owner);
}
/** A gateway or node of these homes, wherever it is installed. */
async function serviceUsesHome(pid: number, command: string, homes: Set<string>): Promise<boolean> {
  const entry = SERVICE_ENTRY.exec(command)?.[1];
  if (!entry) return false;
  const env = await environment(pid, command);
  if (env === 'gone') return false;
  const owner = await entryPackage(pid, entry, env ?? (() => []));
  if (owner !== undefined && !SERVICE_PACKAGE.test(owner)) return false;
  // Unidentified code counts only when its environment names the home; an unreadable
  // environment of a known Farmslot service cannot prove the home is free.
  if (!env) return owner !== undefined;
  return usesHome(pid, env, homes, owner === undefined);
}
async function assertProcessesStopped(plan: MigrationPlan, processes: Processes): Promise<void> {
  const { checkout, node } = plan.legacy.code;
  const entrypoints = [
    path.join(node, 'dist/index.js'),
    ...['gateway', 'node'].flatMap((service) => [
      path.join(checkout, 'services', service, 'src/index.ts'),
      path.join(checkout, 'services', service, 'dist/index.js'),
    ]),
  ];
  const homes = new Set<string>();
  for (const home of [plan.sourceHome, plan.targetHome]) homes.add(await realFile(home));
  const { nativeSessions } = plan.legacy.state;
  const nativeRoots = [...homes, nativeSessions, translate(nativeSessions, plan.mappings)];
  for (const [pid, command] of processes) {
    const native = NATIVE_ENTRY.exec(command);
    if (native) {
      const root = await processPath(pid, native[2]);
      if (!root || nativeRoots.some((entry) => within(entry, root) || root.startsWith(`${entry} `)))
        throw new Error(`Native chat ${native[1]} is running (pid ${pid}): ${native[2].trim()}`);
    }
    if (entrypoints.some((entry) => command.includes(entry)))
      throw new Error(`Instance gateway or node is running (pid ${pid}): instance code entrypoint`);
    if (await serviceUsesHome(pid, command, homes))
      throw new Error(`Instance gateway or node is running (pid ${pid}): ${command}`);
  }
}

export async function assertOffline(plan: MigrationPlan, env: NodeJS.ProcessEnv): Promise<void> {
  const processes = await runningProcesses();
  await assertLocksFree(plan, processes);
  await assertRunsTerminal(plan);
  await assertProcessesStopped(plan, processes);
  const gatewayPort = Number(env.GATEWAY_PORT) || plan.gatewayPort;
  if (await portOpen(gatewayPort))
    throw new Error(`Instance gateway port is listening: ${gatewayPort}`);
}
