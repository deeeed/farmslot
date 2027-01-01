import { execFile, spawn } from 'node:child_process';
import { rmSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { watch } from 'chokidar';

import type { CheckoutUpdateOperation, GatewayUpdateParams } from '@farmslot/protocol';

import {
  beginGatewayDrain,
  cancelGatewayDrain,
  gatewayDrainStatus,
  isGatewayDraining,
} from '../core/gateway-drain.js';
import { farmslotRoot } from '../core/index.js';
import { gatewayChokidarOptions } from '../utils/chokidar-options.js';

const exec = promisify(execFile);
const DRAIN_TIMEOUT_MS = 5 * 60_000;

async function recordPath(root = farmslotRoot()): Promise<string> {
  const { stdout } = await exec(
    'git',
    ['rev-parse', '--git-path', 'farmslot-checkout-update.json'],
    { cwd: root, timeout: 8000 },
  );
  return resolve(root, stdout.trim());
}

/** `restore` is the worker's own note: how to undo an update whose build never finished. */
interface StoredOperation extends CheckoutUpdateOperation {
  restore?: { branch: string; previous: string; target: string };
}

async function writeOperation(path: string, operation: StoredOperation): Promise<void> {
  await writeFile(`${path}.tmp`, JSON.stringify(operation), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

export type CheckoutObservationChange = 'operation' | 'checkout';

/** `file` is `directory` or below it. */
function within(file: string, directory: string): boolean {
  const path = relative(directory, file);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

/** The nearest directory above `file` that exists now. */
function existingDirectoryAbove(file: string): string {
  let directory = dirname(file);
  while (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return directory;
}

/** Atomic worker records and Git refs own progress; viewers never sample them on a timer. */
export async function watchCheckoutUpdateChanges(
  changed: (kind: CheckoutObservationChange) => void,
  failed: (error: unknown) => void,
  root = farmslotRoot(),
): Promise<() => Promise<void>> {
  const versionFiles = [
    resolve(root, 'services/gateway/package.json'),
    resolve(root, 'services/gateway/release-notes.json'),
  ];
  let operationFile: string | undefined;
  const paths = [...versionFiles];
  const refDirectories: string[] = [];
  try {
    operationFile = await recordPath(root);
  } catch (error) {
    // A packaged gateway outside Git still observes its version; the source reports unavailability.
    failed(error);
  }
  if (operationFile) {
    paths.push(operationFile);
    for (const name of ['HEAD', 'refs/heads', 'refs/remotes', 'packed-refs']) {
      const { stdout } = await exec('git', ['rev-parse', '--git-path', name], {
        cwd: root,
        timeout: 8000,
      });
      const path = resolve(root, stdout.trim());
      paths.push(path);
      if (name.startsWith('refs/')) refDirectories.push(path);
    }
  }
  let stopped = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let watchdogVersion = 0;
  const armWatchdog = async (afterDeadline = false): Promise<void> => {
    const version = ++watchdogVersion;
    clearTimeout(watchdog);
    if (!operationFile || stopped) return;
    let operation: CheckoutUpdateOperation;
    try {
      operation = JSON.parse(await readFile(operationFile, 'utf8')) as CheckoutUpdateOperation;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stopped || version !== watchdogVersion || operation.phase !== 'running') return;
    const untilDeadline = Date.parse(operation.updatedAt) + 120_001 - Date.now();
    if (!Number.isFinite(untilDeadline)) throw new Error('Invalid checkout operation deadline');
    watchdog = setTimeout(
      () => {
        if (stopped) return;
        changed('operation');
        // A worker still alive after its deadline is checked by this service, never each viewer.
        void armWatchdog(true).catch(failed);
      },
      Math.max(afterDeadline ? 120_000 : 1, untilDeadline),
    );
    watchdog.unref();
  };
  // A missing path gets chokidar's fallback directory watch only after `ready`, so on Linux a record
  // written right after start went unseen; missing files in one directory also share one throttled
  // read, so one of them could go unseen at all. Watch the nearest existing directories instead
  // and admit only the observed paths and the directories leading to them.
  const selected = (file: string) =>
    paths.some((path) => within(path, file)) ||
    refDirectories.some((directory) => within(file, directory));
  const roots = [...new Set(paths.map(existingDirectoryAbove))];
  const watcher = watch(
    roots.filter(
      (directory) => !roots.some((other) => other !== directory && within(directory, other)),
    ),
    gatewayChokidarOptions({ ignoreInitial: true, ignored: (file) => !selected(file) }),
  );
  watcher.on('all', (event, file) => {
    if (stopped || !['add', 'change', 'unlink'].includes(event)) return;
    if (operationFile && resolve(file) === operationFile) {
      changed('operation');
      void armWatchdog().catch(failed);
    } else changed('checkout');
  });
  watcher.on('error', failed);
  try {
    await new Promise<void>((resolve, reject) => {
      watcher.once('ready', resolve);
      watcher.once('error', reject);
    });
    await armWatchdog();
  } catch (error) {
    stopped = true;
    watchdogVersion++;
    clearTimeout(watchdog);
    await watcher.close();
    throw error;
  }
  return async () => {
    stopped = true;
    watchdogVersion++;
    clearTimeout(watchdog);
    await watcher.close();
  };
}

async function restoreUnbuilt(
  root: string,
  restore: NonNullable<StoredOperation['restore']>,
): Promise<Pick<StoredOperation, 'message' | 'restore'>> {
  const { branch, previous, target } = restore;
  const stopped = 'The update worker stopped before the build finished.';
  const git = async (...args: string[]) =>
    (await exec('git', args, { cwd: root, timeout: 30_000 })).stdout.trim();
  const current = await git('rev-parse', '--abbrev-ref', 'HEAD');
  // Anyone who switched or moved the branch since owns the checkout now.
  if (current !== branch || (await git('rev-parse', 'HEAD')) !== target)
    return { message: `${stopped} The checkout has changed since, so it was left as it is.` };
  try {
    await git('reset', '--keep', previous);
  } catch (error) {
    // Local edits conflict. The stopped update must still be reported and release its lock.
    const reason = error instanceof Error ? error.message : String(error);
    return {
      restore,
      message: `${stopped} Could not restore the previous commit: ${reason}\nMove your local edits, then run in the checkout: git reset --keep ${previous.slice(0, 12)}`,
    };
  }
  // Some packages may already be newer builds; updating again builds everything to one commit.
  return { message: `${stopped} Refresh the checkout status and update again to finish it.` };
}

export async function readCheckoutUpdate(
  root = farmslotRoot(),
): Promise<CheckoutUpdateOperation | undefined> {
  let path: string;
  try {
    path = await recordPath(root);
  } catch {
    // Packaged deployments outside Git cannot have a checkout update operation.
    return undefined;
  }
  let operation: StoredOperation;
  try {
    operation = JSON.parse(await readFile(path, 'utf8')) as StoredOperation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (operation.phase === 'running' && Date.now() - Date.parse(operation.updatedAt) > 120_000) {
    // Every Git command has a 30-second deadline. A dead worker must not leave
    // the UI claiming an update is still running after a crash or machine reboot.
    let alive = false;
    if (operation.pid) {
      try {
        process.kill(operation.pid, 0);
        alive = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    if (!alive) {
      const { restore, ...stopped } = operation;
      operation = {
        ...stopped,
        phase: 'error',
        message: 'The update worker stopped. Refresh the checkout status before retrying.',
      };
      // The checkout may already be on a commit that was never built. Left there it would look up
      // to date, with nothing to retry.
      if (restore) operation = { ...operation, ...(await restoreUnbuilt(root, restore)) };
      await writeOperation(path, operation);
      await rm(`${path}.lock`, { recursive: true, force: true });
    }
  }
  if (operation.phase !== 'running') {
    // A finished record describes one commit: the target once complete, the
    // untouched local commit after an error. When HEAD moved on by any route
    // (a terminal pull, another update), it no longer describes this checkout.
    const describes =
      operation.phase === 'complete'
        ? [operation.targetSha]
        : // An update that could not be undone left HEAD on its unbuilt target.
          [operation.localSha, ...(operation.restore ? [operation.restore.target] : [])];
    const head = await exec('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: 8000 }).then(
      ({ stdout }) => stdout.trim(),
      () => '',
    );
    if (head && !describes.some((sha) => head.startsWith(sha))) return undefined;
  }
  return operation;
}

/**
 * The supervisor that starts this compiled gateway again once it exits, as worker arguments, or
 * none. Only then can an update build and restart it.
 */
async function restartingSupervisor(): Promise<string[]> {
  if (!import.meta.url.includes('/services/gateway/dist/')) return [];
  if (process.platform === 'darwin') return restartingLaunchdJob();
  return process.platform === 'linux' ? restartingSystemdUnit() : [];
}

async function restartingLaunchdJob(): Promise<string[]> {
  const label = process.env.XPC_SERVICE_NAME;
  // launchd sets `0` for processes that are not a job of their own.
  if (!label || label === '0' || !process.getuid) return [];
  const target = `gui/${process.getuid()}/${label}`;
  const job = await exec('launchctl', ['print', target], { timeout: 8000 }).catch(
    (error: { code?: unknown }) => {
      // 113: no such service in this domain, so nothing here restarts the gateway.
      if (error.code === 113) return { stdout: '' };
      throw error;
    },
  );
  const restarts =
    new RegExp(`^\\s*pid = ${process.pid}$`, 'm').test(job.stdout) &&
    /^\s*properties = .*\bkeepalive\b/m.test(job.stdout);
  return restarts ? ['launchd', target] : [];
}

/** The gateway answers SIGTERM with exit code 143, which `on-failure` restarts unless redefined. */
async function restartingSystemdUnit(): Promise<string[]> {
  if (!process.env.INVOCATION_ID) return [];
  const cgroup = (await readFile('/proc/self/cgroup', 'utf8')).trim().split('\n').at(-1) ?? '';
  const unit = basename(cgroup);
  if (!unit.endsWith('.service')) return [];
  const scope = cgroup.includes('/user.slice/') ? ['--user'] : [];
  const names = ['Restart', 'MainPID', 'SuccessExitStatus', 'RestartPreventExitStatus'];
  const { stdout } = await exec(
    'systemctl',
    [...scope, 'show', `--property=${names.join(',')}`, unit],
    { timeout: 8000 },
  );
  const property = new Map(
    stdout
      .trim()
      .split('\n')
      .map((line) => line.split(/=(.*)/s, 2) as [string, string]),
  );
  const lists143 = (name: string) => property.get(name)?.split(/\s+/).includes('143');
  const restarts =
    property.get('MainPID') === String(process.pid) &&
    !lists143('RestartPreventExitStatus') &&
    (property.get('Restart') === 'always' ||
      (property.get('Restart') === 'on-failure' && !lists143('SuccessExitStatus')));
  return restarts ? ['systemd', unit, ...scope] : [];
}

/**
 * Ends this gateway for its supervisor to start on the new build, once no disruptive step is in
 * flight. New steps wait meanwhile and resume after the restart. A drain that runs out or is
 * cancelled leaves the gateway running and says so.
 */
export async function restartWhenDrained(
  root = farmslotRoot(),
  timeoutMs = DRAIN_TIMEOUT_MS,
  exit: () => void = () => process.kill(process.pid, 'SIGTERM'),
): Promise<void> {
  const { holdId } = beginGatewayDrain({
    reason: 'gateway update',
    ttlSec: Math.ceil(timeoutMs / 1000) + 60,
  });
  const path = await recordPath(root);
  const read = async () => JSON.parse(await readFile(path, 'utf8')) as StoredOperation;
  // A cancelled drain, or one another caller took over, is no longer ours to restart on.
  const held = () => gatewayDrainStatus().holdId === holdId;
  const deadline = Date.now() + timeoutMs;
  while (held() && Date.now() < deadline) {
    if (gatewayDrainStatus().drained) {
      const operation = await read();
      // Another update started before this drain: its own worker restarts the gateway.
      if (operation.phase === 'running') break;
      await writeOperation(path, {
        ...operation,
        message: `Gateway and Command Center updated to ${operation.targetSha.slice(0, 8)}.`,
      });
      // Checked again with nothing awaited before the exit, so no step can start in between.
      if (held() && gatewayDrainStatus().drained) {
        // The supervisor may end the update worker with this process before it lets go.
        rmSync(`${path}.lock`, { recursive: true, force: true });
        return exit();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  cancelGatewayDrain(holdId);
  const operation = await read();
  if (operation.phase === 'running') return;
  await writeOperation(path, {
    ...operation,
    gatewayRestartRequired: true,
    message: `Built ${operation.targetSha.slice(0, 8)}, but running steps did not finish in time or the drain was cancelled. Restart the gateway to use it.`,
  });
}

export async function gatewayUpdate(params: GatewayUpdateParams): Promise<CheckoutUpdateOperation> {
  if (
    !params ||
    typeof params.localSha !== 'string' ||
    typeof params.targetSha !== 'string' ||
    !/^[a-f0-9]{7,40}$/.test(params.localSha) ||
    !/^[a-f0-9]{7,40}$/.test(params.targetSha)
  )
    throw new Error('Refresh the checkout status before updating.');
  if (isGatewayDraining())
    throw new Error('The gateway is draining before a restart. Update again once it is back.');
  const previous = await readCheckoutUpdate();
  if (previous?.phase === 'running') return previous;
  const path = await recordPath();
  try {
    await mkdir(`${path}.lock`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('Another checkout update is starting. Check again shortly.');
    throw error;
  }
  const operation: CheckoutUpdateOperation = {
    id: crypto.randomUUID(),
    phase: 'running',
    localSha: params.localSha,
    targetSha: params.targetSha,
    message: 'Starting checkout update…',
    updatedAt: new Date().toISOString(),
  };
  try {
    await writeOperation(path, operation);
    const supervisor = await restartingSupervisor();
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../../../../scripts/update-checkout.mjs', import.meta.url)),
        farmslotRoot(),
        path,
        ...supervisor,
      ],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, NODE_OPTIONS: '' },
      },
    );
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return operation;
  } catch (error) {
    await writeOperation(path, {
      ...operation,
      phase: 'error',
      message: 'Could not start the update worker.',
    });
    await rm(`${path}.lock`, { recursive: true, force: true });
    throw error;
  }
}
