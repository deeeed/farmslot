import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, watch } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RUNTIME_VERSION } from '../version.js';

import { recoverStoppedNativeHost } from './host-cleanup-recovery.js';
import { stopOrphanedHost } from './host-orphan.js';
import {
  NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION,
  NATIVE_HOST_PROTOCOL_VERSION,
} from './host-runtime.js';
import { NATIVE_HOST_EVAL_CAPSULE_VERSION, socketDirectory } from './ipc.js';
import { readLastJournalInfoEntrySync } from './journal-tail.js';
import { NativeProcessTree } from './process-tree.js';
import { currentRuntimeBuild, currentRuntimeEnvFingerprint } from './runtime-build.js';
import {
  alive,
  appendDurable,
  durableWrite,
  matchesProcess,
  privateDirectory,
  privateRootDirectory,
  processStartIdentity,
  readJson,
  type RecordedProcess,
  recordedProcessAlive,
  signalGroup,
} from './storage.js';

const root = process.argv[2]!;
process.umask(0o077);
privateRootDirectory(root);
const lock = join(root, 'lock');
/** host.log is all an operator has. */
function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} Native supervisor ${message}\n`);
}
// Before the claim: this takes seconds, and a start killed while it holds the claim blocks the next.
await stopOrphanedHost(root, log);
// Serializes stale-lock reclamation as well as first start. A torn claim fails closed.
const claim = join(root, 'claim');
try {
  mkdirSync(claim, { mode: 0o700 });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
    log('not started: another start holds the claim');
    process.exit(0);
  }
  throw error;
}
let acquired = false;
try {
  let occupied = false;
  if (existsSync(lock)) {
    const previous = readJson<RecordedProcess>(join(lock, 'owner.json'));
    // A recorded PID outlives its process: after a reboot or PID wrap another process can
    // hold it. The recorded start identity tells the two apart.
    occupied = recordedProcessAlive(previous);
    if (occupied) log(`not started: supervisor ${previous.pid} owns the host`);
    if (!occupied) {
      const previousHost = existsSync(join(root, 'worker.json'))
        ? readJson<RecordedProcess>(join(root, 'worker.json'))
        : undefined;
      if (previousHost && recordedProcessAlive(previousHost))
        throw new Error('Native host survived its supervisor; refusing competing ownership');
      const cleanupPath = join(root, 'cleanup.json');
      if (
        existsSync(cleanupPath) &&
        readJson<{ state: string }>(cleanupPath).state !== 'complete'
      ) {
        if (!previousHost) throw new Error('Previous native cleanup has no recorded host identity');
        recoverStoppedNativeHost(root, previous.pid, previousHost.pid, {
          supervisor: previous.identity,
          host: previousHost.identity,
        });
      }
      rmSync(lock, { recursive: true });
    }
  }
  if (!occupied) {
    // Read before taking the lock: a failed read must not leave a lock without an owner.
    const identity = processStartIdentity(process.pid);
    mkdirSync(lock, { mode: 0o700 });
    durableWrite(join(lock, 'owner.json'), { pid: process.pid, identity });
    acquired = true;
  }
} finally {
  rmSync(claim, { recursive: true });
}
if (!acquired) process.exit(0);
rmSync(join(root, 'ready.json'), { force: true });
const socket = join(socketDirectory(root), 's');
privateDirectory(socketDirectory(root));
durableWrite(join(root, 'host.json'), {
  runtimeVersion: RUNTIME_VERSION,
  runtimeBuild: currentRuntimeBuild(),
  runtimeEnvFingerprint: currentRuntimeEnvFingerprint(),
  protocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
  minSupportedProtocolVersion: NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION,
  evalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
  supportsRuntimeUpgrade: true,
  supportsIdleRunnerUpgrade: true,
  supportsApprovalMode: true,
  supportsStandaloneDelegation: true,
  conversationStreaming: 1,
  supportsEnsure: true,
  supportsWorkers: true,
  supportsWorkerResumeFence: true,
  supportsWorkerCompaction: true,
  supportsWorkerStopAttestation: true,
  supportsStructuredResults: true,
  supportsWorkerRelocation: true,
  supportsWorkerAccountSwitch: true,
  supportsProfiles: true,
  supportsSessionArchive: true,
  supportsAttachments: true,
  supportsGuardedClose: true,
  supportsSessionEnv: true,
  supportsSetModel: true,
  supportsFileRestore: true,
  supportsSendGuard: true,
  executionNodeId: process.env.FARMSLOT_NATIVE_EXECUTION_NODE_ID ?? 'local',
  pid: process.pid,
  token: randomBytes(32).toString('hex'),
  socket,
});
// From source (or a prebuilt CLI's .js beside it) the host runs from source too, under TSX.
const running = fileURLToPath(import.meta.url);
const extension =
  running.endsWith('.ts') || existsSync(running.replace(/\.js$/, '.ts')) ? 'ts' : 'js';
const child = fork(fileURLToPath(new URL(`./host.${extension}`, import.meta.url)), [root], {
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
});
let tree: NativeProcessTree | undefined;
const runnerCleanupTrees: NativeProcessTree[] = [];
let stopObservingTree: (() => void) | undefined;
let hostReleased = false;
/** Leave room for descendant cleanup and confirmation inside the 15 s client deadline. */
const HOST_STOP_GRACE_MS = 3_000;
let stopping = false;
let settled = false;
let homeRemoved = false;
let failure: string | undefined;

function stopHost(error?: unknown): void {
  if (error !== undefined) {
    failure = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Native supervisor stopping host: ${failure}\n`);
  }
  if (stopping) return;
  stopping = true;
  stopObservingTree?.();
  try {
    rmSync(join(root, 'ready.json'), { force: true });
  } catch (error) {
    // Stopping the child still takes precedence; cleanup retries the readiness removal.
    failure = `${failure ?? 'Native stop'}; readiness removal: ${(error as Error).message}`;
  }
  if (!child.pid) return;
  child.kill(error === undefined ? 'SIGTERM' : 'SIGKILL');
  // The host handles SIGTERM to flush its journals, so one that hangs needs the harder stop.
  if (error === undefined)
    setTimeout(() => {
      if (!settled && child.kill('SIGKILL')) failure = 'Native host did not stop after SIGTERM';
    }, HOST_STOP_GRACE_MS).unref();
}

