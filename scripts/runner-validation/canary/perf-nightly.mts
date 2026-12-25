// Nightly performance suite: measures, appends to $CANARY_HOME/perf-history.jsonl, compares with the
// last clean runs on this host, and renders and drops the trend board. No model is called.
//
//   node --import tsx scripts/runner-validation/canary/perf-nightly.mts [--home <dir>] [--no-publish]
//     [--render-only]   compare, render and publish the last stored run without measuring
//
// Exit status: 0 quiet, 1 a regression or budget breach, 2 a suite could not measure.
// PERF_LOAD_1M        load average taken before the caller did any work (now)
// PERF_SLOT_PARTS     Slot View parts, `all` for every one (switching,diffs,load)
// CANARY_KEEP_RUNS    evidence directories kept (14)
// FARMSLOT_CHROME     Chrome to measure in
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, hostname, loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { workspacePackages } from '../../build-dist-atomic.mjs';
import { freePort, poll, startReaper, stopProcess } from '../lib/isolated-stack.mjs';
import { bundleMetrics, canaryMetrics, slotMetrics, streamMetrics } from './perf-metrics.mjs';
import type { StreamResult } from './perf-metrics.mjs';
import { renderBoard } from './perf-board.mjs';
import { alertsOf, compareRun, describeAlert, hostState, type PerfRun } from './perf-trend.mjs';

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

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  // The reaper stops the process groups once this process is gone.
  process.once(signal, () => process.exit(1));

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

/** Exit code of a command in its own process group, stopped after `minutes`. */
async function run(
  command: string,
  argv: string[],
  logFile: string,
  env: NodeJS.ProcessEnv = {},
  minutes = 5,
): Promise<number | null> {
  const child = start(command, argv, logFile, env);
  const timer = setTimeout(() => void stopProcess(child), minutes * 60_000);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
  } finally {
    clearTimeout(timer);
  }
}
async function mustRun(...options: Parameters<typeof run>) {
  const code = await run(...options);
  if (code !== 0) throw new Error(`${path.basename(options[2])}: exit ${code}, see ${options[2]}`);
}

type Suite = (out: string) => Promise<PerfRun['metrics']>;

const canary: Suite = async (out) => {
  const script = 'scripts/runner-validation/canary/canary.mts';
  const only = ['--profile', 'nightly', '--target', 'isolated', '--only', 'performance'];
  // Exit 1 is also a missed budget; the snapshot tells that from a run that measured nothing.
  await run(
    process.execPath,
    ['--import', 'tsx', script, ...only, '--evidence', out],
    path.join(out, 'canary.log'),
    { TSX_TSCONFIG_PATH: path.join(root, 'services/gateway/tsconfig.json') },
  );
  return canaryMetrics(await readJson(path.join(out, 'performance/snapshot.json')));
};

const stream: Suite = async (out) => {
  const recipe = await readJson(
    path.join(root, 'scripts/runner-validation/native-stream-latency.recipe.json'),
  );
  const { entry, nodes } = recipe.workflow;
  let metrics: PerfRun['metrics'] = {};
  // The recipe owns the commands and their budgets. Unlike a recipe run, a missed budget does not
  // stop the next node: its numbers belong in the history too.
  for (let name = entry; nodes[name].action === 'command'; name = nodes[name].next) {
    const env = { FARMSLOT_LATENCY_PROOF_OUTPUT: out };
    await run('bash', ['-c', nodes[name].cmd], path.join(out, `${name}.log`), env);
    const result: StreamResult = await readJson(path.join(out, `${name}.json`));
    if (!result.inOrder || !result.fleetDelivered)
      throw new Error(`${name}: lost or late deltas or broadcasts, see ${out}/${name}.json`);
    metrics = { ...metrics, ...streamMetrics(result) };
  }
  return metrics;
};

