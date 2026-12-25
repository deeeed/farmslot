// Nightly performance suite: measures, appends to $CANARY_HOME/perf-history.jsonl, compares with the
// last clean runs on this host, and renders and drops the trend board. No model is called.
//
//   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
//     scripts/runner-validation/canary/perf-nightly.mts [--home <dir>] [--no-publish]
//     [--render-only]   compare, render and publish the last stored run without measuring
//
// Exit status: 0 quiet, 1 a regression or budget breach, 2 a suite could not measure or the board not publish.
// FARMSLOT_HOME       holds the gateway profile the drops go to
// PERF_LOAD_1M        load average taken before the caller did any work (now)
// PERF_SLOT_PARTS     Slot View parts, `all` for every one (switching,diffs,load)
// CANARY_KEEP_RUNS    evidence directories kept (14)
// FARMSLOT_CHROME     Chrome to measure in
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, hostname, loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { workspacePackages } from '../../build-dist-atomic.mjs';
import { freePort, poll, startReaper, stopProcess, writeAtomic } from '../lib/isolated-stack.mjs';
import { bundleMetrics, canaryMetrics, slotMetrics, streamMetrics } from './perf-metrics.mjs';
import type { StreamResult } from './perf-metrics.mjs';
import { renderBoard } from './perf-board.mjs';
import {
  alertsOf,
  compareRun,
  describeAlert,
  hostState,
  type MetricComparison,
  type PerfRun,
  unmeasured,
} from './perf-trend.mjs';

const { values: args } = parseArgs({
  options: {
    home: { type: 'string', default: process.env.CANARY_HOME ?? `${homedir()}/farmslot-canary` },
    'no-publish': { type: 'boolean', default: false },
    'render-only': { type: 'boolean', default: false },
  },
});
const root = path.resolve(import.meta.dirname, '../../..');
const home = path.resolve(args.home);
const historyFile = path.join(home, 'perf-history.jsonl');
const boardFile = path.join(home, 'perf-trend.html');
const CHROME =
  process.env.FARMSLOT_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const reaper = startReaper();
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const log = (text: string) => console.log(`[perf ${new Date().toISOString()}] ${text}`);

let active: ChildProcess | undefined;

/** SIGINT to the command alone, so a proof can take its own stack down, then SIGTERM to what is left. */
async function stopCommand(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGINT');
  await Promise.race([exited, delay(30_000, undefined, { ref: false })]);
  await stopProcess(child);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  // The reaper stops any process group left once this process is gone.
  process.once(
    signal,
    () => void (active ? stopCommand(active) : Promise.resolve()).finally(() => process.exit(1)),
  );

function start(command: string, argv: string[], logFile: string, env: NodeJS.ProcessEnv = {}) {
  const fd = openSync(logFile, 'w');
  const child = spawn(command, argv, {
    cwd: root,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ...env },
  });
  closeSync(fd);
  reaper.group(child.pid);
  return child;
}

function killGroup(child: ChildProcess) {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    // Nothing is left to stop: the group is gone, or macOS answers EPERM as only zombies remain.
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

/** Exit code of a command in its own process group, stopped after `minutes`. */
async function run(
  command: string,
  argv: string[],
  logFile: string,
  env: NodeJS.ProcessEnv = {},
  minutes = 5,
): Promise<number | null> {
  const child = start(command, argv, logFile, env);
  active = child;
  const timer = setTimeout(() => void stopCommand(child), minutes * 60_000);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
  } finally {
    clearTimeout(timer);
    active = undefined;
    killGroup(child); // A command can exit and leave the ones it started, as a stopped build does.
  }
}
async function mustRun(...options: Parameters<typeof run>) {
  const code = await run(...options);
  if (code !== 0) throw new Error(`${path.basename(options[2])}: exit ${code}, see ${options[2]}`);
}

/** Fails a command that exited for a reason other than a budget its metrics show. */
function assertAccounted(code: number | null, metrics: PerfRun['metrics'], evidence: string) {
  const missed = Object.values(metrics).some(({ verdict }) => verdict === 'fail');
  if (code !== 0 && !(code === 1 && missed))
    throw new Error(`exit ${code} without a missed budget, see ${evidence}`);
}

/** Records what it measured as it goes: a later failure must not lose a breach already seen. */
type Suite = (out: string, record: (metrics: PerfRun['metrics']) => void) => Promise<void>;

