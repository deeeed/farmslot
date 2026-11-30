#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { compileCacheEnv } from './lib/compile-cache.mjs';
import {
  finish,
  formatDuration,
  isMainModule,
  normalizeTimingsDir,
  rankSlowest,
  writeTimingArtifact,
} from './lib/step-timing.mjs';
import { BATCH_PLAN_ENV } from './lib/tsx-batch-file.mjs';

export { finish };

/**
 * Opt-in marker for suites that mutate machine-wide or repo-wide state (tmux
 * sessions, the shared `pool/` directory, fixed ports). Marked files run one at
 * a time, never overlapping each other or the parallel lanes.
 */
export const SERIAL_PRAGMA = '@farmslot:serial';

/** The checkout's shared pool directory: the default FARMSLOT_POOL_DIR of every test file. */
const SHARED_POOL = resolve(import.meta.dirname, '../../pool');

/**
 * Watches the shared pool directory for the length of a run. Test files run in parallel in one
 * checkout, so a pool file one of them creates there reaches every other file's slot lookups
 * (backlog/store.test.ts failed "allowed slot not found" that way). `stop()` returns the entries
 * created meanwhile, removed again or not; none is expected. Nothing is watched when the
 * directory is absent.
 */
export function watchSharedPool(directory = SHARED_POOL) {
  if (!existsSync(directory)) return { stop: () => [] };
  const before = new Set(readdirSync(directory));
  const touched = new Set();
  const watcher = watch(directory, (event, file) => {
    if (event === 'rename' && file) touched.add(String(file));
  });
  watcher.unref();
  return {
    stop() {
      watcher.close();
      // A rename event can lag the write: compare the listing too. Entries that were there before
      // the run are left out (macOS can report their earlier writes as events of this watch).
      for (const entry of readdirSync(directory)) touched.add(entry);
      return [...touched].filter((entry) => !before.has(entry)).sort();
    },
  };
}

/** The failure line for entries a run created or removed in the shared pool directory. */
export function sharedPoolFailure(touched, directory = SHARED_POOL) {
  if (touched.length === 0) return null;
  return `[tsx-tests] the shared pool directory ${directory} gained entries during the run: ${touched.join(', ')}. A test's pool files belong in a private FARMSLOT_POOL_DIR (gateway tests: import core/private-pool.test-support first and write under poolDirectory()). In a live farm checkout, a gateway saving a pool config meanwhile shows up here too.`;
}

export const WORKERS_ENV = 'FARMSLOT_TSX_TEST_WORKERS';
export const TEST_STATUS_ENV = 'FARMSLOT_TEST_STATUS_FILE';
export const FILE_TIMEOUT_ENV = 'FARMSLOT_TSX_TEST_FILE_TIMEOUT_MS';
export const BATCH_SIZE_ENV = 'FARMSLOT_TSX_TEST_BATCH_SIZE';

/**
 * Parallel files a worker starts in one `node --test` invocation. Each file still
 * runs in its own child process with its own TMPDIR, status file and tmux server;
 * the batch saves the yarn and Node start-up of every file but the first, which is
 * most of a file's cost where each process start is screened (JumpCloud hosts).
 */
export const DEFAULT_BATCH_SIZE = 16;

/**
 * How long one test file may run before its process group is killed. A file
 * whose process never exits (a child it started still running) otherwise holds
 * the job until CI's own limit and never says which file it was. The slowest CI
 * file takes about 60 s, so 180 s leaves room for a loaded runner.
 */
export const DEFAULT_FILE_TIMEOUT_MS = 180_000;
/** Node runs a longer timer after 1 ms instead. */
const MAX_TIMER_MS = 2_147_483_647;

export function resolveFileTimeout(env = process.env) {
  const rawValue = env[FILE_TIMEOUT_ENV];
  if (rawValue === undefined || rawValue === '') return DEFAULT_FILE_TIMEOUT_MS;
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new Error(
      `${FILE_TIMEOUT_ENV} must be an integer from 1 to ${MAX_TIMER_MS} milliseconds, got: ${rawValue}`,
    );
  }
  return value;
}

// Git exports GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE (etc.) into hook
// environments (pre-commit, pre-push). A test that spawns `git` to build a
// temp-dir fixture inherits these and — despite setting its own `cwd` — operates
// on the REAL repo: bogus `init` commits land on the checked-out branch and
// `git init --bare` flips `core.bare`. Strip the location vars so fixture git
// commands stay confined to their own working directory. No-op outside hooks.
export const GIT_LOCATION_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

// A worker shell inherits the operator's farm paths, so a hand-run suite would
// read and write the live farm home, pool and projects (29 false failures in
// MANUAL-000224). Test files start without them, as in CI; a test that needs
// the caller's farm opts in with FARMSLOT_TEST_INHERIT_FARM_ENV=1.
export const OPERATOR_FARM_ENV = [
  'FARMSLOT_HOME',
  'FARMSLOT_POOL_DIR',
  'FARMSLOT_PROJECTS_DIR',
  'FARMSLOT_DEMO_POOL',
  'FARMSLOT_RUN_ARCHIVE_ROOT',
];
export const INHERIT_FARM_ENV = 'FARMSLOT_TEST_INHERIT_FARM_ENV';

/**
 * Read the value that must follow `flag`.
 *
 * A bare trailing `--workers` used to yield `undefined`, which `resolveWorkers`
 * treats exactly like an omitted flag — so the run silently dropped to serial
 * while the operator believed they had asked for parallelism. A following flag
 * token (`--workers --node-test`) was worse: it was swallowed as the value and
 * the real flag disappeared. Both are now hard errors.
 */
function requireFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`${flag} requires a value but none was given`);
  if (value.startsWith('--')) {
    throw new Error(`${flag} requires a value but was followed by the flag ${value}`);
  }
  return value;
}

export function parseArgs(argv) {
  const roots = [];
  let cwd;
  let tsconfig;
  let nodeTest = false;
  let workers;
  let shard;
  let batchSize;
  let noBatch = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--cwd') {
      cwd = requireFlagValue(argv, index, '--cwd');
      index += 1;
      continue;
    }
    if (arg === '--tsconfig') {
      tsconfig = requireFlagValue(argv, index, '--tsconfig');
      index += 1;
      continue;
    }
    if (arg === '--workers') {
      workers = requireFlagValue(argv, index, '--workers');
      index += 1;
      continue;
    }
    if (arg === '--node-test') {
      nodeTest = true;
      continue;
    }
    if (arg === '--batch-size') {
      batchSize = requireFlagValue(argv, index, '--batch-size');
      index += 1;
      continue;
    }
    if (arg === '--no-batch') {
      noBatch = true;
      continue;
    }
    if (arg === '--shard') {
      shard = parseShard(requireFlagValue(argv, index, '--shard'));
      index += 1;
      continue;
    }
    roots.push(arg);
  }

  return { roots, cwd, tsconfig, nodeTest, workers, shard, batchSize, noBatch };
}

