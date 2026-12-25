const fs = require('node:fs');
const path = require('node:path');

const { checklistStepName, enumerateChecklistCheckboxes } = require('./checklist-target.cjs');

// One definition of how the mark engine reads and writes task-dir files, shared
// by the parent mark path and the child-unit (`sub`) verbs so both write the
// same bytes the same way.

// A numbered mark run with this variable set to 1 exits with this status, changing nothing,
// where it would otherwise complete the run. The caller then runs it again without it.
const STOP_BEFORE_COMPLETION = 'FARMSLOT_MARK_STOP_BEFORE_COMPLETION';
const STOPPED_BEFORE_COMPLETION = 79;

function atomicWrite(file, content, mode) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, content, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw err;
  }
}

/** Signal JSON with a trailing newline and the mode every signal file carries. */
function writeSignal(signalPath, signal) {
  atomicWrite(signalPath, `${JSON.stringify(signal, null, 2)}\n`, 0o644);
}

/** Registry JSON with a trailing newline and the same mode as a signal file. */
function writeIndex(indexPath, index) {
  atomicWrite(indexPath, `${JSON.stringify(index, null, 2)}\n`, 0o644);
}

/**
 * Stable string for "is this the same signal content?" — key order and object
 * nesting normalized, so two writers that agree on values but not on insertion
 * order compare equal.
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** True when two signals differ only by `timestamp` (or not at all). */
function signalContentUnchanged(stored, candidate) {
  const withoutTimestamp = (signal) => {
    const { timestamp: _timestamp, ...rest } = signal;
    return canonicalJson(rest);
  };
  return withoutTimestamp(stored) === withoutTimestamp(candidate);
}

const SIGNAL_PASSTHROUGH_KEYS = ['role', 'contextId', 'attemptId', 'prNumber'];

function pickSignalPassthrough(signal) {
  const out = {};
  for (const key of SIGNAL_PASSTHROUGH_KEYS) {
    if (signal[key] !== undefined) out[key] = signal[key];
  }
  return out;
}

/** Keep closed waits for this attempt, closing an active wait when work resumes. */
function operatorWaitHistory(signal, now, { reset = false, closeWait = true } = {}) {
  const intervals = reset ? [] : [...(signal.operatorWaitIntervals ?? [])];
  if (!reset && closeWait && signal.waitingForOperator) {
    intervals.push({ since: signal.waitingForOperator.since, until: now });
  }
  return intervals.length ? { operatorWaitIntervals: intervals } : {};
}

// Step enumeration is shared with the gateway parsers (generateTaskSchema in
// tasks/writer.ts and parseCheckboxStates in methods/task.ts) via the
// checklist-target enumerator: same skip sections, <details> handling, and
// checkbox shape. Any divergence makes `mark N` check a different box than
// the one progress reporting counts as step N (checkbox-formatted Acceptance
// Criteria used to shift every step by the AC count).
function parseChecklist(markdown) {
  const lines = markdown.split(/\n/);
  const items = enumerateChecklistCheckboxes(markdown).map((item) => ({
    ...item,
    label: checklistStepName(item.rawLabel),
  }));
  return { lines, items };
}

/** A signal's checklist timing: its source checklist and a copy of its events. */
function timingOf(signal, source) {
  const timing =
    signal.checklistTiming && typeof signal.checklistTiming === 'object'
      ? signal.checklistTiming
      : { schemaVersion: 1, source, events: [] };
  const events = Array.isArray(timing.events) ? [...timing.events] : [];
  return { source: timing.source || source, events };
}

/** Events plus a first event for `stepNumber` (with `fields`); unchanged when that step has one. */
function appendTimingEvent(events, stepNumber, label, now, fields = {}) {
  if (stepNumber == null) return events;
  const seen = events.some(
    (event) => event && (event.stepNumber === stepNumber || event.index === stepNumber - 1),
  );
  if (seen) return events;
  return [...events, { stepNumber, label, checkedAt: now, ...fields }];
}

/** True when no step is left unchecked: the worker has run out of steps to do. */
function checklistFullyChecked(file) {
  try {
    return parseChecklist(fs.readFileSync(file, 'utf8')).items.every((entry) => entry.checked);
  } catch {
    return false; // Unreadable: treat it as work outstanding rather than end a run.
  }
}

function assertChecklistComplete(taskPath, { allowOneUnchecked = false } = {}) {
  const parsed = parseChecklist(fs.readFileSync(taskPath, 'utf8'));
  const unchecked = parsed.items.filter((entry) => !entry.checked);
  if (unchecked.length === 0) return;
  if (allowOneUnchecked && unchecked.length === 1) return;
  const summary = unchecked
    .slice(0, 5)
    .map((entry) => `${entry.stepNumber}:${entry.label}`)
    .join('; ');
  console.error(
    `checklist incomplete — ${unchecked.length} step(s) still [ ] (${summary}${unchecked.length > 5 ? '; …' : ''})`,
  );
  process.exit(1);
}

function markStepInLines(lines, item) {
  if (item.checked) return false;
  const before = lines[item.lineIndex];
  lines[item.lineIndex] = before.replace(/^(\s*- \[)( |x|X)(\])/, '$1x$3');
  return lines[item.lineIndex] !== before;
}

/** Tick one enumerated row in a checklist file. Returns true when the file changed. */
function markStepInFile(filePath, item) {
  const original = fs.readFileSync(filePath, 'utf8');
  const parsed = parseChecklist(original);
  const lines = [...parsed.lines];
  markStepInLines(lines, item);
  const updated = lines.join('\n');
  if (updated === original) return false;
  atomicWrite(filePath, updated);
  return true;
}

module.exports = {
  STOP_BEFORE_COMPLETION,
  STOPPED_BEFORE_COMPLETION,
  assertChecklistComplete,
  checklistFullyChecked,
  atomicWrite,
  readJson,
  writeSignal,
  writeIndex,
  canonicalJson,
  signalContentUnchanged,
  SIGNAL_PASSTHROUGH_KEYS,
  pickSignalPassthrough,
  operatorWaitHistory,
  parseChecklist,
  timingOf,
  appendTimingEvent,
  markStepInLines,
  markStepInFile,
};
