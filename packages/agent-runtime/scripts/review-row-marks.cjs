'use strict';
// One review row per command. A reviewer that marks rows in bulk (a shell loop, a helper
// script, parallel tool calls) records verdict rows it never reviewed, and finish accepted that
// ledger. This applies to review rows: REVIEW.md, or any checklist of a task whose frozen
// contract is a review flow. A worker's checklist is out of scope. Two rules, both checked
// before the box is ticked, and again over the whole ledger by `complete`:
//
// 1. Same command: each row records the command that ran `mark`, and a different row from the
//    same command is refused. A command is its shell while one runs it: a loop or `&&` chain
//    keeps the shell alive around each mark. `bash -c` execs a single command, and the last one
//    of a chain, straight into the mark, so that process takes over the shell's pid while its
//    parent is the agent, which every tool call shares and so identifies nothing. Without a shell
//    parent the command is therefore the mark's own first process. A process that runs the
//    engine for a mark (a host CLI, `farmslot-agent`, the completion-row shortcut) passes its own
//    parent in FARMSLOT_MARK_CALLER_PID (markCallerEnv). Where a sandbox hides process names,
//    the command is unknown and only rule 2 applies.
// 2. Pace: a row checked less than MIN_ROW_GAP_MS after the previous reviewed row had no model
//    turn between them. This covers what rule 1 cannot see: parallel tool calls, and a helper
//    script that is not a shell. Honest production rounds put rows 6s or more apart, and the
//    fastest separate tool calls measured 2.2s; batched rows land about 0.2s apart.
//
// Review marks on one task are serialized (a lock held until the mark exits), so parallel marks
// cannot both pass rule 2 or drop each other's receipt.
//
// A carried row restates an earlier round's verdict for a scope that did not change. The
// round's start decides which rows carry and lists them in inputs/carried.json; only a listed
// row can be marked `--carried`. It is ticked right after the reviewed row before it, with no
// model turn, so it is exempt from both rules and does not reset the pace.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { REVIEW_CHECKLIST, readFrozenTerminalContract } = require('./checklist-target.cjs');
const { checklistFullyChecked, readJson } = require('./mark-io.cjs');

const REVIEW_FLOWS = new Set(['review', 'review-pr']);
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const MIN_ROW_GAP_MS = 2000;
// A pid comes back only after the pid space wraps; an older row from a reused pid is outside this.
const SAME_CALLER_WINDOW_MS = 10 * 60 * 1000;
const CARRIED_INPUT = path.join('inputs', 'carried.json');
const LOCK_FILE = '.review-mark.lock';
const LOCK_WAIT_MS = 15_000;

function isReviewChecklist(taskPath) {
  const checklist = path.basename(taskPath);
  if (checklist === REVIEW_CHECKLIST) return true;
  return REVIEW_FLOWS.has(readFrozenTerminalContract(path.dirname(taskPath), checklist)?.flowType);
}

/** True or false, or null when this process may not see the pid's name. */
function isShell(pid) {
  let name;
  try {
    name = fs.readFileSync(`/proc/${pid}/comm`, 'utf8');
  } catch (error) {
    // No procfs (macOS): ask ps. Any other read error is unexpected.
    if (error.code !== 'ENOENT') throw error;
    const ps = spawnSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' });
    if (ps.status !== 0 || !ps.stdout.trim()) return null;
    name = ps.stdout;
  }
  return SHELLS.has(path.basename(name.trim()).replace(/^-/, ''));
}

/** The command that ran this mark: `caller` is recorded, `matches` are pids an earlier row of it carries. */
function markCaller(env = process.env) {
  const hosted = Boolean(env.FARMSLOT_MARK_CALLER_PID);
  const parent = Number(hosted ? env.FARMSLOT_MARK_CALLER_PID : process.ppid);
  const self = hosted ? process.ppid : process.pid;
  const shell = Number.isInteger(parent) && parent > 1 ? isShell(parent) : false;
  if (shell === null) return null;
  return shell ? { caller: parent, matches: [parent, self] } : { caller: self, matches: [self] };
}

