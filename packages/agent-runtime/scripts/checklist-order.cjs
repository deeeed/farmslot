// Checklist order: a step is claimed after the ones before it, or not at all.
//
// A checked box records a claim, and a claim made out of order is not a smaller
// claim — it is a different one. Blind trial 40d98f79 marked step 13, the
// changed-file CI gate, while it was still on step 1, having applied a fix with
// no baseline behind it. Nothing refused that.
//
// `./mark N` now refuses while an earlier step is unchecked. The exception is
// declared in the template, never by the worker: a step whose title carries
//
//   - [ ] 11. Exit early if already fixed or not reproduced [OPTIONAL: the bug still reproduces]
//
// may be skipped with `./mark 11 --skip "<reason>"`, which records the reason in
// the ledger beside the step. A step without that marker can never be skipped,
// and completion refuses a checklist with a gap in it.
//
// `[OPTIONAL:]` and `[DETERMINISTIC:]` on one row are refused: a step a command
// receipt proves cannot also be one the worker may declare inapplicable.

const fs = require('node:fs');
const path = require('node:path');

const {
  enumerateChecklistCheckboxes,
  readFrozenTerminalContract,
  signalFileForChecklist,
} = require('./checklist-target.cjs');
const { readJson } = require('./mark-io.cjs');

const OPTIONAL_REFERENCE = /\[OPTIONAL:\s*([^\]]+?)\s*\]/;

function optionalDeclarations(markdown, checklist) {
  return enumerateChecklistCheckboxes(markdown).flatMap((item) => {
    const match = item.rawLabel.match(OPTIONAL_REFERENCE);
    if (!match && item.rawLabel.includes('[OPTIONAL'))
      throw new Error(
        `Invalid optional declaration in ${checklist} step ${item.stepNumber}: ` +
          'use [OPTIONAL: <when it does not apply>]',
      );
    // A deterministic step is verified by a command receipt, so "the worker may
    // decide this one does not apply" and "a recorded command proves this one"
    // are contradictory claims about the same row. Refusing the combination at
    // the declaration keeps one answer per step instead of carrying a skip
    // through every gate that wants the receipt (ADR-064 Amendment 7).
    if (match && item.rawLabel.includes('[DETERMINISTIC'))
      throw new Error(
        `${checklist} step ${item.stepNumber} is declared both [OPTIONAL:] and ` +
          '[DETERMINISTIC:]: a step proven by a command receipt cannot also be skippable. ' +
          'Drop one marker, or split the row into the optional work and its check.',
      );
    return match ? [{ checklist, stepNumber: item.stepNumber, when: match[1].trim() }] : [];
  });
}

/** Freeze the checklist's optional steps into the contract, as ADR-064 does for commands. */
function freezeOptionalSteps(contract, markdown, checklist) {
  const steps = optionalDeclarations(markdown, checklist);
  return steps.length ? { ...contract, optionalSteps: steps } : contract;
}

/**
 * The optional steps the template granted, from the frozen contract only.
 *
 * Unlike a proof declaration, which a later row can only add to, optional is a
 * privilege: honouring a marker found in the live checklist would let a worker
 * refused at a step write `[OPTIONAL: ...]` on that row and skip it. The
 * template declares the exception at init, never the worker (ADR-064
 * Amendment 7), so a task whose contract predates the marker has no optional
 * steps: it does the step, or stops with `mark blocked`.
 */
function declaredOptionalSteps(taskDir, checklist, contract) {
  const steps = new Map();
  for (const step of contract?.optionalSteps ?? []) {
    if (step.checklist === checklist) steps.set(step.stepNumber, step.when);
  }
  return steps;
}

/** Steps the worker skipped, with the reason it recorded, from the ledger. */
function skippedSteps(taskDir, checklist, signalFile) {
  const signal = readJson(path.join(taskDir, signalFile ?? signalFileForChecklist(checklist)));
  const events = Array.isArray(signal?.checklistTiming?.events)
    ? signal.checklistTiming.events
    : [];
  const skipped = new Map();
  for (const event of events) {
    if (event?.skipped === true && typeof event.stepNumber === 'number')
      skipped.set(event.stepNumber, typeof event.reason === 'string' ? event.reason : '');
  }
  return skipped;
}

/**
 * Steps whose skip the template authorized and the worker recorded: the one
 * definition of "this step is settled by its skip". The proof check asks here so
 * a skip accepted at the mark is not refused for missing evidence at
 * completion. Deterministic steps cannot be optional, so no receipt gate needs
 * this.
 */