export function parseShard(value) {
  const parts = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const [index, total] = parts ? parts.slice(1).map(Number) : [];
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
    throw new Error(`Shard must be index/total with 1 <= index <= total, received: ${value}`);
  }
  return { index, total };
}

/** Shard the sorted discovery before assigning mock, serial and parallel lanes. */
export function selectShard(tests, shard) {
  return shard ? tests.filter((_file, index) => index % shard.total === shard.index - 1) : tests;
}

export function resolveWorkers(rawValue, env = process.env) {
  const source = rawValue ?? env[WORKERS_ENV];
  if (source == null || source === '') return 1;
  const parsed = Number(source);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Worker count must be a positive integer, received: ${source}`);
  }
  return parsed;
}

/** Files per batch; `--no-batch` (or 1) starts one process per file, as before batching. */
export function resolveBatchSize(rawValue, noBatch = false, env = process.env) {
  if (noBatch) {
    if (rawValue !== undefined) throw new Error('--no-batch and --batch-size cannot be combined');
    return 1;
  }
  const source = rawValue ?? env[BATCH_SIZE_ENV];
  if (source == null || source === '') return DEFAULT_BATCH_SIZE;
  const parsed = Number(source);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Batch size must be a positive integer, received: ${source}`);
  }
  return parsed;
}

export function collectTests(root, cwd) {
  const absolute = resolve(cwd, root);
  const stat = statSync(absolute);
  if (stat.isFile()) return absolute.endsWith('.test.ts') ? [absolute] : [];
  const tests = [];
  for (const entry of readdirSync(absolute)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === 'build' || entry === '.turbo')
      continue;
    tests.push(...collectTests(resolve(absolute, entry), cwd));
  }
  return tests;
}

export function discoverTests(roots, cwd) {
  return [...new Set(roots.flatMap((root) => collectTests(root, cwd)))].sort();
}

/** Whether a test file needs Node's module mocks (`--experimental-test-module-mocks`). */
export function usesModuleMocks(source) {
  return source.includes('mock.module(') || source.includes('mock-pty.test-support');
}

/**
 * The lane a test file runs in. The serial pragma wins: a marked file runs alone even
 * when it also uses module mocks, and is then started with the module-mock flag.
 */
export function classifyTest(source) {
  if (source.includes(SERIAL_PRAGMA)) return 'serial';
  if (usesModuleMocks(source)) return 'module-mock';
  return 'parallel';
}

/**
 * Deterministic partition of the discovered test files.
 *
 * Contract: every discovered file lands in exactly one lane, and every parallel
 * file lands in exactly one worker bucket. Assignment is round-robin over the
 * sorted file list, so the same input always yields the same plan.
 */
export function partitionTests(
  tests,
  { workers = 1, classify, usesMocks = () => false, nodeTest = false } = {},
) {
  const moduleMock = [];
  const serial = [];
  const parallelFiles = [];

  for (const test of tests) {
    if (nodeTest) {
      moduleMock.push(test);
      continue;
    }
    const lane = classify(test);
    if (lane === 'module-mock') moduleMock.push(test);
    else if (lane === 'serial') serial.push(test);
    else parallelFiles.push(test);
  }

  const laneCount = Math.max(1, workers);
  const parallel = Array.from({ length: laneCount }, () => []);
  parallelFiles.forEach((file, index) => {
    parallel[index % laneCount].push(file);
  });

  // Each module-mock file runs in its own process, so its mocks cannot reach another
  // file: it shares the parallel workers. `--node-test` files keep their own lane.
  // Serial files that use module mocks run alone, with the module-mock flag.
  return {
    moduleMock,
    serial,
    serialModuleMocks: serial.filter((file) => usesMocks(file)),
    parallel,
    moduleMockParallel: !nodeTest,
  };
}

/**
 * The worker that runs the module-mock file at `index`. Parallel files fill the
 * workers from the first one, so module-mock files fill them from the last: the
 * counts stay even, and a lone module-mock file does not queue behind a parallel one.
 */
export function moduleMockWorker(index, workers) {
  return workers - 1 - (index % workers);
}

/**
 * The files each parallel worker runs, in order: its share of the module-mock files
 * (run with the module-mock flag), then its parallel bucket. Without
 * `moduleMockParallel` the module-mock files are not here; they run on their own
 * before the serial lane.
 */
export function workerLanes(partition) {
  const workers = partition.parallel.length;
  return partition.parallel.map((files, worker) => [
    ...(partition.moduleMockParallel
      ? partition.moduleMock
          .filter((_file, index) => moduleMockWorker(index, workers) === worker)
          .map((file) => ({ file, moduleMock: true }))
      : []),
    ...files.map((file) => ({ file, moduleMock: false })),
  ]);
}

/**
 * The processes a worker lane starts, in order: each module-mock file on its own,
 * and runs of consecutive parallel files grouped into batches of up to `batchSize`
 * files. A group of one file runs on its own: a batch would only add a process.
 */
export function laneUnits(lane, batchSize) {
  const units = [];
  let batch = [];
  const flush = () => {
    if (batch.length === 1) units.push({ file: batch[0], moduleMock: false });
    else if (batch.length > 1) units.push({ batch });
    batch = [];
  };
  for (const entry of lane) {
    if (entry.moduleMock || batchSize <= 1) {
      flush();
      units.push(entry);
      continue;
    }
    batch.push(entry.file);
    if (batch.length === batchSize) flush();
  }
  flush();
  return units;
}

/** Flat {file, lane, worker} view used for reporting and assignment checks. */
export function assignments(partition) {
  const entries = [
    ...partition.moduleMock.map((file, index) => ({
      file,
      lane: 'module-mock',
      worker: partition.moduleMockParallel
        ? moduleMockWorker(index, partition.parallel.length)
        : null,
    })),
    ...partition.serial.map((file) => ({ file, lane: 'serial', worker: null })),
    ...partition.parallel.flatMap((lane, worker) =>
      lane.map((file) => ({ file, lane: 'parallel', worker })),
    ),
  ];
  return entries;
}