const canary: Suite = async (out, record) => {
  const script = 'scripts/runner-validation/canary/canary.mts';
  const only = ['--profile', 'nightly', '--target', 'isolated', '--only', 'performance'];
  const code = await run(
    process.execPath,
    ['--import', 'tsx', script, ...only, '--evidence', out],
    path.join(out, 'canary.log'),
    { TSX_TSCONFIG_PATH: path.join(root, 'services/gateway/tsconfig.json') },
  );
  const snapshot = await readJson(path.join(out, 'performance/snapshot.json'));
  const metrics = canaryMetrics(snapshot);
  record(metrics);
  const { cleanupErrors } = await readJson(path.join(out, 'results.json'));
  if (cleanupErrors.length) throw new Error(`cleanup failed: ${cleanupErrors.join('; ')}`);
  const lost = snapshot.coverage.filter(({ measured }: { measured: boolean }) => !measured);
  if (lost.length) throw new Error(`unmeasured: ${JSON.stringify(lost)}`);
  assertAccounted(code, metrics, path.join(out, 'canary.log'));
};

const stream: Suite = async (out, record) => {
  const recipe = await readJson(
    path.join(root, 'scripts/runner-validation/native-stream-latency.recipe.json'),
  );
  const { entry, nodes } = recipe.workflow;
  // The recipe owns the commands and their budgets. Unlike a recipe run, a missed budget does not
  // stop the next node: its numbers belong in the history too.
  for (let name = entry; nodes[name].action === 'command'; name = nodes[name].next) {
    const env = { FARMSLOT_LATENCY_PROOF_OUTPUT: out };
    const file = path.join(out, `${name}.log`);
    const code = await run('bash', ['-c', nodes[name].cmd], file, env);
    const result: StreamResult = await readJson(path.join(out, `${name}.json`));
    if (!result.inOrder) throw new Error(`${name}: lost or reordered deltas, see ${file}`);
    const metrics = streamMetrics(result);
    record(metrics);
    if (result.teardownErrors.length)
      throw new Error(`${name}: teardown failed: ${result.teardownErrors.join('; ')}`);
    assertAccounted(code, metrics, file);
  }
};

const slotView: Suite = async (out, record) => {
  const port = await freePort();
  const profile = await mkdtemp(path.join(tmpdir(), 'perf-nightly-chrome-'));
  reaper.path(profile);
  const chrome = start(
    CHROME,
    [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    path.join(out, 'chrome.log'),
  );
  const unusable = new Promise<never>((_, reject) => chrome.once('error', reject));
  try {
    const listening = async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok || undefined;
      } catch (error) {
        if (error instanceof TypeError) return undefined; // Not listening yet.
        throw error;
      }
    };
    await Promise.race([poll('Chrome', listening, 30_000), unusable]);
    const parts = process.env.PERF_SLOT_PARTS ?? 'switching,diffs,load';
    await mustRun(
      process.execPath,
      ['--import', 'tsx', 'apps/command-center/scripts/prove-slot-view-perf.mjs'],
      path.join(out, 'slot-view.log'),
      {
        FARMSLOT_CDP_PORT: String(port),
        WORKBENCH_PROOF_OUTPUT: out,
        ...(parts === 'all' ? {} : { SLOT_PERF_ONLY: parts }),
      },
      10,
    );
  } finally {
    await stopProcess(chrome);
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
  const metrics = slotMetrics((await readJson(path.join(out, 'results.json'))).results);
  if (!Object.keys(metrics).length) throw new Error('no Slot View part ran: check PERF_SLOT_PARTS');
  record(metrics);
};

const bundle: Suite = async (_out, record) => {
  const script = 'scripts/quality/check-bundle-budget.mjs';
  const { stdout, stderr } = spawnSync(process.execPath, [script, '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 20e6,
  });
  if (!stdout) throw new Error(stderr);
  const { budgets } = await readJson(path.join(root, 'scripts/quality/bundle-budget.json'));
  record(bundleMetrics(JSON.parse(stdout), budgets));
};

/** Workers and proofs import built packages. */
const packages: Suite = async (out) => {
  const names = [...workspacePackages(root)]
    .filter(([, { dir, pkg }]) => dir.includes('/packages/') && pkg.scripts?.build)
    .map(([name]) => name);
  const script = 'scripts/build-dist-atomic.mjs';
  await mustRun(process.execPath, [script, root, ...names], path.join(out, 'build.log'));
};
/** Slot View and the bundle budget measure the built UI. */
const ui: Suite = async (out) => {
  const argv = ['--cwd', 'apps/command-center/ui', 'build'];
  await mustRun('yarn', argv, path.join(out, 'build.log'));
};

const BUILDS = { 'build-packages': packages, 'build-ui': ui };
const SUITES = {
  'build-packages': packages,
  canary,
  stream,
  'build-ui': ui,
  'slot-view': slotView,
  bundle,
};

