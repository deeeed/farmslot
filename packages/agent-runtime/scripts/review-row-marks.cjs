'use strict';
// One review row per command. A reviewer that marks rows in bulk (a shell loop, a helper
// script, parallel tool calls) records verdict rows it never reviewed, and finish accepted that
// ledger. This applies to review rows: REVIEW.md, or any checklist of a task whose frozen
// contract is a review flow. A worker's checklist is out of scope. Two rules, both checked
// before the box is ticked, and again over the whole ledger by `complete`:
//
// 1. Same command: each row records the command that ran `mark`, and a different row from the
//    same command is refused. A command is the shell running it (`sh -c …`, or a script): a
//    loop or `&&` chain keeps that shell alive around each mark. `bash -c` execs a single
//    command, and the last one of a chain, straight into the mark, so that process takes over
//    the shell's pid while its parent is the agent, which every tool call shares and so
//    identifies nothing. An interactive or stdin-fed shell outlives many commands, so it
//    identifies none either. Without a command shell as parent, the command is the mark's own
//    first process. A process that runs the engine for a mark (a host CLI, `farmslot-agent`,
//    the completion-row shortcut) passes its own parent in FARMSLOT_MARK_CALLER_PID
//    (markCallerEnv). Where a process's exact arguments cannot be read (no procfs, no Python on
//    macOS, a sandbox), only rule 2 applies.
// 2. Pace: a row checked less than MIN_ROW_GAP_MS after the previous reviewed row had no model
//    turn between them. This covers what rule 1 cannot see: parallel tool calls, a helper script
//    that is not a shell, and loops typed into an interactive shell. Honest production rounds put
//    rows 6s or more apart, and the fastest separate tool calls measured 2.2s; batched rows land
//    about 0.2s apart.
//
// Review marks on one task, and child-unit writes to a review signal, hold a task lock
// (task-lock.cjs) until the mark exits, so parallel marks cannot both pass these rules or drop
// each other's receipt.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { readNativeProcArgs } = require('@farmslot/protocol/scripts/native-proc-args.mjs');
const { usablePython } = require('@farmslot/protocol/scripts/python.mjs');

const { REVIEW_CHECKLIST, readFrozenTerminalContract } = require('./checklist-target.cjs');
const { checklistFullyChecked, readJson } = require('./mark-io.cjs');
const { taskLock } = require('./task-lock.cjs');

const REVIEW_FLOWS = new Set(['review', 'review-pr']);
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const MIN_ROW_GAP_MS = 2000;
// A pid comes back only after the pid space wraps; an older row from a reused pid is outside this.
const SAME_CALLER_WINDOW_MS = 10 * 60 * 1000;
const LOCK_DIR = '.review-mark.lock';
const LOCK_WAIT_MS = 15_000;

function isReviewChecklist(taskPath) {
  const checklist = path.basename(taskPath);
  if (checklist === REVIEW_CHECKLIST) return true;
  return REVIEW_FLOWS.has(readFrozenTerminalContract(path.dirname(taskPath), checklist)?.flowType);
}

// The fixed interpreters are checked first, so a mark skips the PATH lookup's extra spawns; a
// python3 found only on PATH (pyenv, asdf) goes through the shared stub-safe resolver.
// /usr/bin/python3 is not listed: it is a stub that opens an install dialog until Command Line
// Tools exist.
const MACOS_PYTHONS = [
  '/Library/Developer/CommandLineTools/usr/bin/python3',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
];

function macPython() {
  return MACOS_PYTHONS.find((file) => fs.existsSync(file)) ?? usablePython();
}

/**
 * The pid's exact arguments, or null when they cannot be read exactly. ps only shows them joined
 * by spaces, which cannot tell a path with a space from two arguments; macOS keeps the vector in
 * KERN_PROCARGS2, read through the shared native reader.
 */
function processArgs(pid) {
  if (process.platform === 'darwin') {
    try {
      // One lookup, inside the probe's error boundary: a stalled shim is the same as no python.
      const python = macPython();
      if (!python) return null;
      return readNativeProcArgs(pid, { python: () => python })?.argv ?? null;
    } catch (error) {
      // A python lookup or probe that exits non-zero, times out or loses its binary leaves the
      // caller unclassified: only the pace rule applies, as when no python exists. Anything else
      // is a bug and propagates.
      if (typeof error.status === 'number' || ['ETIMEDOUT', 'ENOENT'].includes(error.code))
        return null;
      throw error;
    }
  }
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1);
  } catch (error) {
    // No procfs, or the process is gone or hidden: nothing exact to read.
    if (['ENOENT', 'EACCES', 'ESRCH'].includes(error.code)) return null;
    throw error;
  }
}