/**
 * Compare the independently discovered file set against what the partition
 * actually assigned.
 *
 * Both sides must come from different sources for this to mean anything: pass
 * the `discovered` list straight from discovery, never a value derived from the
 * partition. Otherwise the check is tautological and a partition that drops or
 * duplicates a file still reports discovered === assigned.
 */
export function verifyAssignment(discovered, partition) {
  const assigned = assignments(partition).map((entry) => entry.file);
  const discoveredSet = new Set(discovered);
  const seen = new Set();
  const duplicate = [];
  const unexpected = [];
  for (const file of assigned) {
    if (seen.has(file)) duplicate.push(file);
    else {
      seen.add(file);
      if (!discoveredSet.has(file)) unexpected.push(file);
    }
  }
  const missing = discovered.filter((file) => !seen.has(file));
  return {
    discoveredCount: discovered.length,
    assignedCount: assigned.length,
    assignedUniqueCount: seen.size,
    missing: [...missing].sort(),
    duplicate: [...new Set(duplicate)].sort(),
    unexpected: [...new Set(unexpected)].sort(),
    ok: missing.length === 0 && duplicate.length === 0 && unexpected.length === 0,
  };
}

/** Machine-readable diagnostic emitted when the assignment check fails. */
export function assignmentDiagnosticLines(check, toLabel = (file) => file) {
  const lines = [
    `[tsx-tests] assignment check FAILED discovered=${check.discoveredCount}` +
      ` assigned=${check.assignedCount} assigned_unique=${check.assignedUniqueCount}` +
      ` missing=${check.missing.length} duplicate=${check.duplicate.length}` +
      ` unexpected=${check.unexpected.length}`,
  ];
  for (const [label, files] of [
    ['missing', check.missing],
    ['duplicate', check.duplicate],
    ['unexpected', check.unexpected],
  ]) {
    for (const file of files) lines.push(`[tsx-tests]   ${label}: ${toLabel(file)}`);
  }
  return lines;
}

/**
 * A private tmux server for one test run. Tests, and the production code they
 * drive, call tmux; from inside a pane `$TMUX` would send those calls to the
 * operator's own server, where a stray `kill-server` ends every session. Test
 * processes get no `TMUX`/`TMUX_PANE` and a `TMUX_TMPDIR` the runner owns, so
 * plain `tmux` lands on a server under that directory.
 * `FARMSLOT_TMUX_SANDBOX` names its socket: tests that run tmux require it and
 * pass it with `-S`.
 */
export function tmuxSandboxEnvironment(env, dir, uid = process.getuid?.() ?? 0) {
  const sandboxed = { ...env, TMUX_TMPDIR: dir };
  delete sandboxed.TMUX;
  delete sandboxed.TMUX_PANE;
  sandboxed.FARMSLOT_TMUX_SANDBOX = join(dir, `tmux-${uid}`, 'default');
  return sandboxed;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

/** Wait (bounded, synchronously: it also runs on exit) for a process to end. */
function waitForExit(pid, timeoutMs) {
  const until = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (processAlive(pid)) {
    if (Date.now() >= until) return false;
    Atomics.wait(sleeper, 0, 0, 50);
  }
  return true;
}

/**
 * End the run's private tmux server, by its socket only, and remove its
 * directory. The server's own pid, read before `kill-server`, decides whether
 * it stopped; a socket with no server behind it has nothing to end.
 */
export function closeTmuxSandbox(env) {
  const socket = env.FARMSLOT_TMUX_SANDBOX;
  if (socket && existsSync(socket)) {
    const probe = spawnSync('tmux', ['-S', socket, 'display-message', '-p', '#{pid}'], {
      env,
      encoding: 'utf8',
    });
    const pid = probe.status === 0 ? Number.parseInt(probe.stdout.trim(), 10) : Number.NaN;
    spawnSync('tmux', ['-S', socket, 'kill-server'], { env, stdio: 'ignore' });
    if (Number.isInteger(pid) && !waitForExit(pid, 5000)) {
      throw new Error(`[tsx-tests] the tmux sandbox server ${pid} on ${socket} did not stop`);
    }
  }
  rmSync(env.TMUX_TMPDIR, { recursive: true, force: true });
}

/**
 * Create the sandbox directory with the per-user socket directory tmux would
 * make under TMUX_TMPDIR (0700): with `-S`, tmux does not create it.
 */
export function openTmuxSandbox(uid = process.getuid?.() ?? 0) {
  // Short directory name: tmux socket paths are limited to ~100 bytes.
  const dir = mkdtempSync(join(tmpdir(), 'fs-tmux-'));
  mkdirSync(join(dir, `tmux-${uid}`), { mode: 0o700 });
  return dir;
}

/** The environment every test file starts from; openFileSandbox adds its own tmux sandbox. */
function childEnvironment() {
  const env = { ...process.env, ...compileCacheEnv(), NODE_TEST_CONTEXT: '1' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  for (const key of GIT_LOCATION_ENV) delete env[key];
  if (env[INHERIT_FARM_ENV] !== '1') for (const key of OPERATOR_FARM_ENV) delete env[key];
  delete env.FARMSLOT_CI_TEST_SELECTION;
  delete env.FARMSLOT_QUALITY_TIMINGS_DIR;
  return env;
}

/** Test processes still running, so an interrupted run can stop them first. */
const activeChildren = new Set();

/** Per-file tmux sandboxes not yet closed, by directory, so the run's exit closes any left. */
const openSandboxes = new Map();

/** Set when a signal interrupts the run: no further test file starts. */
let interrupted = false;

/**
 * Pass a signal on to the running test processes and wait for them to close,
 * against one deadline, so none recreates files after the run's directories
 * are removed. Asynchronous: Node reaps an exited child only while the event
 * loop runs. Each test file runs in its own process group, so the signal
 * reaches the processes the test started as well. A group counts as running
 * until its child closes: yarn can exit while a process the test started still
 * holds its output pipes.
 */
export async function stopChildren(signal, children = activeChildren, timeoutMs = 5000) {
  const running = [...children];
  const open = new Set(running);
  const closed = running.map(
    (child) => new Promise((resolve) => child.once('close', () => resolve(open.delete(child)))),
  );
  for (const child of running) signalGroup(child, signal);
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const outcome = await Promise.race([Promise.all(closed), deadline]);
  clearTimeout(timer);
  if (outcome === 'timeout') {
    for (const child of open) {
      console.error(`[tsx-tests] test process group ${child.pid} did not exit after ${signal}`);
      process.exitCode = 1;
    }
  }
}

/** Signal a test file's whole process group: yarn, node and anything the test started. */
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    // The group's last process exited after the caller saw it running.
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

function runYarn(args, { cwd, env, buffered, timeoutMs, invocations }) {
  return new Promise((resolvePromise, rejectPromise) => {
    // An interrupted run starts nothing new: it could outlive the shutdown.
    if (interrupted) {
      resolvePromise({ status: 1, output: '' });
      return;
    }
    invocations.count += 1;
    // Its own process group, so a timeout or an interrupt reaches every process
    // the file started. No stdin: a background group reading the terminal stops.
    const child = spawn('yarn', args, {
      cwd,
      env,
      shell: false,
      detached: true,
      stdio: buffered ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
    });
    activeChildren.add(child);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child, 'SIGKILL');
    }, timeoutMs);
    child.once('close', () => {
      clearTimeout(timer);
      activeChildren.delete(child);
    });
    let output = '';
    if (buffered) {
      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
    }
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ status: timedOut ? 1 : (code ?? 1), output, timedOut, pid: child.pid });
    });
  });
}