/** The environment for a process this one starts to run the mark engine for the same command. */
function markCallerEnv(env = process.env) {
  return { ...env, FARMSLOT_MARK_CALLER_PID: env.FARMSLOT_MARK_CALLER_PID || String(process.ppid) };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Serializes review marks on one task until this process (or the mark that started it) exits. */
function holdReviewMarkLock(taskDir) {
  const lock = path.join(taskDir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      process.on('exit', () => fs.rmSync(lock, { force: true }));
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let holder;
    try {
      holder = Number(fs.readFileSync(lock, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // Released between the two calls: retry.
      continue;
    }
    // The engine runs itself for a mark it is making (the blocked exit of a refused completion):
    // that child works under its parent's lock.
    if (holder === process.ppid) return;
    // A mark that died without its exit hook leaves its lock behind.
    if (!(holder > 0) || !alive(holder)) fs.rmSync(lock, { force: true });
    else if (Date.now() > deadline) throw new Error(`another review mark still holds ${lock}`);
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** The rows the round's start listed as carried, by row number. */
function carriedRows(taskDir) {
  const file = path.join(taskDir, CARRIED_INPUT);
  if (!fs.existsSync(file)) return new Map();
  const listed = readJson(file).carried;
  return new Map(
    (Array.isArray(listed) ? listed : [])
      .filter((entry) => Number.isInteger(entry?.row) && typeof entry.from_round === 'string')
      .map((entry) => [entry.row, entry]),
  );
}

/** Rows this round reviewed, oldest first. */
function reviewedRows(events) {
  return events
    .filter(
      (event) =>
        Number.isInteger(event?.stepNumber) &&
        !event.skipped &&
        !event.carried &&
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
function reviewRowMarkRefusal({ events, row, carried, caller, complete, listed, now }) {
  const name = row === 'last' ? 'the last row' : `step ${row}`;
  if (row !== null && carried && !listed.has(row))
    return `Refused: ${name} is not listed in ${CARRIED_INPUT}, so it cannot be carried. Review it, then mark it.`;
  if (row !== null && !carried) {
    const reviewed = reviewedRows(events);
    const same = caller && reviewed.find((event) => sameCommand(event, caller.matches, now));
    if (same)
      return (
        `Refused: ${name} comes from the same command that marked step ${same.stepNumber}. ` +
        "Mark one review row per command, after reviewing that row's scope."
      );
    const previous = reviewed[reviewed.length - 1];
    if (previous && now - Date.parse(previous.checkedAt) < MIN_ROW_GAP_MS)
      return (
        `Refused: ${name} follows step ${previous.stepNumber} with no review between them. ` +
        "Mark one review row at a time, after reviewing that row's scope."
      );
  }
  if (!complete) return null;
  const unlisted = events.filter((event) => event?.carried && !listed.has(event.stepNumber));
  if (unlisted.length > 0)
    return `Refused: steps ${unlisted.map((event) => event.stepNumber).join(', ')} are marked carried, but ${CARRIED_INPUT} does not list them.`;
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
  { stepNumber, markLast = false, carried = false, skipped = false, complete = false },
) {
  if (!isReviewChecklist(taskPath)) return { refusal: null, fields: {} };
  const taskDir = path.dirname(taskPath);
  holdReviewMarkLock(taskDir);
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
  const listed = carriedRows(taskDir);
  const refusal = reviewRowMarkRefusal({
    events,
    row,
    carried,
    caller,
    complete,
    listed,
    now: Date.now(),
  });
  const entry = carried && typeof row === 'number' ? listed.get(row) : null;
  const fields = {
    ...(caller ? { caller: caller.caller } : {}),
    ...(entry
      ? {
          carried: {
            fromRound: entry.from_round,
            ...(typeof entry.evidence_ref === 'string' ? { evidenceRef: entry.evidence_ref } : {}),
            ...(typeof entry.rule === 'string' ? { rule: entry.rule } : {}),
          },
        }
      : {}),
  };
  return { refusal, fields };
}

module.exports = {
  MIN_ROW_GAP_MS,
  admitReviewMark,
  batchMarkedRows,
  markCallerEnv,
  reviewRowMarkRefusal,
};