async function measure(): Promise<PerfRun> {
  const load = loadavg();
  const before = Number(process.env.PERF_LOAD_1M || load[0]);
  const cpus = availableParallelism();
  const state = hostState(before, cpus);
  const at = new Date().toISOString();
  const result: PerfRun = {
    v: 1,
    at,
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    host: hostname(),
    cpus,
    load: [before, ...load.slice(1)],
    status: state === 'skip' ? 'skipped' : state === 'noisy' ? 'noisy' : 'clean',
    suites: {},
    metrics: {},
  };
  if (state === 'skip') return result;
  const evidence = path.join(home, 'runs', `perf-${at.replace(/[-:]|\.\d+/g, '')}`);
  await mkdir(evidence, { recursive: true });
  // One at a time: suites that share the CPU would measure each other.
  for (const [name, suite] of Object.entries(SUITES)) {
    const out = path.join(evidence, name);
    await mkdir(out, { recursive: true });
    const started = Date.now();
    const outcome = (status: 'ok' | 'error', error?: string) => {
      const durationS = Math.round((Date.now() - started) / 1000);
      result.suites[name] = { status, durationS, ...(error ? { error } : {}) };
      log(`${name}: ${status} in ${durationS}s${error ? `, ${error}` : ''}`);
    };
    try {
      await suite(out, (metrics) => Object.assign(result.metrics, metrics));
      outcome('ok');
    } catch (error) {
      // The other suites still measure; the board and the exit status show the lost one.
      outcome('error', error instanceof Error ? error.message : String(error));
      if (result.status === 'clean') result.status = 'partial';
      if (name in BUILDS) break; // What follows would measure an older build.
    }
  }
  await writeFile(path.join(evidence, 'run.json'), JSON.stringify(result, null, 2));
  return result;
}

async function removeOldEvidence() {
  const keep = Number(process.env.CANARY_KEEP_RUNS || 14);
  const names = (await readdir(path.join(home, 'runs'))).filter((name) =>
    /^perf-\d{8}T\d{6}Z$/.test(name),
  );
  for (const name of names.sort().slice(0, -keep))
    await rm(path.join(home, 'runs', name), { recursive: true });
}

async function readHistory(): Promise<PerfRun[]> {
  const lines = (await readFile(historyFile, 'utf8')).split('\n').filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function drop(...options: string[]) {
  const cli = ['--cwd', 'apps/command-center', 'farmslot', 'drop'];
  const argv = [...cli, ...options, '--tag', 'performance', '--json'];
  const out = execFileSync('yarn', argv, { cwd: root, encoding: 'utf8', timeout: 60_000 });
  log(`dropped ${/"viewUrl":\s*"([^"]+)"/.exec(out)?.[1] ?? options.at(-1)}`);
}

await mkdir(home, { recursive: true });
if (!args['render-only']) {
  const measured = await measure();
  // Whole or not at all: half a line would break every later night.
  const stored = existsSync(historyFile) ? await readFile(historyFile, 'utf8') : '';
  await writeAtomic(historyFile, `${stored}${JSON.stringify(measured)}\n`);
  if (measured.status !== 'skipped') await removeOldEvidence();
}
const history = await readHistory();
const latest = history.at(-1);
if (!latest) throw new Error(`No runs in ${historyFile}`);
const earlier = history.slice(0, -1);
const comparisons = compareRun(latest, earlier);
const alerts = alertsOf(comparisons);
const failed = Object.values(latest.suites).filter(({ status }) => status === 'error').length;
await writeFile(boardFile, renderBoard(history, [...comparisons, ...unmeasured(latest, earlier)]));
log(
  `${latest.status} ${latest.sha.slice(0, 8)}: ${comparisons.length} metrics, ${alerts.length} alerts, ${failed} failed suites`,
);
for (const alert of alerts) log(describeAlert(alert));
function publish(latest: PerfRun, alerts: MetricComparison[]) {
  const board = ['--label', 'Farmslot Nightly Performance Trend'];
  drop('--file', boardFile, ...board, '--slug', 'farmslot-nightly-performance-trend');
  if (alerts.length) {
    const title = `Performance alert: ${latest.host} ${latest.sha.slice(0, 8)}`;
    const text = [title, ...alerts.map((alert) => `- ${describeAlert(alert)}`)].join('\n');
    const label = ['--label', 'Farmslot Performance Alert'];
    // One drop, updated in place: a breach that lasts does not pile up a drop a night.
    drop('--text', text, ...label, '--slug', 'farmslot-nightly-performance-alert');
  }
}

let published = true;
try {
  if (!args['no-publish']) publish(latest, alerts);
} catch (error) {
  // The run and its board are stored; `--render-only` publishes them once the gateway answers.
  published = false;
  log(`could not publish: ${error instanceof Error ? error.message : String(error)}`);
}
reaper.done();
process.exitCode = failed || !published ? 2 : alerts.length ? 1 : 0;