// Shell options that take the next argument as their value.
const SHELL_OPTION_VALUES = new Set(['--rcfile', '--init-file']);

/**
 * Whether these process arguments are a shell running one command (`-c`, or a script). An
 * interactive (`-i`) or stdin-fed (`-s`, or no script) shell runs many commands.
 */
function shellRunsOneCommand(args) {
  const [name = '', ...rest] = args;
  if (!SHELLS.has(path.basename(name).replace(/^-/, ''))) return false;
  let i = 0;
  while (i < rest.length) {
    const arg = rest[i];
    if (arg === '--' || arg === '-') return i + 1 < rest.length;
    if (SHELL_OPTION_VALUES.has(arg)) i += 2;
    else if (arg.startsWith('--')) i += 1;
    else if (/^[-+]/.test(arg)) {
      const letters = arg.slice(1);
      if (arg[0] === '-' && letters.includes('c')) return true;
      if (arg[0] === '-' && /[is]/.test(letters)) return false;
      // `-o pipefail`, `+O extglob`: each o/O takes the next argument.
      i += 1 + (letters.match(/[oO]/g)?.length ?? 0);
    }
    // The first operand after the options names a script.
    else return true;
  }
  return false;
}

/**
 * Whether macOS names another program than a shell for the pid. The kernel's name of the running
 * image (not argv[0], which a caller sets) costs 2 ms to read, the exact arguments 70 ms. Without
 * an answer (the pid is gone, or a sandbox blocks ps) the exact arguments decide.
 */
function runsAnotherProgram(pid) {
  if (process.platform !== 'darwin') return false;
  const ps = spawnSync('/bin/ps', ['-o', 'ucomm=', '-p', String(pid)], { encoding: 'utf8' });
  const name = ps.status === 0 ? ps.stdout.trim() : '';
  return name !== '' && !SHELLS.has(name);
}

/** Whether the pid is a shell running one command, or null when its arguments are hidden. */
function isCommandShell(pid) {
  if (runsAnotherProgram(pid)) return false;
  const args = processArgs(pid);
  return args && shellRunsOneCommand(args);
}

/** The command that ran this mark: `caller` is recorded, `matches` are pids an earlier row of it carries. */
function markCaller(env = process.env) {
  const hosted = Boolean(env.FARMSLOT_MARK_CALLER_PID);
  const parent = Number(hosted ? env.FARMSLOT_MARK_CALLER_PID : process.ppid);
  const self = hosted ? process.ppid : process.pid;
  const shell = Number.isInteger(parent) && parent > 1 ? isCommandShell(parent) : false;
  if (shell === null) return null;
  return shell ? { caller: parent, matches: [parent, self] } : { caller: self, matches: [self] };
}

/** The environment for a process this one starts to run the mark engine for the same command. */
function markCallerEnv(env = process.env) {
  return { ...env, FARMSLOT_MARK_CALLER_PID: env.FARMSLOT_MARK_CALLER_PID || String(process.ppid) };
}

const heldLocks = new Set();

/**
 * Takes the task's review-mark lock until this process exits, or returns why it could not. The
 * engine runs itself for a mark it is making (the blocked exit of a refused completion): that
 * child works under its parent's lock.
 */
function holdReviewMarkLock(taskDir) {
  if (heldLocks.has(taskDir)) return null;
  const lock = taskLock(path.join(taskDir, LOCK_DIR), { kind: 'review mark lock' });
  if (lock.owners().includes(process.ppid)) return null;
  const waitMs = Number(process.env.FARMSLOT_REVIEW_MARK_LOCK_WAIT_MS) || LOCK_WAIT_MS;
  const token = lock.acquire(waitMs);
  if (!token)
    return `Refused: another review mark (${lock.holder()}) is still running on this task. Retry when it finishes.`;
  heldLocks.add(taskDir);
  process.on('exit', () => lock.release(token));
  return null;
}