/**
 * Command for one test file.
 *
 * Load tsx through Node rather than a global CLI binary. runOne supplies the
 * tsconfig through TSX_TSCONFIG_PATH; mock files add the experimental Node flag.
 *
 * They must NOT run under `--test`. These files call `test()` at the top level;
 * under the node test runner that becomes a recursive `run()`, and node responds
 * with "node:test run() is being called recursively within a test file. skipping
 * running files." — printing a warning, executing nothing, and exiting 0. Batched
 * that way, all seven module-mock suites reported green for months while three of
 * them could not even be imported. Executing the file directly is what makes its
 * assertions and its import errors real.
 */
export function testCommand(file, { cwd, moduleMock = false }) {
  const command = ['exec', 'node', '--import', 'tsx'];
  if (moduleMock) command.push('--experimental-test-module-mocks');
  command.push(relative(cwd, file));
  return command;
}

const BATCH_PRELOAD = pathToFileURL(resolve(import.meta.dirname, 'lib/tsx-batch-file.mjs')).href;
const BATCH_REPORTER = pathToFileURL(
  resolve(import.meta.dirname, 'lib/tsx-batch-reporter.mjs'),
).href;

/**
 * Command for a batch of parallel files: one `node --test` that runs them one at a
 * time, each in its own child process. The preload gives each child its own
 * file's environment and NODE_TEST_CONTEXT=1, so a child runs and reports as a
 * file run on its own does (the recursive-run skip above needs the `--test`
 * context, which the child no longer has). The parent records each file's start,
 * exit status and duration in `events`, and prints the files' output to stdout.
 * `--test-timeout` keeps the per-file deadline: a file still running after it is
 * stopped and reported, and the batch goes on with the next file. With
 * `--test-force-exit` the parent ends once every file has, even when a process a
 * file started still holds that file's output; runBatch then ends such leftovers.
 */
export function batchCommand(files, { cwd, events, fileTimeoutMs }) {
  return [
    'exec',
    'node',
    '--import',
    BATCH_PRELOAD,
    '--import',
    'tsx',
    '--test',
    '--test-concurrency=1',
    `--test-timeout=${fileTimeoutMs}`,
    '--test-force-exit',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    `--test-reporter=${BATCH_REPORTER}`,
    `--test-reporter-destination=${events}`,
    ...files.map((file) => relative(cwd, file)),
  ];
}

/** The per-file environment a batch child takes over from its parent. */
const BATCH_FILE_ENV = [
  'TMPDIR',
  'TMP',
  'TEMP',
  TEST_STATUS_ENV,
  'TMUX_TMPDIR',
  'FARMSLOT_TMUX_SANDBOX',
  'NODE_TEST_CONTEXT',
];

/**
 * Each batched file's result, from the batch reporter's lines: its own child's
 * duration and exit status, and whether its per-file deadline stopped it. A file
 * with no result is `missing` (the batch was killed or could not run it), and
 * `started` tells whether it ever began.
 */
export function batchOutcomes(lines, files, cwd) {
  const byFile = new Map();
  const started = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    const result = JSON.parse(line);
    if (typeof result.file !== 'string' || !existsSync(result.file)) continue;
    const file = realpathSync(result.file);
    // Tests of a child that kept the `--test` context report at the same level.
    const named = resolve(cwd, result.name);
    if (!existsSync(named) || realpathSync(named) !== file) continue;
    if (result.started) {
      started.add(file);
      continue;
    }
    byFile.set(file, {
      ms: result.ms,
      status: result.passed ? 0 : (result.exitCode ?? 1) || 1,
      ...(result.timedOut ? { timedOut: true } : {}),
    });
  }
  return files.map((file) => {
    const real = realpathSync(file);
    return { file, ...(byFile.get(real) ?? { missing: true, started: started.has(real) }) };
  });
}

/** Whether any process of a process group is still alive. */
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * Test files (`<workspace dir>/<path>`) that still leave entries in their
 * TMPDIR. The runner removes their TMPDIR either way, so nothing reaches the
 * machine's. Make a file clean up, then delete its entry. A listed file that
 * left nothing gets a notice, not a failure (some leak only where a tool is
 * installed or a test is not skipped), so shrinking the list is a review step.
 */
