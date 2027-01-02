'use strict';
// Running a checklist step's deterministic command: what its mark prints about lint, and the
// detached form for commands that outlive one tool call of the worker's shell.

const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  enumerateChecklistCheckboxes,
  readFrozenTerminalContract,
} = require('./checklist-target.cjs');
const { atomicWrite, parseChecklist, readJson } = require('./mark-io.cjs');
const { markCallerEnv } = require('./review-row-marks.cjs');
const { deterministicChecks } = require('./worker-terminal-contract.cjs');

const JOB_ENV = 'FARMSLOT_DETACHED_MARK_JOB';
const STEP = /^[1-9]\d*$/;
const STILL_RUNNING = 3;
/** A mark refused at once (order, missing command) answers in the call that started it. */
const EARLY_EXIT_MS = 1_500;
const START_TIMEOUT_MS = 30_000;
const ANSI = /\u001b\[[0-9;]*m/g;
// ESLint's default "stylish" line: `  12:5  warning  Message text  plugin/rule-id`.
const STYLISH_WARNING = /^\s+(\d+:\d+)\s+warning\s+(.+?)\s{2,}(\S+)\s*$/;
const MAX_WARNING_PLACES = 10;

/** ESLint warnings of a check log, most frequent rule first. */
function eslintWarnings(log) {
  const rules = new Map();
  let file = '';
  for (const raw of log.replace(ANSI, '').split(/\r?\n/)) {
    const warning = STYLISH_WARNING.exec(raw);
    if (warning) {
      const places = rules.get(warning[3]) ?? [];
      places.push(`${file}:${warning[1]}`);
      rules.set(warning[3], places);
    } else if (raw && !/^\s/.test(raw)) file = raw.trim();
  }
  return [...rules]
    .map(([rule, places]) => ({ rule, places }))
    .sort((a, b) => b.places.length - a.places.length || a.rule.localeCompare(b.rule));
}

const receiptDir = (taskDir, checklist) =>
  path.join(taskDir, 'artifacts', 'deterministic-checks', checklist);

function readJsonIfPresent(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** A passing check hides its warnings in the log, where nobody looks: the mark names them. */
function printLintWarnings(taskDir, checklist, stepNumber) {
  const receipt = readJsonIfPresent(
    path.join(receiptDir(taskDir, checklist), `${stepNumber}.json`),
  );
  const log = receipt?.logPath && path.join(taskDir, receipt.logPath);
  if (!log || !fs.existsSync(log)) return;
  const warnings = eslintWarnings(fs.readFileSync(log, 'utf8'));
  if (!warnings.length) return;
  const total = warnings.reduce((count, { places }) => count + places.length, 0);
  console.log(
    `ESLint warnings: ${total} (${warnings.map(({ rule, places }) => `${rule}: ${places.length}`).join(', ')})`,
  );
  const places = warnings.flatMap(({ rule, places: at }) => at.map((place) => `${place}  ${rule}`));
  for (const place of places.slice(0, MAX_WARNING_PLACES)) console.log(`  ${place}`);
  if (places.length > MAX_WARNING_PLACES)
    console.log(`  ${places.length - MAX_WARNING_PLACES} more in ${receipt.logPath}`);
}

/** Runs the step's command, or reuses its receipt; false when the step declares none. */
function executeDeterministicMark(taskDir, checklist, stepNumber) {
  let declared = true;
  try {
    declared = deterministicChecks.execute(taskDir, checklist, stepNumber);
    return declared;
  } finally {
    if (declared) printLintWarnings(taskDir, checklist, stepNumber);
  }
}

function declaresCommand(taskDir, checklist, stepNumber) {
  const markdown = fs.readFileSync(path.join(taskDir, checklist), 'utf8');
  return [
    ...(readFrozenTerminalContract(taskDir, checklist)?.deterministicChecks ?? []),
    ...deterministicChecks.declarations(markdown, checklist),
  ].some((step) => step.checklist === checklist && step.stepNumber === stepNumber);
}

const jobFile = (taskDir, checklist, stepNumber) =>
  path.join(receiptDir(taskDir, checklist), `${stepNumber}.detached.json`);

/** Whether the job's own mark process still runs; a reused pid names another command. */
function jobRuns(job) {
  if (!job?.pid || job.finishedAt) return false;
  try {
    process.kill(job.pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code !== 'EPERM') throw error;
  }
  const ps = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(job.pid)], {
    encoding: 'utf8',
  });
  // A sandbox can refuse `ps`; the live pid is the best answer left.
  return ps.status !== 0 || !ps.stdout.trim() || ps.stdout.includes(path.basename(job.script));
}