function authorizedSkips(taskDir, checklist, contract, signalFile) {
  const optional = declaredOptionalSteps(
    taskDir,
    checklist,
    contract ?? readFrozenTerminalContract(taskDir, checklist),
  );
  return new Set(
    [...skippedSteps(taskDir, checklist, signalFile).keys()].filter((step) => optional.has(step)),
  );
}

function checklistItems(taskDir, checklist) {
  const file = path.join(taskDir, checklist);
  if (!fs.existsSync(file)) return [];
  return enumerateChecklistCheckboxes(fs.readFileSync(file, 'utf8'));
}

/**
 * The first step before `stepNumber` that is still unchecked, or null. A skipped
 * step is checked, so it does not hold the next one back. Neither does a step an
 * open registered child of `held.checklist` owns (`held.open` from `openSubtaskUnits`):
 * the work reached it, the child keeps it open (a domain review stays open past CI),
 * and completion still refuses while that child is unsettled. A blocked child holds
 * nothing: the run is stopped on it. `./mark N` and `./mark sub start` both ask here.
 */
function firstUnmarkedEarlierStep(items, stepNumber, held = { open: [], checklist: undefined }) {
  const owned = new Set(
    held.open
      .filter((entry) => entry.unit.parent?.checklist === held.checklist)
      .filter((entry) => entry.status !== 'blocked')
      .map((entry) => entry.unit.parent.stepNumber),
  );
  return (
    items.find(
      (item) => item.stepNumber < stepNumber && !item.checked && !owned.has(item.stepNumber),
    ) ?? null
  );
}

/** The child of `checklist` other than `excludeId` that is blocked, or null (`open` from `openSubtaskUnits`). */
function blockedSiblingSubtask(open, checklist, excludeId) {
  return (
    open.find(
      (entry) =>
        entry.status === 'blocked' &&
        entry.unit.id !== excludeId &&
        entry.unit.parent?.checklist === checklist,
    ) ?? null
  );
}

/**
 * The parent signal's status block after child `unit` writes `status`. A child that runs
 * or completes cannot clear a block a blocked sibling still holds: the parent stays
 * blocked with the reason on that sibling's own signal (`subtask <id>: <reason>`). The
 * parent's reason is not used, since a parent `start` may have cleared it.
 */
function parentStatusBlock(taskDir, open, unit, status, reason) {
  const sibling =
    status === 'running' ? blockedSiblingSubtask(open, unit.parent.checklist, unit.id) : null;
  const next = sibling ? 'blocked' : status;
  const why = sibling ? blockedSubtaskReason(taskDir, sibling.unit) : reason;
  return {
    status: next,
    ...(next === 'blocked' ? { outcome: 'partial', disposition: 'blocked' } : {}),
    ...(why ? { reason: why } : {}),
  };
}

/** The parent-facing reason a blocked child records, as `sub <id> blocked` writes it. */
function blockedSubtaskReason(taskDir, unit) {
  const recorded = readJson(path.join(taskDir, unit.signal)).reason;
  return `subtask ${unit.id}: ${typeof recorded === 'string' && recorded ? recorded : 'blocked'}`;
}

/**
 * Completion issues: a gap, and a skip the template never allowed. The mark path
 * refuses both as they happen; these catch a checklist edited around it.
 */
function orderIssues(taskDir, checklist, contract, signalFile) {
  const items = checklistItems(taskDir, checklist);
  const optional = declaredOptionalSteps(taskDir, checklist, contract);
  const skipped = skippedSteps(taskDir, checklist, signalFile);
  const issues = [];
  const lastChecked = items.filter((item) => item.checked).pop();
  if (lastChecked) {
    for (const item of items) {
      if (item.stepNumber >= lastChecked.stepNumber || item.checked) continue;
      issues.push(
        `${checklist} step ${item.stepNumber} is unchecked while step ${lastChecked.stepNumber} ` +
          'is checked: steps are claimed in order, and an optional step is skipped with ' +
          `\`./mark ${item.stepNumber} --skip "<reason>"\``,
      );
    }
  }
  for (const [stepNumber, reason] of skipped) {
    if (!optional.has(stepNumber))
      issues.push(
        `${checklist} step ${stepNumber} was skipped (${reason || 'no reason recorded'}) but the ` +
          'template does not declare it optional',
      );
  }
  return issues;
}

module.exports = {
  OPTIONAL_REFERENCE,
  authorizedSkips,
  declarations: optionalDeclarations,
  freeze: freezeOptionalSteps,
  declared: declaredOptionalSteps,
  skipped: skippedSteps,
  items: checklistItems,
  firstUnmarkedEarlierStep,
  parentStatusBlock,
  issues: orderIssues,
};
