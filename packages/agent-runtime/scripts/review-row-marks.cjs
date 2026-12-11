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
//    (markCallerEnv). Where a sandbox hides process names, only rule 2 applies.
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

/**
 * The pid's arguments, or null when this process may not see them. `joined` is true when they
 * come from ps, which joins them with spaces, so one argument can span several words.
 */
function processArgs(pid) {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    return { args, joined: false };
  } catch (error) {
    // No procfs (macOS): ask ps. Any other read error is unexpected.
    if (error.code !== 'ENOENT') throw error;
    const ps = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
    if (ps.status !== 0 || !ps.stdout.trim()) return null;
    return { args: ps.stdout.trim().split(/\s+/), joined: true };
  }
}

// Shell options that take a file path as their value.
const SHELL_OPTION_VALUES = new Set(['--rcfile', '--init-file']);
// A word that is a shell option: `-ic`, `--login`, `+O`. A lone `-` is not one: in joined
// arguments it can be a word inside a path (`/Volumes/Work - Backup/rc`).
const SHELL_OPTION = /^(?:[-+][A-Za-z]+|--(?:[a-z][a-z-]*)?)$/;

/**
 * How many words the path a value option takes spans. Exact arguments keep it in one word. Joined
 * ones (see processArgs) split it at its spaces: the path is the shortest run of words naming a
 * file, or else every word up to the next shell option, which errs toward many commands, where
 * only the pace rule applies.
 */
function pathWords(words, start, joined) {
  if (!joined) return 1;
  for (let end = start + 1; end <= words.length; end += 1) {
    const candidate = words.slice(start, end).join(' ');
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return end - start;
  }
  let end = start + 1;
  while (end < words.length && !SHELL_OPTION.test(words[end])) end += 1;
  return end - start;
}

/**
 * Whether these process arguments are a shell running one command (`-c`, or a script). An
 * interactive (`-i`) or stdin-fed (`-s`, or no script) shell runs many commands.
 */
function shellRunsOneCommand(args, { joined = false } = {}) {
  const [name = '', ...rest] = args;
  if (!SHELLS.has(path.basename(name).replace(/^-/, ''))) return false;
  let i = 0;
  while (i < rest.length) {
    const arg = rest[i];
    if (arg === '--' || arg === '-') return i + 1 < rest.length;
    if (SHELL_OPTION_VALUES.has(arg)) i += 1 + pathWords(rest, i + 1, joined);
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

/** Whether the pid is a shell running one command, or null when its arguments are hidden. */
function isCommandShell(pid) {
  const found = processArgs(pid);
  return found && shellRunsOneCommand(found.args, { joined: found.joined });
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
  const caller = markCaller();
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
  reviewRowMarkRefusal,
  shellRunsOneCommand,
};