export const KNOWN_TMPDIR_LEAKERS = new Set([
  'agent-runtime/src/task-init/discover.test.ts',
  'cli/src/commands/credential.test.ts',
  'cli/src/commands/recipe-artifacts.test.ts',
  'cli/src/commands/run.test.ts',
  'cli/src/gateway-profiles.test.ts',
  'cli/src/onboarding/add.test.ts',
  'cli/src/onboarding/migrations.test.ts',
  'cli/src/onboarding/pack.test.ts',
  'cli/src/onboarding/pool-config.test.ts',
  'cli/src/slot-context.test.ts',
  'gateway/src/chat/chat-action-normalization.test.ts',
  'gateway/src/chat/chat-actions.test.ts',
  'gateway/src/ci-monitor/blocked-fix.test.ts',
  'gateway/src/ci-monitor/merge-observation.test.ts',
  'gateway/src/copilot-runtime/compatibility.test.ts',
  'gateway/src/copilot-runtime/isolation.test.ts',
  'gateway/src/copilot-runtime/launcher.test.ts',
  'gateway/src/copilot-runtime/session-lifecycle.test.ts',
  'gateway/src/copilot-runtime/session-store.test.ts',
  'gateway/src/copilot-runtime/transcript.test.ts',
  'gateway/src/copilot-runtime/transport.test.ts',
  'gateway/src/family-observability/change-ledger.test.ts',
  'gateway/src/family-observability/context.test.ts',
  'gateway/src/family-observability/provenance.test.ts',
  'gateway/src/family-observability/retrospective.test.ts',
  'gateway/src/family-observability/snapshot.test.ts',
  'gateway/src/fleet/pressure-history-store.test.ts',
  'gateway/src/fleet/project-config-load.test.ts',
  'gateway/src/fleet/slot-storage-cleanup.test.ts',
  'gateway/src/machine-parking/journal.test.ts',
  'gateway/src/methods/chat.test.ts',
  'gateway/src/methods/dispatch/pressure-admission-control.test.ts',
  'gateway/src/methods/dispatch/pressure-admission.test.ts',
  'gateway/src/methods/dispatch/preview.test.ts',
  'gateway/src/methods/eval.test.ts',
  'gateway/src/methods/gateway-doctor-auth.test.ts',
  'gateway/src/methods/provider-accounts.test.ts',
  'gateway/src/methods/slot/prepare-command.test.ts',
  'gateway/src/node-support/files.test.ts',
  'gateway/src/quality/pr-body-recipe.test.ts',
  'gateway/src/quality/recipe-quality.test.ts',
  'gateway/src/review-workspaces/completion-record.test.ts',
  'gateway/src/run-completion/orchestrator.test.ts',
  'gateway/src/run-completion/retrospective-feedback.test.ts',
  'gateway/src/run-engine/branch-freshness.test.ts',
  'gateway/src/run-engine/budget-usage-sample.test.ts',
  'gateway/src/run-engine/diff-artifacts.test.ts',
  'gateway/src/run-engine/run-monitor.test.ts',
  'gateway/src/runners/model-catalog.test.ts',
  'gateway/src/runners/observability-agreement-log.test.ts',
  'gateway/src/runners/provider-account-select.test.ts',
  'gateway/src/runners/provider-accounts.test.ts',
  'gateway/src/runners/quota-guard.test.ts',
  'gateway/src/runners/usage-exhaustion-ledger.test.ts',
  'gateway/src/runs/analytics.test.ts',
  'gateway/src/runs/store.test.ts',
  'gateway/src/runtime/session-usage-script.test.ts',
  'gateway/src/security/auth.test.ts',
  'gateway/src/server-ws-payload.test.ts',
  'gateway/src/server/authorization.test.ts',
  'gateway/src/tasks/sidecars.test.ts',
  'gateway/src/tasks/writer.test.ts',
  'handoff/test/assemble.test.ts',
  'handoff/test/closeout.test.ts',
  'handoff/test/grade.test.ts',
  'handoff/test/integrity.test.ts',
  'handoff/test/pr-publish.test.ts',
  'handoff/test/resolve.test.ts',
  'handoff/test/safe-path.test.ts',
  'handoff/test/task-io.test.ts',
  'handoff/test/task-key.test.ts',
  'handoff/test/validate.test.ts',
  'handoff/test/write.test.ts',
  'node/src/commands/tmux.test.ts',
  'node/src/gateway-credential.test.ts',
  'protocol/test/node/capture-helper-path.test.ts',
  'recipe-runner/src/core/observations.test.ts',
  'recipe-runner/test/runtime-readiness.test.ts',
  'slot-config/src/session-usage.test.ts',
]);

/**
 * Tool caches tests share through TMPDIR (tsx's transform cache, Node's compile
 * cache): each file's private TMPDIR links them to the real ones, so files keep
 * a warm cache and the links never count as leftovers.
 */
export function sharedToolCaches(uid = process.getuid?.() ?? 0) {
  return [`tsx-${uid}`, 'node-compile-cache'];
}

/**
 * What an installed tool writes to TMPDIR when a test runs it (cursor-agent's
 * logs): not the test's own leftovers, so not counted, but kept in the file's
 * private TMPDIR and removed with it.
 */
export function toolOutputs(uid = process.getuid?.() ?? 0) {
  return [`cursor-agent-logs-${uid}`];
}

/** Link the shared tool caches into a test file's private TMPDIR. */
export function linkToolCaches(fileTmp, realTmp = tmpdir()) {
  for (const name of sharedToolCaches()) {
    const shared = join(realTmp, name);
    mkdirSync(shared, { recursive: true });
    symlinkSync(shared, join(fileTmp, name));
  }
}

/** What a test file left in its private TMPDIR, as a failure line, or null. */
export function tmpdirLeakFailure(label, entries, known = KNOWN_TMPDIR_LEAKERS) {
  if (known.has(label) || entries.length === 0) return null;
  const shown = entries.slice(0, 10).join(', ') + (entries.length > 10 ? ', …' : '');
  return `[tsx-tests] ${label} left ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} in its TMPDIR: ${shown}. Remove temp directories in teardown.`;
}

/** A known leaker that left nothing this run: a hint to shrink the list, or null. */
export function knownLeakerNotice(label, entries, known = KNOWN_TMPDIR_LEAKERS) {
  return known.has(label) && entries.length === 0
    ? `[tsx-tests] ${label} left nothing in its TMPDIR this run: if it no longer leaks anywhere, remove it from KNOWN_TMPDIR_LEAKERS.`
    : null;
}

/**
 * Per-file state and a private TMPDIR, inside the run's root: anything the file
 * (or a process it starts) creates under os.tmpdir() lands there, is checked, and
 * is removed with it. Short names keep socket paths in range. One tmux server per
 * file: files running at the same time never share its sessions, panes or paste
 * buffers.
 */