/** Rows this round reviewed, oldest first. */
function reviewedRows(events) {
  return events
    .filter(
      (event) =>
        Number.isInteger(event?.stepNumber) &&
        !event.skipped &&
        Number.isFinite(Date.parse(event.checkedAt)),
    )
    .sort((a, b) => Date.parse(a.checkedAt) - Date.parse(b.checkedAt));
}

function sameCommand(earlier, matches, at) {
  return (
    Number.isInteger(earlier.caller) &&
    matches.includes(earlier.caller) &&
    Math.abs(at - Date.parse(earlier.checkedAt)) <= SAME_CALLER_WINDOW_MS
  );
}

/** Reviewed rows marked by an earlier row's command or right after the previous row. */
function batchMarkedRows(events) {
  const rows = reviewedRows(events);
  return rows
    .filter((row, i) => {
      if (i === 0) return false;
      const at = Date.parse(row.checkedAt);
      if (at - Date.parse(rows[i - 1].checkedAt) < MIN_ROW_GAP_MS) return true;
      return rows.slice(0, i).some((earlier) => sameCommand(earlier, [row.caller], at));
    })
    .map((row) => row.stepNumber);
}

/**
 * The refusal for this mark, or null. `row` is the review row it would add (a step number,
 * 'last' for the row `--mark-last` ticks, or null); `caller` is markCaller()'s answer.
 */
function reviewRowMarkRefusal({ events, row, caller, complete, now }) {
  const name = row === 'last' ? 'the last row' : `step ${row}`;
  if (row !== null) {
    const reviewed = reviewedRows(events);
    const same = caller && reviewed.find((event) => sameCommand(event, caller.matches, now));
    if (same)
      return (
        `Refused: ${name} comes from the same command that marked step ${same.stepNumber}. ` +
        "Mark each review row with its own command, after reviewing that row's scope."
      );
    const previous = reviewed[reviewed.length - 1];
    if (previous && now - Date.parse(previous.checkedAt) < MIN_ROW_GAP_MS)
      return (
        `Refused: ${name} follows step ${previous.stepNumber} with no review between them. ` +
        "Mark one review row at a time, after reviewing that row's scope."
      );
  }
  if (!complete) return null;
  const batched = batchMarkedRows(events);
  if (batched.length === 0) return null;
  return (
    `Refused: review steps ${batched.join(', ')} were each marked by the command that marked ` +
    'an earlier row, or right after it, so this ledger does not show each row was reviewed. ' +
    'End this review with mark blocked --reason "<why>" and run the review again.'
  );
}

/**
 * Admits a review mark about to tick `stepNumber` (or the last row): `refusal` when it may not,
 * else the `fields` to record on the row's event. Anything but a review checklist passes as is.
 */
function admitReviewMark(
  taskPath,
  signalPath,
  { stepNumber, markLast = false, skipped = false, complete = false },
) {
  if (!isReviewChecklist(taskPath)) return { refusal: null, fields: {} };
  const locked = holdReviewMarkLock(path.dirname(taskPath));
  if (locked) return { refusal: locked, fields: {} };
  const recorded = fs.existsSync(signalPath) ? readJson(signalPath).checklistTiming?.events : null;
  const events = Array.isArray(recorded) ? recorded : [];
  let row = null;
  if (skipped) row = null;
  // Re-marking a recorded row adds nothing.
  else if (stepNumber !== null)
    row = events.some((event) => event?.stepNumber === stepNumber) ? null : stepNumber;
  // `--mark-last` on a fully checked list ticks nothing.
  else if (markLast && !checklistFullyChecked(taskPath)) row = 'last';
  // Only a row being ticked records its caller; start, blocked and re-marks skip the lookup.
  const caller = row === null ? null : markCaller();
  const refusal = reviewRowMarkRefusal({ events, row, caller, complete, now: Date.now() });
  return { refusal, fields: caller ? { caller: caller.caller } : {} };
}

/** Takes the review-mark lock before a write to a review checklist's signal; why not, or null. */
function lockReviewSignal(taskPath) {
  return isReviewChecklist(taskPath) ? holdReviewMarkLock(path.dirname(taskPath)) : null;
}

module.exports = {
  MIN_ROW_GAP_MS,
  admitReviewMark,
  batchMarkedRows,
  lockReviewSignal,
  markCallerEnv,
  processArgs,
  reviewRowMarkRefusal,
  shellRunsOneCommand,
};
