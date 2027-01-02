'use strict';
// Running a checklist step's deterministic command: what its mark prints about lint, and the
// detached form for commands that outlive one tool call of the worker's shell.

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  enumerateChecklistCheckboxes,
  readFrozenTerminalContract,
} = require('./checklist-target.cjs');
const { atomicWrite, parseChecklist, readJson } = require('./mark-io.cjs');
const { markCallerEnv } = require('./review-row-marks.cjs');
const { taskLock } = require('./task-lock.cjs');
const { deterministicChecks } = require('./worker-terminal-contract.cjs');

const JOB_ENV = 'FARMSLOT_DETACHED_MARK_JOB';
const STEP = /^[1-9]\d*$/;
const DEFAULT_WAIT_TIMEOUT_SEC = 300;
/** A mark refused at once (order, missing command) answers in the call that started it. */
const EARLY_EXIT_MS = 1_500;
const START_TIMEOUT_MS = 30_000;
/** Long enough to clear the claim of a mark that was killed. */
const CLAIM_WAIT_MS = 200;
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

function declaresCommand(taskDir, checklist, stepNumber) {
  const markdown = fs.readFileSync(path.join(taskDir, checklist), 'utf8');
  return [
    ...(readFrozenTerminalContract(taskDir, checklist)?.deterministicChecks ?? []),
    ...deterministicChecks.declarations(markdown, checklist),
  ].some((step) => step.checklist === checklist && step.stepNumber === stepNumber);
}

const jobFile = (taskDir, checklist, stepNumber) =>
  path.join(receiptDir(taskDir, checklist), `${stepNumber}.detached.json`);

/** Held by the one process marking a step with a command, from before it starts to its exit. */
const stepLock = (taskDir, checklist, stepNumber) =>
  taskLock(path.join(receiptDir(taskDir, checklist), `.${stepNumber}.mark.lock`), {
    kind: 'step mark lock',
  });

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

const poll = (taskDir, stepNumber) => `${path.join(taskDir, 'mark')} status ${stepNumber}`;

/** The live process marking this step, if any. */
const markingPid = (taskDir, checklist, stepNumber) =>
  stepLock(taskDir, checklist, stepNumber).owners().find(alive);

const alreadyMarking = (taskDir, stepNumber) =>
  `step ${stepNumber} is already being marked by another process; read it with ${poll(taskDir, stepNumber)}`;

const heldSteps = new Set();

/** Makes this process the only one that marks the step; throws while another one does. */
function claimStep(taskDir, checklist, stepNumber) {
  const key = JSON.stringify([taskDir, checklist, stepNumber]);
  if (heldSteps.has(key)) return;
  fs.mkdirSync(receiptDir(taskDir, checklist), { recursive: true });
  const lock = stepLock(taskDir, checklist, stepNumber);
  const token = lock.acquire(CLAIM_WAIT_MS);
  if (!token) throw new Error(alreadyMarking(taskDir, stepNumber));
  heldSteps.add(key);
  process.on('exit', () => lock.release(token));
}

let detached = false;

/** Runs the step's command, or reuses its receipt; false when the step declares none. */
function executeDeterministicMark(taskDir, checklist, stepNumber) {
  if (!declaresCommand(taskDir, checklist, stepNumber))
    return deterministicChecks.execute(taskDir, checklist, stepNumber);
  claimStep(taskDir, checklist, stepNumber);
  try {
    deterministicChecks.execute(taskDir, checklist, stepNumber);
  } finally {
    printLintWarnings(taskDir, checklist, stepNumber);
  }
  // An earlier detached run that failed is no longer how this step stands.
  if (!detached) fs.rmSync(jobFile(taskDir, checklist, stepNumber), { force: true });
  return true;
}

/**
 * In the detached process: claims the step, then publishes this process as its job, and its exit
 * code once it ends. Only the claim's owner writes the job, so two starts cannot share one.
 */