function openFileSandbox(context) {
  // A counter shared by every lane (each lane's context is a copy).
  context.files.count += 1;
  const stateDir = join(context.runRoot, String(context.files.count));
  mkdirSync(stateDir);
  const fileTmp = join(stateDir, 't');
  mkdirSync(fileTmp);
  linkToolCaches(fileTmp);
  const testStatusFile = join(stateDir, '.farm-status.json');
  writeFileSync(testStatusFile, '{"slots":[]}\n');
  const env = tmuxSandboxEnvironment(
    {
      ...context.env,
      ...(context.tsconfig ? { TSX_TSCONFIG_PATH: resolve(context.cwd, context.tsconfig) } : {}),
      [TEST_STATUS_ENV]: testStatusFile,
      TMPDIR: fileTmp,
      TMP: fileTmp,
      TEMP: fileTmp,
    },
    openTmuxSandbox(),
  );
  openSandboxes.set(env.TMUX_TMPDIR, env);
  return { stateDir, fileTmp, env };
}

/** What a file left in its TMPDIR; then its state and tmux server are removed. */
function closeFileSandbox({ stateDir, fileTmp, env }) {
  const caches = new Set([...sharedToolCaches(), ...toolOutputs()]);
  let leaked = [];
  let tmuxFailure;
  try {
    // A test that removed its whole TMPDIR left nothing behind.
    leaked = existsSync(fileTmp) ? readdirSync(fileTmp).filter((entry) => !caches.has(entry)) : [];
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    try {
      closeTmuxSandbox(env);
    } catch (error) {
      tmuxFailure = error.message;
    } finally {
      openSandboxes.delete(env.TMUX_TMPDIR);
    }
  }
  return { leaked, tmuxFailure };
}

/** A file's status and runner messages, from its exit status and what its sandbox held. */
function fileVerdict(file, context, status, { leaked, tmuxFailure }, notes = []) {
  const label = `${basename(context.cwd)}/${relative(context.cwd, file)}`;
  const leakFailure = tmpdirLeakFailure(label, leaked);
  const message = [...notes, leakFailure ?? knownLeakerNotice(label, leaked), tmuxFailure]
    .filter(Boolean)
    .join('\n');
  return { status: (leakFailure || tmuxFailure) && status === 0 ? 1 : status, message };
}

async function runOne(file, context) {
  const started = performance.now();
  const sandbox = openFileSandbox(context);
  let result;
  let closed;
  try {
    result = await runYarn(testCommand(file, context), {
      cwd: context.cwd,
      env: sandbox.env,
      buffered: context.buffered,
      timeoutMs: context.fileTimeoutMs,
      invocations: context.invocations,
    });
  } finally {
    closed = closeFileSandbox(sandbox);
  }
  const label = `${basename(context.cwd)}/${relative(context.cwd, file)}`;
  const { status, message } = fileVerdict(file, context, result.status, closed, [
    result.timedOut
      ? `[tsx-tests] ${label} did not finish within ${context.fileTimeoutMs} ms (${FILE_TIMEOUT_ENV}); killed its process group`
      : undefined,
  ]);
  // Buffered lanes print the message inside this file's own output block.
  if (message && !context.buffered) console.error(message);
  const output = message ? `${result.output}${message}\n` : result.output;
  const ms = performance.now() - started;
  if (context.buffered) {
    process.stdout.write(
      `\n[tsx-tests] ${relative(context.cwd, file)} status=${status === 0 ? 'ok' : 'fail'} ms=${Math.round(ms)}\n${output}`,
    );
  }
  return { file, ms, status };
}

/**
 * Run parallel files through one `node --test` process (batchCommand). Every file
 * gets the sandbox runOne would give it, handed to its own child through the
 * batch plan, and is checked and reported on its own. Each file keeps the
 * per-file deadline (FARMSLOT_TSX_TEST_FILE_TIMEOUT_MS); the whole batch is killed
 * only if it outlives one deadline per file plus one, and its unfinished files
 * then fail as started-but-unfinished or never started. Processes a file left
 * running after its batch ended are killed and fail the run.
 */
async function runBatch(files, context) {
  const started = performance.now();
  context.files.count += 1;
  const batchDir = join(context.runRoot, String(context.files.count));
  const batchTmp = join(batchDir, 't');
  mkdirSync(batchTmp, { recursive: true });
  linkToolCaches(batchTmp);
  const events = join(batchDir, 'events.jsonl');
  const planFile = join(batchDir, 'plan.json');
  const sandboxes = new Map();
  const closed = new Map();
  let result;
  let outcomes;
  try {
    for (const file of files) sandboxes.set(file, openFileSandbox(context));
    const plan = Object.fromEntries(
      [...sandboxes].map(([file, { env }]) => [
        realpathSync(file),
        Object.fromEntries(BATCH_FILE_ENV.map((key) => [key, env[key]])),
      ]),
    );
    writeFileSync(planFile, JSON.stringify(plan));
    // The parent runs no test: it gets the batch's own TMPDIR, and no NODE_TEST_CONTEXT,
    // which would make `node --test` skip every file.
    const { NODE_TEST_CONTEXT: _context, ...base } = context.env;
    const env = {
      ...base,
      ...(context.tsconfig ? { TSX_TSCONFIG_PATH: resolve(context.cwd, context.tsconfig) } : {}),
      [BATCH_PLAN_ENV]: planFile,
      TMPDIR: batchTmp,
      TMP: batchTmp,
      TEMP: batchTmp,
    };
    const command = batchCommand(files, {
      cwd: context.cwd,
      events,
      fileTimeoutMs: context.fileTimeoutMs,
    });
    result = await runYarn(command, {
      cwd: context.cwd,
      env,
      buffered: context.buffered,
      timeoutMs: Math.min(context.fileTimeoutMs * (files.length + 1), MAX_TIMER_MS),
      invocations: context.invocations,
    });
    const lines = existsSync(events) ? readFileSync(events, 'utf8').split('\n') : [];
    outcomes = batchOutcomes(lines, files, context.cwd);
  } finally {
    // Close each file's tmux sandbox first so legitimate private tmux servers shut down
    // before checking whether an unowned child process outlived the batch.
    for (const [file, sandbox] of sandboxes) closed.set(file, closeFileSandbox(sandbox));
    if (result && groupAlive(result.pid)) {
      signalGroup({ pid: result.pid }, 'SIGKILL');
      context.runFailures.push(
        `a process started by one of these batched files outlived its batch; killed its process group: ${files.map((file) => relative(context.cwd, file)).join(', ')}`,
      );
    }
    rmSync(batchDir, { recursive: true, force: true });
  }
  const anyFailed = outcomes.some((outcome) => outcome.missing || outcome.status !== 0);
  const verdicts = outcomes.map((outcome) => {
    const label = `${basename(context.cwd)}/${relative(context.cwd, outcome.file)}`;
    const notes = [];
    const batchEnd = result.timedOut
      ? `its batch of ${files.length} ran past ${files.length + 1} x ${context.fileTimeoutMs} ms and was killed`
      : `its batch exited ${result.status}`;
    if (outcome.timedOut)
      notes.push(
        `[tsx-tests] ${label} did not finish within ${context.fileTimeoutMs} ms (${FILE_TIMEOUT_ENV}); its batch stopped it and went on`,
      );
    else if (outcome.missing)
      notes.push(
        outcome.started
          ? `[tsx-tests] ${label} started but reported no result: ${batchEnd}`
          : `[tsx-tests] ${label} never started: ${batchEnd}`,
      );
    // A batch that failed with every file reported green fails every file, never none.
    else if (result.status !== 0 && !anyFailed)
      notes.push(`[tsx-tests] ${label}: its batch exited ${result.status} with no failing file`);
    const status = notes.length > 0 ? 1 : outcome.status;
    return {
      file: outcome.file,
      ms: outcome.ms ?? performance.now() - started,
      ...fileVerdict(outcome.file, context, status, closed.get(outcome.file), notes),
    };
  });
  if (context.buffered) {
    process.stdout.write(
      `\n[tsx-tests] batch of ${files.length} status=${result.status === 0 ? 'ok' : 'fail'} ms=${Math.round(performance.now() - started)}\n${result.output}`,
    );
  }
  for (const verdict of verdicts) {
    const line = `[tsx-tests] ${relative(context.cwd, verdict.file)} status=${verdict.status === 0 ? 'ok' : 'fail'} ms=${Math.round(verdict.ms)}`;
    if (context.buffered)
      process.stdout.write(`${line}\n${verdict.message ? `${verdict.message}\n` : ''}`);
    else if (verdict.message) console.error(verdict.message);
  }
  return verdicts.map(({ file, ms, status }) => ({ file, ms, status }));
}