/** In the detached process: the job names this process, and its exit code once it ends. */
function recordDetachedJob() {
  const file = process.env[JOB_ENV];
  if (!file) return false;
  // The step's command and its children are not this job.
  delete process.env[JOB_ENV];
  const job = { ...readJsonIfPresent(file), pid: process.pid };
  atomicWrite(file, `${JSON.stringify(job, null, 2)}\n`);
  process.on('exit', (exitCode) => {
    const finished = { ...job, exitCode, finishedAt: new Date().toISOString() };
    atomicWrite(file, `${JSON.stringify(finished, null, 2)}\n`);
  });
  return true;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const poll = (taskDir, stepNumber) => `${path.join(taskDir, 'mark')} status ${stepNumber}`;

/** Why a foreground mark of this step must wait, or null. */
function detachedJobRefusal(taskDir, checklist, stepNumber) {
  if (!jobRuns(readJsonIfPresent(jobFile(taskDir, checklist, stepNumber)))) return null;
  return `step ${stepNumber} is already being marked by a detached run; read it with ${poll(taskDir, stepNumber)}`;
}

/** Starts `mark N` in its own session and returns; `mark status N` reads how it went. */
function startDetachedMark({ taskDir, checklist, signal, stepNumber, script, markArgs }) {
  if (!declaresCommand(taskDir, checklist, stepNumber)) {
    console.error(
      `step ${stepNumber} runs no command, so there is nothing to detach; mark it without --detach`,
    );
    return 2;
  }
  const running = detachedJobRefusal(taskDir, checklist, stepNumber);
  if (running) {
    console.log(running);
    return 0;
  }
  const file = jobFile(taskDir, checklist, stepNumber);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const outputPath = path.join(path.dirname(file), `${stepNumber}-${randomUUID()}.mark.log`);
  // The detached process adds its pid and, when it ends, its exit code.
  const job = {
    schemaVersion: 1,
    stepNumber,
    checklist,
    script,
    pid: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    outputPath: path.relative(taskDir, outputPath),
  };
  atomicWrite(file, `${JSON.stringify(job, null, 2)}\n`);
  const output = fs.openSync(outputPath, 'wx', 0o644);
  try {
    spawn(
      process.execPath,
      [script, taskDir, '--checklist', checklist, '--signal', signal, ...markArgs],
      {
        detached: true,
        stdio: ['ignore', output, output],
        env: { ...markCallerEnv(), [JOB_ENV]: file },
      },
    ).unref();
  } finally {
    fs.closeSync(output);
  }
  const startedAt = Date.now();
  for (;;) {
    const now = readJsonIfPresent(file);
    if (now?.finishedAt) return printDetachedStatus(taskDir, checklist, stepNumber);
    const waited = Date.now() - startedAt;
    if (now?.pid && waited > EARLY_EXIT_MS) break;
    if (waited > START_TIMEOUT_MS) {
      console.error(`the detached run of step ${stepNumber} did not start; see ${outputPath}`);
      return 1;
    }
    pause(50);
  }
  console.log(`step ${stepNumber} is running detached; read it with ${poll(taskDir, stepNumber)}`);
  return 0;
}

function lastLines(file, count) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-count);
}