function becomeDetachedJob(taskDir, checklist, stepNumber, outputPath) {
  // The step's command and its children are not this job.
  delete process.env[JOB_ENV];
  detached = true;
  claimStep(taskDir, checklist, stepNumber);
  const file = jobFile(taskDir, checklist, stepNumber);
  const publish = (end) => atomicWrite(file, `${JSON.stringify({ ...job, ...end }, null, 2)}\n`);
  const job = {
    schemaVersion: 1,
    stepNumber,
    checklist,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    outputPath,
  };
  publish({});
  // Before the claim is released.
  process.prependListener('exit', (exitCode) =>
    publish({ exitCode, finishedAt: new Date().toISOString() }),
  );
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Starts `mark N` in its own session and returns; `mark status N` reads how it went. */
function startDetachedMark({ taskDir, checklist, signal, stepNumber, script, markArgs }) {
  if (!declaresCommand(taskDir, checklist, stepNumber)) {
    console.error(
      `step ${stepNumber} runs no command, so there is nothing to detach; mark it without --detach`,
    );
    return 2;
  }
  const directory = receiptDir(taskDir, checklist);
  const detachedDir = path.join(directory, '.detached');
  fs.mkdirSync(detachedDir, { recursive: true });
  const outputFile = path.join(detachedDir, `${stepNumber}-${randomUUID()}.mark.log`);
  const outputPath = path.relative(taskDir, outputFile);
  const output = fs.openSync(outputFile, 'wx', 0o644);
  let child;
  try {
    child = spawn(
      process.execPath,
      [script, taskDir, '--checklist', checklist, '--signal', signal, ...markArgs],
      {
        detached: true,
        stdio: ['ignore', output, output],
        env: { ...markCallerEnv(), [JOB_ENV]: outputPath },
      },
    );
  } finally {
    fs.closeSync(output);
  }
  child.unref();
  const startedAt = Date.now();
  for (;;) {
    const job = readJsonIfPresent(jobFile(taskDir, checklist, stepNumber));
    const waited = Date.now() - startedAt;
    if (job?.outputPath === outputPath) {
      if (job.finishedAt) return printDetachedStatus(taskDir, checklist, stepNumber);
      if (waited > EARLY_EXIT_MS) break;
    } else {
      // The claim went to another mark; the process started here ends by itself.
      const owner = markingPid(taskDir, checklist, stepNumber);
      if (owner !== undefined && owner !== child.pid) {
        console.log(alreadyMarking(taskDir, stepNumber));
        return 0;
      }
    }
    if (waited > START_TIMEOUT_MS) {
      console.error(`the detached run of step ${stepNumber} did not start; see ${outputFile}`);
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

/** Prints how the step's mark stands: 0 marked or running (JSON), 1 not marked or failed. */
function printDetachedStatus(taskDir, checklist, stepNumber, options = {}) {
  // Check the live lock owner BEFORE reading job/checklist state. On exit the detached child
  // writes CHECKLIST.md, then publishes job.finishedAt, then releases the lock — reading after
  // markingPid() observes undefined avoids a TOCTOU window where finishedAt looks null.
  const owner = markingPid(taskDir, checklist, stepNumber);
  const job = readJsonIfPresent(jobFile(taskDir, checklist, stepNumber));
  const row = enumerateChecklistCheckboxes(
    fs.readFileSync(path.join(taskDir, checklist), 'utf8'),
  ).find((item) => item.stepNumber === stepNumber);
  if (!row) {
    console.error(`checklist step ${stepNumber} not found in ${checklist}`);
    return 1;
  }
  if (owner !== undefined) {
    const receipt = readJsonIfPresent(
      path.join(receiptDir(taskDir, checklist), `${stepNumber}.json`),
    );
    const startedAt = job?.pid === owner ? job.startedAt : receipt?.startedAt;
    const seconds = Math.round((Date.now() - Date.parse(startedAt ?? '')) / 1000);
    const tail =
      receipt?.status === 'running' && receipt.logPath
        ? lastLines(path.join(taskDir, receipt.logPath), 5)
        : [];
    console.log(
      JSON.stringify({
        state: 'running',
        step: stepNumber,
        checklist,
        pid: owner,
        ...(Number.isNaN(seconds) ? {} : { elapsedSeconds: seconds }),
        ...(receipt?.logPath ? { logPath: receipt.logPath } : {}),
        ...(tail.length ? { tail } : {}),
        ...(options.timedOut ? { timedOut: true } : {}),
      }),
    );
    return 0;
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

function parseWaitTimeoutSeconds(args) {
  if (args.length === 0) return DEFAULT_WAIT_TIMEOUT_SEC;
  let raw;
  if (args.length === 2 && args[0] === '--timeout') raw = args[1];
  else if (args.length === 1 && args[0].startsWith('--timeout='))
    raw = args[0].slice('--timeout='.length);
  else return null;
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function waitForDetachedMark(taskDir, checklist, stepNumber, timeoutSeconds) {
  const row = enumerateChecklistCheckboxes(
    fs.readFileSync(path.join(taskDir, checklist), 'utf8'),
  ).find((item) => item.stepNumber === stepNumber);
  if (!row) {
    console.error(`checklist step ${stepNumber} not found in ${checklist}`);
    return 1;
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (markingPid(taskDir, checklist, stepNumber) !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return printDetachedStatus(taskDir, checklist, stepNumber, { timedOut: true });
    }
    pause(Math.min(50, remaining));
  }
  return printDetachedStatus(taskDir, checklist, stepNumber);
}

/**
 * Runs the command of a checklist row, if it has one, and returns the checklist as it is now with
 * that row; null when the row declares no command. The command can run for many minutes, detached
 * from the worker, so what was read before it is not written back: that would undo an edit made
 * meanwhile, or credit the mark to a run that ended or was started again meanwhile.
 */
function runStepCommand({ taskPath, signalPath, item: before, runContinues }) {
  const { attemptId } = readJson(signalPath);
  const { dir: taskDir, base: checklist } = path.parse(taskPath);
  if (!executeDeterministicMark(taskDir, checklist, before.stepNumber)) return null;
  const original = fs.readFileSync(taskPath, 'utf8');
  const parsed = parseChecklist(original);
  const item = parsed.items.find((entry) => entry.stepNumber === before.stepNumber);
  const refuse = (what) => {
    throw new Error(
      `${what} while the command of step ${before.stepNumber} ran; the step was not marked`,
    );
  };
  if (item?.rawLabel !== before.rawLabel) refuse('the checklist row changed');
  const now = readJson(signalPath);
  if (runContinues && (now.status === 'complete' || now.status === 'blocked'))
    refuse(`the run ended (status=${now.status})`);
  if (now.attemptId !== attemptId) refuse('a new attempt started');
  return { original, parsed, item };
}

/**
 * The exit code of `mark status N`, `mark wait N [--timeout <sec>]`, `mark N --detach` or a mark
 * whose step a detached run is still marking; null when this process makes the mark itself.
 */
function detachedMarkExit({ taskPath, signalPath, stepRaw, rest, script }) {
  const taskDir = path.dirname(taskPath);
  const checklist = path.basename(taskPath);
  const verb = String(stepRaw).toLowerCase();
  if (verb === 'status') {
    if (rest.length === 1 && STEP.test(rest[0]))
      return printDetachedStatus(taskDir, checklist, Number(rest[0]));
    console.error('status needs a step number: ./mark status N');
    return 2;
  }
  if (verb === 'wait' && rest.length >= 1 && STEP.test(rest[0])) {
    const timeoutSeconds = parseWaitTimeoutSeconds(rest.slice(1));
    if (timeoutSeconds === null) {
      console.error('wait for a detached step uses: ./mark wait N [--timeout <seconds>]');
      return 2;
    }
    return waitForDetachedMark(taskDir, checklist, Number(rest[0]), timeoutSeconds);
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
  if (!numbered) return null;
  const step = [taskDir, checklist, Number(stepRaw)];
  try {
    if (process.env[JOB_ENV]) becomeDetachedJob(...step, process.env[JOB_ENV]);
    else if (markingPid(...step) !== undefined) throw new Error(alreadyMarking(taskDir, stepRaw));
    return null;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

module.exports = {
  detachedMarkExit,
  eslintWarnings,
  execute: executeDeterministicMark,
  runStepCommand,
};