async function runLaneSequentially(files, context) {
  const records = [];
  for (const entry of files) {
    if (interrupted) break;
    if (entry.batch) {
      records.push(...(await runBatch(entry.batch, context)));
      continue;
    }
    const { file, moduleMock = false } = typeof entry === 'string' ? { file: entry } : entry;
    records.push(await runOne(file, moduleMock ? { ...context, moduleMock } : context));
  }
  return records;
}

/**
 * Reporting view over one run.
 *
 * `records` carries per-execution timings: one entry per file, in every lane —
 * batched files included, each timed and judged by its own child process.
 *
 * `discovered` is the pre-partition file list; reporting it separately from the
 * assignment count is what makes `discovered=N assigned=N` a real claim.
 */
export function summaryLines({
  workspace,
  workers,
  discovered,
  partition,
  records,
  failures,
  totalMs,
  batchSize,
  invocations,
  runFailures = [],
}) {
  const check = verifyAssignment(discovered, partition);
  const parallelCount = partition.parallel.reduce((sum, lane) => sum + lane.length, 0);
  const lines = [
    `\n[tsx-tests] summary workspace="${workspace}" workers=${workers}` +
      ` discovered=${check.discoveredCount} assigned=${check.assignedUniqueCount}` +
      ` module_mock=${partition.moduleMock.length} serial=${partition.serial.length}` +
      ` parallel=${parallelCount}` +
      ` failed=${failures.length} total_ms=${Math.round(totalMs)} total=${formatDuration(totalMs)}`,
  ];
  if (invocations !== undefined)
    lines.push(`[tsx-tests] batch_size=${batchSize} invocations=${invocations}`);
  if (records.length > 0) {
    lines.push('[tsx-tests] slowest:');
    rankSlowest(records).forEach((record, index) => {
      lines.push(
        `[tsx-tests]   ${index + 1}. ${record.label} ms=${Math.round(record.ms)} (${formatDuration(record.ms)})`,
      );
    });
  }
  if (failures.length > 0) {
    lines.push('[tsx-tests] failures:');
    for (const failure of failures) {
      lines.push(`[tsx-tests]   - ${failure.label} exit=${failure.status}`);
    }
  }
  // Failures of the run that no single file owns (a batch's leftover processes).
  if (runFailures.length > 0) {
    lines.push(`[tsx-tests] run failures (${runFailures.length}):`);
    for (const failure of runFailures) lines.push(`[tsx-tests]   - ${failure}`);
  }
  return lines;
}

export function buildArtifact({
  workspace,
  invocation,
  workers,
  discovered,
  partition,
  records,
  failures,
  totalMs,
  toLabel,
  shard,
  batchSize,
  invocations,
  runFailures = [],
}) {
  const byFile = new Map(records.filter((record) => record.file).map((r) => [r.file, r]));
  const check = verifyAssignment(discovered, partition);
  return {
    kind: 'tsx-tests',
    workspace,
    invocation: invocation ?? null,
    workers,
    ...(shard ? { shard } : {}),
    ...(invocations !== undefined ? { batchSize, invocations } : {}),
    discoveredCount: check.discoveredCount,
    assignedCount: check.assignedUniqueCount,
    assignment: {
      ok: check.ok,
      assignedTotal: check.assignedCount,
      missing: check.missing.map(toLabel),
      duplicate: check.duplicate.map(toLabel),
      unexpected: check.unexpected.map(toLabel),
    },
    status: failures.length > 0 || runFailures.length > 0 ? 'fail' : 'ok',
    totalMs: Math.round(totalMs),
    // Every file runs in its own process, batched or not, so each file carries
    // its own duration and verdict. A file with no record is genuinely 'skipped'
    // — a real signal, not a reporting artefact of a shared batch process.
    files: assignments(partition).map((entry) => {
      const record = byFile.get(entry.file);
      return {
        file: toLabel(entry.file),
        lane: entry.lane,
        worker: entry.worker,
        ms: record ? Math.round(record.ms) : null,
        status: record ? (record.status === 0 ? 'ok' : 'fail') : 'skipped',
      };
    }),
    failures: failures.map((failure) => ({ label: failure.label, status: failure.status })),
    runFailures,
    slowest: rankSlowest(records).map((record) => ({
      label: record.label,
      ms: Math.round(record.ms),
    })),
  };
}

