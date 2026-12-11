'use strict';
// Review rows are marked one at a time, each after reviewing that row's scope. A reviewer that
// marks rows in bulk (a shell loop, a helper script, parallel tool calls) records verdict rows it
// never reviewed, and finish accepted that ledger. How `mark` was invoked identifies nothing, so
// the rule is about pace: a review row (REVIEW.md, or any checklist of a task whose frozen
// contract is a review flow) is refused before its box is ticked when the previous review row was
// checked less than MIN_ROW_GAP_MS earlier, and `complete` refuses a ledger holding two such rows
// (parallel marks that raced each other past the first check, or an older engine's ledger).
// The receipt is the event's checkedAt, which every engine version and child-unit completion
// writes. Honest production rounds put review rows about 6s apart or more; a loop, 0.2s.
//
// Rows that claim no review this round are exempt: a skip, and a carried row
// (`mark N --carried "<reason>"`), which restates an earlier round's verdict for a scope that did
// not change. Carrying is the round's opening step, so it is refused once a row was reviewed.
// A worker's checklist is out of scope.

const path = require('node:path');

const { REVIEW_CHECKLIST, readFrozenTerminalContract } = require('./checklist-target.cjs');
const { checklistFullyChecked, readJson } = require('./mark-io.cjs');

const REVIEW_FLOWS = new Set(['review', 'review-pr']);
const MIN_ROW_GAP_MS = 3000;

function isReviewChecklist(taskPath) {
  const checklist = path.basename(taskPath);
  if (checklist === REVIEW_CHECKLIST) return true;
  return REVIEW_FLOWS.has(readFrozenTerminalContract(path.dirname(taskPath), checklist)?.flowType);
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

/** Rows checked too soon after the review row before them; empty for a paced ledger. */
function batchMarkedRows(events) {
  const rows = reviewedRows(events);
  return rows
    .filter(
      (row, i) =>
        i > 0 && Date.parse(row.checkedAt) - Date.parse(rows[i - 1].checkedAt) < MIN_ROW_GAP_MS,
    )
    .map((row) => row.stepNumber);
}

/**
 * The refusal for this mark, or null. `row` is the review row this mark would add (a step
 * number, 'last' for the row `--mark-last` ticks, or null); `carried` says it restates an
 * earlier round's verdict.
 */
function reviewRowMarkRefusal({ events, row, carried, complete, now }) {
  const reviewed = reviewedRows(events);
  const previous = reviewed[reviewed.length - 1];
  const name = row === 'last' ? 'the last row' : `step ${row}`;
  if (row !== null && carried && previous)
    return (
      `Refused: ${name} cannot be carried after step ${previous.stepNumber} was reviewed this round. ` +
      'Carry unchanged rows before reviewing any row, or review this one.'
    );
  if (row !== null && !carried && previous && now - Date.parse(previous.checkedAt) < MIN_ROW_GAP_MS)
    return (
      `Refused: ${name} follows step ${previous.stepNumber} with no review between them. ` +
      "Mark one review row at a time, after reviewing that row's scope."
    );
  if (!complete) return null;
  const batched = batchMarkedRows(events);
  if (batched.length === 0) return null;
  return (
    `Refused: review steps ${batched.join(', ')} were each marked right after the row before ` +
    'them, so this ledger does not show each row was reviewed. ' +
    'End this review with mark blocked --reason "<why>" and run the review again.'
  );
}

/** The refusal for a review mark about to tick `stepNumber` (or the last row), else null. */
function reviewRowPaceRefusal(
  taskPath,
  signalPath,
  { stepNumber, markLast = false, carried = false, skipped = false, complete = false },
) {
  if (!isReviewChecklist(taskPath)) return null;
  const recorded = readJson(signalPath).checklistTiming?.events;
  const events = Array.isArray(recorded) ? recorded : [];
  let row = null;
  if (skipped) row = null;
  // Re-marking a recorded row adds nothing.
  else if (stepNumber !== null)
    row = events.some((event) => event?.stepNumber === stepNumber) ? null : stepNumber;
  // `--mark-last` on a fully checked list ticks nothing.
  else if (markLast && !checklistFullyChecked(taskPath)) row = 'last';
  return reviewRowMarkRefusal({ events, row, carried, complete, now: Date.now() });
}

module.exports = {
  MIN_ROW_GAP_MS,
  batchMarkedRows,
  reviewRowMarkRefusal,
  reviewRowPaceRefusal,
};