/** Prints how the step's mark stands: 0 marked, 1 not marked, 3 still running. */
function printDetachedStatus(taskDir, checklist, stepNumber) {
  const job = readJsonIfPresent(jobFile(taskDir, checklist, stepNumber));
  const row = enumerateChecklistCheckboxes(
    fs.readFileSync(path.join(taskDir, checklist), 'utf8'),
  ).find((item) => item.stepNumber === stepNumber);
  if (!row) {
    console.error(`checklist step ${stepNumber} not found in ${checklist}`);
    return 1;
  }
  if (jobRuns(job)) {
    const receipt = readJsonIfPresent(
      path.join(receiptDir(taskDir, checklist), `${stepNumber}.json`),
    );
    const seconds = Math.round((Date.now() - Date.parse(job.startedAt)) / 1000);
    console.log(`step ${stepNumber} is still running after ${seconds}s`);
    if (receipt?.status === 'running')
      for (const line of lastLines(path.join(taskDir, receipt.logPath), 5))
        console.log(`  ${line}`);
    return STILL_RUNNING;
  }
  if (job?.finishedAt) {
    for (const line of lastLines(path.join(taskDir, job.outputPath), 60)) console.log(line);
    if (job.exitCode !== 0) return 1;
  } else if (job) {
    console.error(
      `the detached run of step ${stepNumber} stopped without a result; start it again with ${path.join(taskDir, 'mark')} ${stepNumber} --detach`,
    );
    if (!row.checked) return 1;
  }
  console.log(`step ${stepNumber} is ${row.checked ? 'marked' : 'not marked'}: ${row.rawLabel}`);
  return row.checked ? 0 : 1;
}

/**
 * The step's command can run for many minutes, detached from the worker, so the checklist and the
 * signal are read again before the tick: writing what was read before it would undo an edit made
 * meanwhile, or set a run that ended meanwhile back to running.
 */
function rereadAfterCommand(taskPath, signalPath, before, runContinues) {
  const original = fs.readFileSync(taskPath, 'utf8');
  const parsed = parseChecklist(original);
  const item = parsed.items.find((entry) => entry.stepNumber === before.stepNumber);
  if (item?.rawLabel !== before.rawLabel)
    throw new Error(`step ${before.stepNumber} changed while its command ran; mark the step again`);
  const { status } = readJson(signalPath);
  if (runContinues && (status === 'complete' || status === 'blocked'))
    throw new Error(
      `the run ended (status=${status}) while the command of step ${before.stepNumber} ran; the step was not marked`,
    );
  return { original, parsed, item };
}

/**
 * The exit code of `mark status N`, `mark N --detach` or a mark whose step a detached run is
 * still marking; null when this process makes the mark itself.
 */
function detachedMarkExit({ taskPath, signalPath, stepRaw, rest, script }) {
  const taskDir = path.dirname(taskPath);
  const checklist = path.basename(taskPath);
  if (String(stepRaw).toLowerCase() === 'status') {
    if (rest.length === 1 && STEP.test(rest[0]))
      return printDetachedStatus(taskDir, checklist, Number(rest[0]));
    console.error('status needs a step number: ./mark status N');
    return 2;
  }
  const numbered = STEP.test(stepRaw);
  if (rest.includes('--detach')) {
    if (!numbered || rest.includes('--skip')) {
      console.error('--detach applies to a step that runs a command: ./mark N --detach');
      return 2;
    }
    return startDetachedMark({
      taskDir,
      checklist,
      signal: path.basename(signalPath),
      stepNumber: Number(stepRaw),
      script,
      markArgs: [stepRaw, ...rest.filter((arg) => arg !== '--detach')],
    });
  }
  if (recordDetachedJob() || !numbered) return null;
  const running = detachedJobRefusal(taskDir, checklist, Number(stepRaw));
  if (!running) return null;
  console.error(running);
  return 1;
}

module.exports = {
  detachedMarkExit,
  eslintWarnings,
  execute: executeDeterministicMark,
  rereadAfterCommand,
};