async function main() {
  // Argument errors are operator typos, not crashes: surface the one-line reason
  // the way the usage error below does, rather than seven frames of module-loader
  // stack burying it.
  let parsed;
  let fileTimeoutMs;
  let batchSize;
  try {
    parsed = parseArgs(process.argv.slice(2));
    fileTimeoutMs = resolveFileTimeout();
    batchSize = resolveBatchSize(parsed.batchSize, parsed.noBatch);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const { roots, cwd: cwdArg, tsconfig, nodeTest, workers: workersArg, shard } = parsed;
  const cwd = cwdArg ? resolve(cwdArg) : process.cwd();

  if (roots.length === 0) {
    console.error(
      'Usage: run-tsx-tests.mjs [--cwd <dir>] [--tsconfig <file>] [--node-test] [--workers <n>] [--batch-size <n> | --no-batch] [--shard <index/total>] <dir-or-test-file> [...]',
    );
    process.exitCode = 1;
    return;
  }

  normalizeTimingsDir();
  const workers = resolveWorkers(workersArg);
  let tests = selectShard(discoverTests(roots, cwd), shard);
  const selectionFile = process.env.FARMSLOT_CI_TEST_SELECTION;
  if (selectionFile) {
    const selection = JSON.parse(readFileSync(selectionFile, 'utf8'));
    const selected = new Set(selection.files.map((file) => resolve(file)));
    tests = tests.filter(
      (file) => !file.startsWith(`${resolve(selection.root)}/`) || selected.has(file),
    );
    if (tests.length === 0) {
      console.log('No dependency-affected tests in this invocation.');
      return;
    }
  }
  if (tests.length === 0) {
    console.error(`No .test.ts files selected under: ${roots.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  const sources = new Map();
  const source = (file) => {
    if (!sources.has(file)) sources.set(file, readFileSync(file, 'utf8'));
    return sources.get(file);
  };
  const partition = partitionTests(tests, {
    workers,
    nodeTest,
    classify: (file) => classifyTest(source(file)),
    usesMocks: (file) => usesModuleMocks(source(file)),
  });

  // Every file's state and private TMPDIR live here; removed when the run ends,
  // interrupted or not, together with any per-file tmux sandbox still open.
  const runRoot = mkdtempSync(join(tmpdir(), 'fst-'));
  let env;
  // Each cleanup reports its own failure: one cannot skip the other.
  const cleanupStep = (step) => {
    try {
      step();
    } catch (error) {
      // Reported and failing: a directory or sandbox server left behind is a broken run.
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  };
  const closeSandbox = () => {
    cleanupStep(() => rmSync(runRoot, { recursive: true, force: true }));
    // A file that outlived an interrupt's stop deadline never reached its own close.
    for (const [dir, sandbox] of openSandboxes) {
      openSandboxes.delete(dir);
      cleanupStep(() => closeTmuxSandbox(sandbox));
    }
  };
  process.once('exit', closeSandbox);
  // An interrupted run stops its test processes, removes its directories and
  // ends the tmux servers of files still open, then dies by the same signal. A second signal during
  // that shutdown gets the default action: the operator's override, which
  // skips the cleanup.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      interrupted = true;
      stopChildren(signal)
        .catch((error) => {
          // Reported and failing; the directories and sandbox are still removed.
          console.error(error instanceof Error ? error.message : String(error));
          process.exitCode = 1;
        })
        .finally(() => {
          closeSandbox();
          process.kill(process.pid, signal);
        });
    });
  }
  env = childEnvironment();
  const toLabel = (file) => relative(cwd, file);

  // Reject a bad partition before spending minutes running tests: a lost file
  // would otherwise look like a green run over a smaller suite.
  const assignmentCheck = verifyAssignment(tests, partition);
  if (!assignmentCheck.ok) {
    for (const line of assignmentDiagnosticLines(assignmentCheck, toLabel)) console.error(line);
    process.exitCode = 1;
    return;
  }

  // Buffer per-file output only when lanes can actually interleave; a single
  // active lane keeps the historical live-streaming behaviour.
  const activeLanes = workerLanes(partition).filter((lane) => lane.length > 0);
  const buffered = activeLanes.length > 1;
  const context = {
    cwd,
    env,
    tsconfig,
    toLabel,
    buffered: false,
    runRoot,
    fileTimeoutMs,
    files: { count: 0 },
    invocations: { count: 0 },
    runFailures: [],
  };
  const started = performance.now();
  const records = [];
  const sharedPool = watchSharedPool();

  // `--node-test` files run one process per file, one at a time; a shared process is
  // what let `--test` skip a whole batch silently. Module-mock files are on the workers.
  if (!partition.moduleMockParallel)
    records.push(
      ...(await runLaneSequentially(partition.moduleMock, { ...context, moduleMock: true })),
    );

  // Serial files run alone, before the workers start; those using module mocks get the flag.
  const serialMocks = new Set(partition.serialModuleMocks ?? []);
  records.push(
    ...(await runLaneSequentially(
      partition.serial.map((file) => ({ file, moduleMock: serialMocks.has(file) })),
      context,
    )),
  );
  const parallelRecords = await Promise.all(
    activeLanes.map((lane) =>
      runLaneSequentially(laneUnits(lane, batchSize), { ...context, buffered }),
    ),
  );
  records.push(...parallelRecords.flat());

  const totalMs = performance.now() - started;
  const labelled = records.map((record) => ({ ...record, label: toLabel(record.file) }));
  const failures = labelled.filter((record) => record.status !== 0);
  const report = {
    workspace: basename(cwd),
    invocation: roots.join(' '),
    workers,
    discovered: tests,
    partition,
    records: labelled,
    failures,
    totalMs,
    toLabel,
    shard,
    batchSize,
    invocations: context.invocations.count,
    runFailures: context.runFailures,
  };

  for (const line of summaryLines(report)) console.log(line);
  const poolFailure = sharedPoolFailure(sharedPool.stop());
  if (poolFailure) console.error(poolFailure);
  const artifactPath = writeTimingArtifact(
    `tsx-tests-${report.workspace}${selectionFile ? `-${createHash('sha256').update(roots.join('\0')).digest('hex').slice(0, 12)}` : ''}.json`,
    buildArtifact(report),
  );
  if (artifactPath) console.log(`[tsx-tests] timings artifact: ${artifactPath}`);

  finish(failures.length > 0 || poolFailure || context.runFailures.length > 0 ? 1 : 0);
}

if (isMainModule(import.meta.url)) await main();
