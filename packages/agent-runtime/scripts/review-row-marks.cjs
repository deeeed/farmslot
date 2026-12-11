'use strict';
// One review row per command. A reviewer that loops `mark` over its rows (`for i in {4..34};
// do mark $i; done`) records verdict rows it never reviewed, and finish accepted that ledger.
// Each review row event (REVIEW.md, or a task whose frozen contract is a review flow, as a
// team review skill's task is) records the command that ran `mark`. A second row from the same
// command is refused before its box is ticked, and `complete` refuses a ledger that holds one.
// A worker's checklist is out of scope.
//
// A command is its shell while one runs it: a loop or `&&` chain keeps the shell alive around
// each mark. `bash -c` execs a single command, and the last one of a chain, straight into the
// mark, so that process takes over the shell's pid and its parent is the agent, which every tool
// call shares and so identifies nothing. Without a shell parent the command is therefore the
// mark's own first process: this script, or the host CLI that spawned it and passed its own
// parent in FARMSLOT_MARK_CALLER_PID. A runner that sends every tool call through one
// persistent shell would look like a single command; Claude Code and Codex do not.
//
// Whether the parent is a shell needs its process name. A sandbox can hide it (Codex's
// seatbelt refuses `ps`); the parent then stands for the command only between marks less than
// a second apart, a loop's pace, since every exec'd single command shares the agent parent.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { REVIEW_CHECKLIST } = require('./checklist-target.cjs');
const { readJson } = require('./mark-io.cjs');

const REVIEW_FLOWS = new Set(['review', 'review-pr']);
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
// A pid comes back only after the pid space wraps. One command's marks land well inside this
// window, and an older event from a reused pid falls outside it.
const SAME_CALLER_WINDOW_MS = 10 * 60 * 1000;
// Separate Codex tool calls landed 2-3s apart; a loop's marks about 55ms apart.
const UNVERIFIED_CALLER_WINDOW_MS = 1000;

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

/**
 * The command that ran this review mark, or null for a worker's checklist: `fields` are stored
 * on the new row, `matches` are the pids an earlier row from this same command carries.
 */
function reviewRowCaller(checklist, flowType, env = process.env) {
  if (checklist !== REVIEW_CHECKLIST && !REVIEW_FLOWS.has(flowType)) return null;
  const hosted = Boolean(env.FARMSLOT_MARK_CALLER_PID);
  const parent = Number(hosted ? env.FARMSLOT_MARK_CALLER_PID : process.ppid);
  const self = hosted ? process.ppid : process.pid;
  const shell = Number.isInteger(parent) && parent > 1 ? isShell(parent) : false;
  if (shell === false) return { fields: { caller: self }, matches: [self] };
  const fields = shell ? { caller: parent } : { caller: parent, callerUnverified: true };
  return { fields, matches: [parent, self] };
}

function withinWindow(a, b) {
  const window =
    a.callerUnverified || b.callerUnverified ? UNVERIFIED_CALLER_WINDOW_MS : SAME_CALLER_WINDOW_MS;
  return Math.abs(Date.parse(a.checkedAt) - Date.parse(b.checkedAt)) <= window;
}

function sameCaller(a, b) {
  return Number.isInteger(a?.caller) && a.caller === b?.caller && withinWindow(a, b);
}

/** Groups of two or more rows one command marked; empty when every row had its own command. */
function batchMarkedRows(events) {
  const rows = events.filter((event) => Number.isInteger(event?.stepNumber));
  const groups = [];
  const grouped = new Set();
  for (const event of rows) {
    if (grouped.has(event)) continue;
    const group = rows.filter((other) => other === event || sameCaller(event, other));
    if (group.length < 2) continue;
    group.forEach((member) => grouped.add(member));
    groups.push(group.map((member) => member.stepNumber).sort((a, b) => a - b));
  }
  return groups;
}

/**
 * The refusal for this mark, or null. `row` is the row this mark would add (a step number, or
 * 'last' for `--mark-last`); it is refused when its command already marked another row.
 * `complete` is refused when the ledger shows rows marked together.
 */
function reviewRowMarkRefusal({ caller, events, row, terminalCommand, now }) {
  if (caller === null) return null;
  if (row !== null) {
    const prior = events.find(
      (event) =>
        event?.stepNumber !== row &&
        caller.matches.includes(event?.caller) &&
        withinWindow(event, { ...caller.fields, checkedAt: now }),
    );
    if (prior)
      return (
        `Refused: ${row === 'last' ? 'the last row' : `step ${row}`} comes from the same command that marked step ${prior.stepNumber}. ` +
        "Mark one review row per command, after reviewing that row's scope."
      );
  }
  if (terminalCommand !== 'complete') return null;
  const batches = batchMarkedRows(events);
  if (batches.length === 0) return null;
  return (
    `Refused: review rows were marked together by one command (${batches
      .map((rows) => `steps ${rows.join(', ')}`)
      .join('; ')}), so this ledger does not show each row was reviewed. ` +
    'End this review with mark blocked --reason "<why>" and run the review again.'
  );
}

/**
 * Runs before the mark ticks a box. Exits on a refusal; otherwise returns the caller fields to
 * record on the new row's event (null for a worker's checklist).
 */
function assertOneReviewRowPerCommand(
  taskPath,
  signalPath,
  { stepNumber, terminalCommand, markLast, flowType },
) {
  const caller = reviewRowCaller(path.basename(taskPath), flowType);
  if (caller === null) return null;
  const events = readJson(signalPath).checklistTiming?.events;
  const recorded = Array.isArray(events) ? events : [];
  const row =
    stepNumber !== null
      ? recorded.some((event) => event?.stepNumber === stepNumber)
        ? null
        : stepNumber
      : terminalCommand && markLast
        ? 'last'
        : null;
  const now = new Date().toISOString();
  const refusal = reviewRowMarkRefusal({ caller, events: recorded, row, terminalCommand, now });
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
  return caller.fields;
}

module.exports = {
  assertOneReviewRowPerCommand,
  batchMarkedRows,
  reviewRowCaller,
  reviewRowMarkRefusal,
};