// Register failure handlers before any post-fork filesystem or process probes.
child.on('message', (message) => {
  if (message !== 'ready' || stopping) return;
  try {
    durableWrite(join(root, 'ready.json'), { pid: child.pid });
  } catch (error) {
    stopHost(error);
  }
});
child.on('error', (error) => {
  if (stopping) {
    // A failed stop keeps the owner alive and readiness withdrawn. Never release its lock.
    durableWrite(join(root, 'cleanup.json'), {
      hostPid: child.pid,
      state: 'unknown',
      error: error.message,
    });
    process.stderr.write(`Native host stop failed: ${error.message}\n`);
  } else stopHost(error);
});
function settle(): void {
  if (settled) return;
  settled = true;
  void cleanup().then(
    () => process.exit(1),
    (error: Error) => {
      // A removed home has nowhere to journal; its host and descendants are already stopped.
      if (homeRemoved || !existsSync(root)) process.exit(1);
      durableWrite(join(root, 'cleanup.json'), {
        hostPid: child.pid,
        state: 'unknown',
        error: error.message,
        observedProcesses: [
          ...(tree?.snapshot() ?? []),
          ...runnerCleanupTrees.flatMap((runnerTree) => runnerTree.snapshot()),
        ],
      });
      process.stderr.write(`Native cleanup failed: ${error.message}\n`);
      process.exit(1);
    },
  );
}
child.once('exit', (code, signal) => {
  if (stopping && signal !== 'SIGTERM') failure ??= `Native host exited with ${signal ?? code}`;
  settle();
});
// Spawn failure may emit close without exit; no PID means no host was released.
child.once('close', () => {
  if (!child.pid) settle();
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => stopHost());

try {
  durableWrite(join(root, 'worker.json'), {
    pid: child.pid,
    ...(child.pid ? { identity: processStartIdentity(child.pid) } : {}),
  });
  durableWrite(join(root, 'cleanup.json'), { hostPid: child.pid, state: 'pending' });
  if (!child.pid) throw new Error('Native host did not obtain a process identity');
  // The host starts its runner only on the 'start' message sent below.
  tree = new NativeProcessTree(child.pid, { gated: true });
  stopObservingTree = tree.observe(stopHost);
  child.send('start', (error) => {
    if (error) stopHost(error);
  });
  hostReleased = true;
} catch (error) {
  stopHost(error);
}

// A host whose home was deleted (a test's temp root, a removed farm home) has no
// client left and would run, with its process census, forever. Stop it instead.
const ownerFile = join(lock, 'owner.json');
const stopIfHomeRemoved = () => {
  if (homeRemoved || existsSync(ownerFile)) return;
  homeRemoved = true;
  stopHost(new Error(`Native session home ${root} was removed`));
};
try {
  // Watch the immutable file: macOS directory watches can miss removal immediately
  // after registration, leaving the host alive until the periodic fallback.
  watch(ownerFile, stopIfHomeRemoved).on('error', stopIfHomeRemoved).unref();
} catch {
  stopIfHomeRemoved();
}
setInterval(stopIfHomeRemoved, 60_000).unref();

async function cleanup(): Promise<void> {
  stopObservingTree?.();
  const errors: unknown[] = [];
  const attempt = (operation: () => void) => {
    try {
      operation();
    } catch (error) {
      errors.push(error);
    }
  };
  attempt(() => rmSync(join(root, 'ready.json'), { force: true }));
  if (tree) {
    try {
      await tree.stop();
    } catch (error) {
      errors.push(error);
    }
  } else if (hostReleased) errors.push(new Error('Released native host has no process census'));
  const sessions = join(root, 'sessions');
  const records: Array<{
    path: string;
    info: import('@farmslot/protocol').NativeSessionInfo;
    sameAvailableCommands?: true;
  }> = [];
  // A census failure must not skip the independently recorded runner groups.
  if (existsSync(sessions))
    for (const name of readdirSync(sessions).filter((name) => name.endsWith('.journal'))) {
      attempt(() => {
        const path = join(sessions, name);
        const latest = readLastJournalInfoEntrySync(path);
        const info = latest?.info;
        if (info && info.hostPid === child.pid && info.processPid && !info.processStopped) {
          records.push({ path, ...latest });
        }
      });
    }
  for (const { info } of records) {
    const { processPid, processIdentity } = info;
    if (!processPid || !processIdentity) continue;
    try {
      if (matchesProcess(processPid, processIdentity)) {
        // The host can die before the periodic census sees a runner's detached children.
        const runnerTree = await NativeProcessTree.create(processPid);
        if (!matchesProcess(processPid, processIdentity))
          throw new Error('Native runner identity changed during cleanup');
        runnerCleanupTrees.push(runnerTree);
        attempt(() =>
          durableWrite(join(root, 'cleanup.json'), {
            hostPid: child.pid,
            state: 'pending',
            observedProcesses: [
              ...(tree?.snapshot() ?? []),
              ...runnerCleanupTrees.flatMap((observed) => observed.snapshot()),
            ],
          }),
        );
        await runnerTree.stop();
      }
    } catch (error) {
      errors.push(error);
    }
    // A failed census still must stop the independently registered runner group.
    attempt(() => {
      if (matchesProcess(processPid, processIdentity)) signalGroup(processPid, 'SIGKILL');
    });
  }
  const stopped = async () =>
    (!tree || (await tree.empty())) &&
    (await Promise.all(runnerCleanupTrees.map((runnerTree) => runnerTree.empty()))).every(
      Boolean,
    ) &&
    records.every(({ info }) => !alive(-info.processPid!));
  const deadline = Date.now() + 5_000;
  let confirmedStopped = await stopped();
  while (!confirmedStopped && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    confirmedStopped = await stopped();
  }
  if (!confirmedStopped)
    errors.push(new Error('Native descendants remain alive; replacement owner is blocked'));
  if (errors.length)
    throw new AggregateError(
      errors,
      `Native cleanup is unconfirmed: ${errors.map((error) => (error instanceof Error ? error.message : String(error))).join('; ')}`,
    );
  // A removed home may already be re-created by a new owner; never journal into it or
  // release a lock that is no longer ours.
  if (homeRemoved) return;
  const gracefulStop = stopping && !failure;
  for (const { path, info, sameAvailableCommands } of records)
    appendDurable(path, {
      info: { ...info, processStopped: true },
      // The stop record keeps pointing at the session's last whole command catalog.
      ...(sameAvailableCommands ? { sameAvailableCommands } : {}),
      ...(gracefulStop ? { gracefulHostStop: true } : {}),
    });
  durableWrite(join(root, 'cleanup.json'), {
    hostPid: child.pid,
    state: 'complete',
    ...(gracefulStop ? { graceful: true } : {}),
    ...(failure ? { error: failure } : {}),
  });
  // On a graceful retirement, remove host.json before releasing the lock so passive
  // observers see a clean host-absent state rather than a dead supervisor PID.
  if (gracefulStop) rmSync(join(root, 'host.json'), { force: true });
  rmSync(lock, { recursive: true });
}