const slotView: Suite = async (out) => {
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
  try {
    const listening = async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok || undefined;
      } catch (error) {
        if (error instanceof TypeError) return undefined; // Not listening yet.
        throw error;
      }
    };
    await poll('Chrome', listening, 30_000);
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
  return slotMetrics((await readJson(path.join(out, 'results.json'))).results);
};

const bundle: Suite = async () => {
  const script = 'scripts/quality/check-bundle-budget.mjs';
  const { stdout, stderr } = spawnSync(process.execPath, [script, '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 20e6,
  });
  if (!stdout) throw new Error(stderr);
  const { budgets } = await readJson(path.join(root, 'scripts/quality/bundle-budget.json'));
  return bundleMetrics(JSON.parse(stdout), budgets);
};

/** Workers and proofs import built packages; the bundle and Slot View need the built UI. */
async function build(out: string) {
  const packages = [...workspacePackages(root)]
    .filter(([, { dir, pkg }]) => dir.includes('/packages/') && pkg.scripts?.build)
    .map(([name]) => name);
  const script = 'scripts/build-dist-atomic.mjs';
  await mustRun(process.execPath, [script, root, ...packages], path.join(out, 'build.log'));
  const ui = ['--cwd', 'apps/command-center/ui', 'build'];
  await mustRun('yarn', ui, path.join(out, 'build-ui.log'));
}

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
  await build(evidence);
  // One at a time: suites that share the CPU would measure each other.
  for (const [name, suite] of Object.entries({ canary, stream, 'slot-view': slotView, bundle })) {
    const out = path.join(evidence, name);
    await mkdir(out, { recursive: true });
    const started = Date.now();
    const outcome = (status: 'ok' | 'error', error?: string) => {
      const durationS = Math.round((Date.now() - started) / 1000);
      result.suites[name] = { status, durationS, ...(error ? { error } : {}) };
      log(`${name}: ${status} in ${durationS}s${error ? `, ${error}` : ''}`);
    };
    try {
      Object.assign(result.metrics, await suite(out));
      outcome('ok');
    } catch (error) {
      // The other suites still measure; the board and the exit status show the lost one.
      outcome('error', error instanceof Error ? error.message : String(error));
      if (result.status === 'clean') result.status = 'partial';
    }
  }
  await writeFile(path.join(evidence, 'run.json'), JSON.stringify(result, null, 2));
  return result;
}

async function removeOldEvidence() {
  const keep = Number(process.env.CANARY_KEEP_RUNS || 14);
  const names = (await readdir(path.join(home, 'runs'))).filter((name) => /^perf-\d/.test(name));
  for (const name of names.sort().slice(0, -keep))
    await rm(path.join(home, 'runs', name), { recursive: true });
}

async function readHistory(): Promise<PerfRun[]> {
  const lines = (await readFile(historyFile, 'utf8')).split('\n').filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function drop(...options: string[]) {
  const out = execFileSync('farmslot', ['drop', ...options, '--tag', 'performance', '--json'], {
    encoding: 'utf8',
  });
  log(`dropped ${/"viewUrl":\s*"([^"]+)"/.exec(out)?.[1] ?? out.trim()}`);
}

await mkdir(home, { recursive: true });
if (!args['render-only']) {
  const measured = await measure();
  await appendFile(historyFile, `${JSON.stringify(measured)}\n`);
  if (measured.status !== 'skipped') await removeOldEvidence();
}
const history = await readHistory();
const latest = history.at(-1);
if (!latest) throw new Error(`No runs in ${historyFile}`);
const comparisons = compareRun(latest, history.slice(0, -1));
const alerts = alertsOf(comparisons);
const failed = Object.values(latest.suites).filter(({ status }) => status === 'error').length;
await writeFile(boardFile, renderBoard(history, comparisons));
log(
  `${latest.status} ${latest.sha.slice(0, 8)}: ${comparisons.length} metrics, ${alerts.length} alerts, ${failed} failed suites`,
);
for (const alert of alerts) log(describeAlert(alert));
if (!args['no-publish']) {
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
reaper.done();
process.exitCode = failed ? 2 : alerts.length ? 1 : 0;
