// Loaded with --import into every process of a batched run-tsx-tests invocation. `node --test`
// starts one child process per file; each child takes the private TMPDIR, fleet status file and
// tmux sandbox the runner prepared for that file, and the NODE_TEST_CONTEXT=1 of a file run on its
// own. The child then reports as a file run directly does, and its exit status is the file's verdict.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export const BATCH_PLAN_ENV = 'FARMSLOT_TSX_BATCH_PLAN';
const BATCH_TIMEOUT_MARKER_ENV = 'FARMSLOT_TSX_BATCH_TIMEOUT_MARKER';
const BATCH_TIMEOUT_MS_ENV = 'FARMSLOT_TSX_BATCH_TIMEOUT_MS';
const TIMEOUT_MARKER_NAME = 'timed-out';

/** Build the per-file plan object written for `tsx-batch-file.mjs`. */
export function buildBatchPlan(sandboxes, envKeys, fileTimeoutMs) {
  return Object.fromEntries(
    [...sandboxes].map(([file, { stateDir, env }]) => [
      realpathSync(file),
      {
        ...Object.fromEntries(envKeys.map((key) => [key, env[key]])),
        [BATCH_TIMEOUT_MARKER_ENV]: join(stateDir, TIMEOUT_MARKER_NAME),
        [BATCH_TIMEOUT_MS_ENV]: String(fileTimeoutMs),
      },
    ]),
  );
}

/** Whether the preload deadline fired for a batched file's sandbox before cleanup. */
export function batchFileTimedOut(sandbox) {
  return existsSync(join(sandbox.stateDir, TIMEOUT_MARKER_NAME));
}

// Runs in a dedicated worker thread so synchronous CPU stalls on the test's main
// event loop cannot delay or suppress the per-file deadline. Kills descendants first
// to close inherited stdio pipes (preventing Node 26 `node --test` deadlocks), then
// terminates the test process with SIGKILL.
const WATCHDOG_SCRIPT = `
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { workerData } = require('node:worker_threads');

function killDescendants(rootPid) {
  if (process.platform === 'win32') return;
  const result = spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 });
  if (result.status !== 0 || !result.stdout) return;
  const children = new Map();
  for (const line of result.stdout.split('\\n')) {
    const match = /^\\s*(\\d+)\\s+(\\d+)\\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const descendants = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of children.get(current) ?? []) {
      descendants.push(child);
      queue.push(child);
    }
  }
  for (const pid of descendants.reverse()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Descendant already exited before SIGKILL arrived.
    }
  }
}

setTimeout(() => {
  try {
    writeFileSync(workerData.timeoutMarker, '1');
  } catch {
    // Best-effort marker before terminating on timeout.
  }
  killDescendants(workerData.pid);
  process.kill(workerData.pid, 'SIGKILL');
}, workerData.timeoutMs);
`;

const planFile = process.env[BATCH_PLAN_ENV];
// The `node --test` parent has no NODE_TEST_CONTEXT; it only starts the children.
if (planFile && process.env.NODE_TEST_CONTEXT?.startsWith('child')) {
  const plan = JSON.parse(readFileSync(planFile, 'utf8'));
  const file = realpathSync(process.argv[1]);
  if (!plan[file]) throw new Error(`[tsx-tests] ${file} is not in the batch plan ${planFile}`);
  delete process.env[BATCH_PLAN_ENV];
  const {
    [BATCH_TIMEOUT_MARKER_ENV]: timeoutMarker,
    [BATCH_TIMEOUT_MS_ENV]: timeoutMsRaw,
    ...fileEnv
  } = plan[file];
  Object.assign(process.env, fileEnv);
  const timeoutMs = Number(timeoutMsRaw);
  if (timeoutMarker && Number.isInteger(timeoutMs) && timeoutMs > 0) {
    const watchdog = new Worker(WATCHDOG_SCRIPT, {
      eval: true,
      execArgv: [],
      workerData: { timeoutMarker, timeoutMs, pid: process.pid },
    });
    watchdog.unref();
  }
}
