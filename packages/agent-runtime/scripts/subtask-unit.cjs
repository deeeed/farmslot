const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { ACCEPTANCE_REGISTRATION_INPUT } = require('@farmslot/protocol/scripts/acceptance.mjs');
const { literalReplacement } = require('@farmslot/protocol/scripts/literal-replacement.mjs');
const { pendingInitialAcceptanceDerivation } = require('./acceptance-ledger.cjs');
const checklistOrder = require('./checklist-order.cjs');

const {
  checklistNumberingMismatches,
  checklistStepName,
  enumerateChecklistCheckboxes,
  isSettledSubtaskStatus,
  resolveChecklistTargetWithOverrides,
  ROLE_SIGNAL_SUFFIX,
  signalFileForChecklist,
  SUBTASK_ID_PATTERN,
  SUBTASK_INDEX_FILE,
  SUBTASKS_DIR,
  readFrozenTerminalContract,
  subtaskPaths,
  targetForChecklistBasename,
  WORKER_SIGNAL_FILE,
} = require('./checklist-target.cjs');
const {
  atomicWrite,
  markStepInFile,
  markStepInLines,
  parseChecklist,
  pickSignalPassthrough,
  operatorWaitHistory,
  readJson,
  writeIndex,
  writeSignal,
} = require('./mark-io.cjs');

// Child checklist units (ADR-060; contract in docs/reference/agent-runtime.md
// and docs/reference/task-directory-contract.md).
//
// `mark` is the only writer of `subtasks/`: it materializes a child checklist
// from a source, registers it in `subtasks/index.json`, and maintains the child
// signal plus the parent signal effects. Farmslot never spawns the child; a
// child unit is files and signals only.
//
// A child unit is NOT a role switch: it never writes `checklist-target.json` and
// never changes the run's active task file.

const HANDOFF_INPUT = path.join('inputs', 'handoff.json');

const SUBTASK_INDEX_REL = `${SUBTASKS_DIR}/${SUBTASK_INDEX_FILE}`;

/** A refused command: the message is worker-facing, the code is the exit code. */
class SubtaskRefusal extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'SubtaskRefusal';
    this.code = code;
  }
}

function usageRefusal(message) {
  return new SubtaskRefusal(message, 2);
}

const SUB_USAGE = [
  'usage: mark <task-dir> sub <command>',
  '',
  '  sub start <id> --step N --from <path|template:<id>|inline:<text>> [--var K=V ...] [--checklist FILE.md] [--sha256 HEX]',
  '      register one child unit on parent step N: writes subtasks/<id>.md,',
  '      subtasks/index.json and subtasks/<id>-SIGNAL.json.',
  '  sub <id> <rows>                   tick child boxes (child status running); rows is one',
  '                                    token: n, or a comma list of n and a-b, like 2,4-6',
  '  sub <id> complete [--report PATH] [--mark-last | --rows <rows>] [--acceptance-result PATH]',
  '                                    finish the child, tick the parent box; --rows ticks the',
  '                                    named final rows in the same call',
  '  sub <id> blocked --reason "..."   block the child and the parent signal',
  '  sub <id> status                   print the child projection as JSON',
  '',
  'A child unit has no flow terminal contract; --report is its only artifact rule.',
  'Rows ticked in one call share one timestamp, so their per-row durations read as 0 ms.',
  'Placeholders in --from are rendered with the task vars from inputs/handoff.json',
  '(TASK_DIR, FLOW, PROJECT, DOMAIN, GH_REPO, TITLE, TICKET, TEMPLATE) plus --var.',
].join('\n');

function printSubtaskHelp() {
  console.log(SUB_USAGE);
}

// ---------------------------------------------------------------------------
// index

function subtaskIndexPath(taskDir) {
  return path.join(taskDir, SUBTASKS_DIR, SUBTASK_INDEX_FILE);
}

/** The registry, or null when this task dir has no child unit. Throws on a corrupt file. */
function readSubtaskIndex(taskDir) {
  const file = subtaskIndexPath(taskDir);
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.units)
  ) {
    throw new SubtaskRefusal(
      `invalid ${SUBTASK_INDEX_REL}: expected { "schemaVersion": 1, "units": [] } — only mark writes this file`,
    );
  }
  return parsed;
}

function writeSubtaskIndex(taskDir, index) {
  writeIndex(subtaskIndexPath(taskDir), index);
}

/** How long a registration waits for another `mark` to release the registry. */
const INDEX_LOCK_WAIT_MS = 30_000;

/**
 * Registration reads the registry, checks ownership and replaces it, and parallel
 * reviewer lanes register children in one task directory. Unserialized, two starts
 * both succeed and the later write drops the other's unit, whose lane then cannot
 * tick or finish it.
 *
 * The lock is the directory `.subtask-registry.lock` beside `subtasks/`, holding one
 * empty file named by its owner's `<pid>-<nonce>` token, so a refused registration
 * writes nothing in the task. Every step is one atomic filesystem operation:
 * - acquire renames a prepared directory, token inside, onto the lock name. It fails
 *   while the lock holds a token, and replaces it only when it is empty, so a lock
 *   never has an owner other than the one who placed it;
 * - release, or a waiter clearing an owner that has exited, unlinks that exact token
 *   file, which succeeds for one caller only, then removes the directory, which fails
 *   if a new owner has already renamed its own into place.
 * A caller killed at any point leaves either a token naming an exited process, which
 * the next waiter clears, or an empty lock, which the next acquire replaces.
 */
function withSubtaskIndexLock(taskDir, action) {
  const lock = path.join(taskDir, '.subtask-registry.lock');
  const token = `${process.pid}-${randomUUID()}`;
  const deadline = Date.now() + INDEX_LOCK_WAIT_MS;
  while (!tryLock(lock, token)) {
    clearExitedOwner(lock);
    if (Date.now() > deadline)
      throw new SubtaskRefusal(
        `${SUBTASK_INDEX_REL} is locked by ${lockDescription(lock)}; retry when it finishes`,
      );
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return action();
  } finally {
    removeToken(lock, token);
  }
}

function tryLock(lock, token) {
  const prepared = `${lock}.${token}`;
  fs.mkdirSync(prepared);
  fs.writeFileSync(path.join(prepared, token), '');
  try {
    fs.renameSync(prepared, lock);
    return true;
  } catch (error) {
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return false;
    if (error.code === 'ENOTDIR')
      throw new SubtaskRefusal(`${lock} is not a mark registry lock; remove it, then retry`);
    throw error;
  } finally {
    fs.rmSync(prepared, { recursive: true, force: true });
  }
}

/** The owner tokens in the lock: one while it is held, none while it is free or being cleared. */
function lockTokens(lock) {
  try {
    return fs.readdirSync(lock);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    if (error.code === 'ENOTDIR')
      throw new SubtaskRefusal(`${lock} is not a mark registry lock; remove it, then retry`);
    throw error;
  }
}

/** Unlink one token, then the lock if that left it empty. */
function removeToken(lock, token) {
  try {
    fs.unlinkSync(path.join(lock, token));
  } catch (error) {
    // Another caller removed this token first.
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    fs.rmdirSync(lock);
  } catch (error) {
    // A new owner has already taken the emptied lock, or another caller removed it.
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOENT') return;
    throw error;
  }
}

function lockDescription(lock) {
  const [token] = lockTokens(lock);
  return token ? `process ${token.split('-')[0]}` : 'another mark';
}

function ownerExited(token) {
  const pid = Number(token.split('-')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    // EPERM: the pid runs under another user.
    if (error.code === 'EPERM') return false;
    throw error;
  }
}

/** A `mark` that exited while holding the lock left its token: clear it for the next acquire. */
function clearExitedOwner(lock) {
  for (const token of lockTokens(lock)) if (ownerExited(token)) removeToken(lock, token);
}

function unitById(index, id) {
  return index?.units.find((unit) => unit.id === id) ?? null;
}

/** The child unit registered on a parent step, whatever its status. */
function subtaskOwningStep(taskDir, parentChecklistBasename, stepNumber) {
  const index = readSubtaskIndex(taskDir);
  if (!index) return null;
  return (
    index.units.find(
      (unit) =>
        unit.parent?.checklist === parentChecklistBasename &&
        unit.parent?.stepNumber === stepNumber,
    ) ?? null
  );
}

function childStatus(taskDir, unit) {
  const signal = readJson(path.join(taskDir, unit.signal));
  return typeof signal.status === 'string' ? signal.status : null;
}

/**
 * The parent signal whose own children gate a completion of `checklist` into `signal`, or
 * undefined to gate on every open child (ADR-060: a parent's contract governs its own
 * children). A unit's parent signal is the one `mark` derives for its parent checklist, so the
 * worker's TASK.md and CHECKLIST.md are one parent and a reviewer's REVIEW.<context>.md is only
 * that reviewer's. A completion into a custom `--signal`, or one with no checklist into a name
 * `mark` never derives, cannot be matched that way and keeps the unscoped check, which fails
 * closed.
 */
function completingParentSignal(checklist, signal) {
  if (!signal) return undefined;
  if (checklist) return signalFileForChecklist(checklist) === signal ? signal : undefined;
  // No checklist to derive from: only a name `mark` itself derives can be matched.
  return signal === WORKER_SIGNAL_FILE || signal.endsWith(ROLE_SIGNAL_SUFFIX) ? signal : undefined;
}

/**
 * Registered units that have not finished. Settled means `complete` or `done`;
 * a `blocked` child is still open and still owns its parent step. With
 * `parentSignal` (from {@link completingParentSignal}), only that parent's units:
 * another checklist's open child (a parallel reviewer's, or one left by a stopped
 * reviewer) is that checklist's proof, not this one's.
 */
function openSubtaskUnits(taskDir, parentSignal) {
  const index = readSubtaskIndex(taskDir);
  if (!index) return [];
  return index.units
    .filter(
      (unit) =>
        parentSignal === undefined ||
        (typeof unit.parent?.checklist === 'string' &&
          signalFileForChecklist(unit.parent.checklist) === parentSignal),
    )
    .map((unit) => ({ unit, status: childStatus(taskDir, unit) }))
    .filter((entry) => !isSettledSubtaskStatus(entry.status));
}

function openSubtaskRefusal(open, terminalCommand) {
  const detail = open
    .map((entry) => `${entry.unit.id} (${entry.status ?? 'no signal'})`)
    .join(', ');
  const finish = open.map((entry) => `./mark sub ${entry.unit.id} complete`).join(' && ');
  return `cannot ${terminalCommand} while a subtask is open: ${detail}; finish it with ${finish}`;
}

// ---------------------------------------------------------------------------
// materialization

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Body of a markdown document, YAML frontmatter removed. Behavioural mirror of
 * `parseMarkdownDocument` in src/execution-template/frontmatter.ts: the closing
 * fence must be exactly `---` on its own line, and an unterminated block is
 * content (see test/subtask-render-parity.test.ts).
 */
function stripMarkdownFrontmatter(text) {
  const normalized = String(text).replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) return normalized;
  let end = -1;
  for (let from = 3; ; ) {
    const candidate = normalized.indexOf('\n---', from);
    if (candidate === -1) break;
    const after = normalized.slice(candidate + 4, candidate + 6);
    if (after === '' || after.startsWith('\n') || after === '\r\n' || after.startsWith('\r\n')) {
      end = candidate;
      break;
    }
    from = candidate + 1;
  }
  if (end === -1) return normalized;
  return normalized.slice(end + '\n---'.length).replace(/^\r?\n/, '');
}

const PLACEHOLDER_TOKEN_RE = /\{\{[^{}\n]+\}\}/g;

/**
 * Substitute `{{KEY}}` after the same guard the task writer applies.
 * Behavioural mirror of `renderTemplatePlaceholders` /
 * `assertNoUnknownPlaceholders` in @farmslot/protocol (see
 * test/subtask-render-parity.test.ts): an unexpandable token is a refusal, never
 * a silently rendered `{{TOKEN}}` in the child checklist.
 */
function renderPlaceholders(template, vars, source) {
  const known = new Set(Object.keys(vars));
  const unknown = [
    ...new Set(Array.from(template.matchAll(PLACEHOLDER_TOKEN_RE), (m) => m[0])),
  ].filter((token) => {
    const name = token.slice(2, -2);
    return !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !known.has(name);
  });
  if (unknown.length > 0) {
    throw new Error(
      `${source} references placeholder(s) with no expansion value: ${unknown.join(', ')} — ` +
        `supply the variable or remove the placeholder from the template`,
    );
  }
  let content = template;
  for (const [key, value] of Object.entries(vars)) {
    content = content.replaceAll(`{{${key}}}`, literalReplacement(value));
  }
  return content;
}

/** Task vars a child source may reference, from the handoff plus explicit --var. */
function taskVars(taskDir, extra) {
  const handoff = readJson(path.join(taskDir, HANDOFF_INPUT));
  const vars = { TASK_DIR: taskDir };
  const text = (value) => (typeof value === 'string' && value.trim() ? value : null);
  const task = handoff.task && typeof handoff.task === 'object' ? handoff.task : {};
  const assign = (key, value) => {
    if (value !== null) vars[key] = value;
  };
  assign('FLOW', text(handoff.flow));
  assign('PROJECT', text(handoff.project));
  assign('DOMAIN', text(handoff.domain));
  assign('GH_REPO', text(handoff.repo));
  assign('TITLE', text(task.title));
  assign('TICKET', text(task.ticket));
  assign('TEMPLATE', text(handoff.executionTemplate?.id));
  return { ...vars, ...extra };
}

/**
 * Source markdown for a child unit. `template:<id>` is refused: resolving a
 * catalog id needs the project's configured template sources, which `mark` (a
 * task-dir-local engine) cannot reach — materialize it first instead of
 * guessing a root.
 */
function readSubtaskSource(spec, taskDir) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw usageRefusal('sub start requires --from <path|template:<id>|inline:<text>>');
  }
  if (spec.startsWith('inline:')) {
    const text = spec.slice('inline:'.length);
    if (!text.trim()) throw new SubtaskRefusal('--from inline: requires checklist text');
    return { kind: 'inline', text };
  }
  if (spec.startsWith('template:')) {
    const id = spec.slice('template:'.length);
    throw new SubtaskRefusal(
      `--from template:${id} is not supported by mark: resolving a catalog id needs the project's ` +
        `execution-template sources, which the task-dir mark engine cannot read. Materialize it first ` +
        `(farmslot-agent execution-template materialize --id ${id} --out <path>) and pass --from <path>, ` +
        `or use --from inline:<text>.`,
    );
  }
  const candidates = path.isAbsolute(spec)
    ? [spec]
    : [path.resolve(process.cwd(), spec), path.resolve(taskDir, spec)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { kind: 'skill', ref: spec, text: fs.readFileSync(candidate, 'utf8') };
    }
  }
  throw new SubtaskRefusal(`--from source not found: tried ${candidates.join(', ')}`);
}

// ---------------------------------------------------------------------------
// signals

function timingOf(signal, source) {
  const timing =
    signal.checklistTiming && typeof signal.checklistTiming === 'object'
      ? signal.checklistTiming
      : { schemaVersion: 1, source, events: [] };
  const events = Array.isArray(timing.events) ? [...timing.events] : [];
  return { source: timing.source || source, events };
}

function appendTimingEvent(events, stepNumber, label, now) {
  if (stepNumber == null) return events;
  const seen = events.some(
    (event) => event && (event.stepNumber === stepNumber || event.index === stepNumber - 1),
  );
  if (seen) return events;
  return [...events, { stepNumber, label, checkedAt: now }];
}

/**
 * The parent-signal effect of a child command. Shape-identical to a parent
 * `mark` write (same passthrough keys, same `checklistTiming`), so nothing
 * downstream can tell a child-driven parent mark from a hand-run one.
 */
function writeParentSignal(taskDir, unit, { status, stepLabel, reason, event, now }) {
  const target = targetForChecklistBasename(unit.parent.checklist);
  const signalPath = path.join(taskDir, target.signal);
  const signal = readJson(signalPath);
  const timing = timingOf(signal, unit.parent.checklist);
  const events = event
    ? appendTimingEvent(timing.events, event.stepNumber, event.label, now)
    : timing.events;
  // Key order mirrors the parent mark path's buildSignalUpdate (passthrough,
  // step, checklistTiming, timestamp, then the status block) so a child-driven
  // parent mark and a hand-run one produce the same bytes, not just the same
  // values.
  const next = {
    ...pickSignalPassthrough(signal),
    step: stepLabel,
    checklistTiming: { schemaVersion: 1, source: timing.source, events },
    timestamp: now,
    ...operatorWaitHistory(signal, now),
    status,
    ...(status === 'blocked' ? { outcome: 'partial', disposition: 'blocked' } : {}),
    ...(reason ? { reason } : {}),
  };
  writeSignal(signalPath, next);
  return next;
}

function writeChildSignal(
  taskDir,
  unit,
  {
    status,
    stepLabel,
    reason,
    outcome,
    disposition,
    events,
    reportPath,
    now,
    acceptanceDerivation,
  },
) {
  const signalPath = path.join(taskDir, unit.signal);
  const signal = readJson(signalPath);
  const next = {
    role: 'subtask',
    contextId: unit.id,
    ...(signal.attemptId !== undefined ? { attemptId: signal.attemptId } : {}),
    parent: unit.parent,
    status,
    ...(outcome ? { outcome } : {}),
    ...(disposition ? { disposition } : {}),
    ...(reason ? { reason } : {}),
    ...(reportPath ? { evidence: { reportPath } } : {}),
    ...(acceptanceDerivation ? { acceptanceDerivation } : {}),
    step: stepLabel,
    checklistTiming: { schemaVersion: 1, source: unit.checklist, events },
    timestamp: now,
  };
  writeSignal(signalPath, next);
  return next;
}

// ---------------------------------------------------------------------------
// projection

/** The child projection `sub status` prints and the gateway mirrors in Phase 2. */
function subtaskProjection(taskDir, unit) {
  const checklistPath = path.join(taskDir, unit.checklist);
  const items = fs.existsSync(checklistPath)
    ? enumerateChecklistCheckboxes(fs.readFileSync(checklistPath, 'utf8'))
    : [];
  const signal = readJson(path.join(taskDir, unit.signal));
  const timing = signal.checklistTiming;
  const events = Array.isArray(timing?.events) ? timing.events : [];
  const status = typeof signal.status === 'string' ? signal.status : null;
  const open = items.find((item) => !item.checked) ?? null;
  const lastEvent = events.length > 0 ? events[events.length - 1] : null;
  return {
    id: unit.id,
    status,
    settled: isSettledSubtaskStatus(status),
    parent: unit.parent,
    completedSteps: items.filter((item) => item.checked).length,
    totalSteps: items.length,
    currentStep: open ? checklistStepName(open.rawLabel) : null,
    lastEventAt: lastEvent?.checkedAt ?? null,
  };
}

// ---------------------------------------------------------------------------
// verbs

function parsedChecklistFile(taskDir, relativePath) {
  const absolute = path.join(taskDir, relativePath);
  if (!fs.existsSync(absolute)) {
    throw new SubtaskRefusal(`missing checklist: ${relativePath}`);
  }
  return { absolute, ...parseChecklist(fs.readFileSync(absolute, 'utf8')) };
}

function parseStepNumber(raw, label) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw usageRefusal(`${label} must be a positive integer (got ${raw})`);
  }
  return value;
}

function parseFlags(rest, allowed, label) {
  const flags = { vars: {} };
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (key === '--mark-last') {
      if (!allowed.includes(key)) throw usageRefusal(`${label} does not accept ${key}`);
      flags['mark-last'] = true;
      continue;
    }
    if (!allowed.includes(key)) throw usageRefusal(`${label} does not accept ${key}`);
    const value = rest[i + 1];
    if (value === undefined) throw usageRefusal(`${key} requires a value`);
    i += 1;
    if (key === '--var') {
      const eq = value.indexOf('=');
      if (eq <= 0) throw usageRefusal('--var must use KEY=VALUE');
      flags.vars[value.slice(0, eq)] = value.slice(eq + 1);
      continue;
    }
    flags[key.slice(2)] = value;
  }
  return flags;
}

/**
 * Register one child unit on a parent step.
 *
 * Ownership is per task directory, not per attempt: registration is refused
 * whenever the step already has a unit, whatever that unit's status, and ids are
 * unique across the directory ("one id per step for the life of the task
 * directory"). A fresh `mark start` therefore leaves existing children owning
 * their steps by design — an attempt that must redo child work gets a fresh task
 * directory, which is how a relaunch already works. Without that rule a retry
 * could reopen a step whose box a settled child had already ticked.
 */
function subStart(taskDir, rest) {
  const id = rest[0];
  if (!id || id.startsWith('-')) throw usageRefusal('sub start requires <id>');
  if (!SUBTASK_ID_PATTERN.test(id)) {
    throw new SubtaskRefusal(
      `invalid subtask id '${id}': use a slug matching ${SUBTASK_ID_PATTERN}`,
    );
  }
  const flags = parseFlags(
    rest.slice(1),
    ['--step', '--from', '--var', '--checklist', '--signal', '--sha256'],
    'sub start',
  );
  if (!flags.step) throw usageRefusal('sub start requires --step N');
  const stepNumber = parseStepNumber(flags.step, '--step');
  return withSubtaskIndexLock(taskDir, () => registerSubtask(taskDir, id, stepNumber, flags));
}

function registerSubtask(taskDir, id, stepNumber, flags) {
  const target = resolveChecklistTargetWithOverrides(taskDir, {
    ...(flags.checklist ? { checklist: flags.checklist } : {}),
    ...(flags.signal ? { signal: flags.signal } : {}),
  });
  if (
    pendingInitialAcceptanceDerivation(taskDir) &&
    (id !== 'derive-acceptance' || stepNumber !== 1 || target.checklist !== 'CHECKLIST.md')
  )
    throw new SubtaskRefusal('The first subtask must derive acceptance on CHECKLIST.md step 1.');
  const parent = parsedChecklistFile(taskDir, target.checklist);
  const parentRow = parent.items.find((item) => item.stepNumber === stepNumber) ?? null;
  if (!parentRow) {
    throw new SubtaskRefusal(`checklist step ${stepNumber} not found in ${target.checklist}`);
  }
  const index = readSubtaskIndex(taskDir) ?? { schemaVersion: 1, units: [] };
  // A registration cut short after its registry write left this unit without its
  // checklist (written last). The same start, from the same source, finishes it.
  const unfinished = unitById(index, id);
  if (
    unfinished &&
    unfinished.parent?.checklist === target.checklist &&
    unfinished.parent?.stepNumber === stepNumber &&
    !fs.existsSync(path.join(taskDir, unfinished.checklist))
  )
    return finishRegistration(taskDir, unfinished, target, flags);
  // One child per step for the LIFE of the task directory: a settled child has
  // already ticked the box, so a second registration would reopen finished work.
  const owner = index.units.find(
    (unit) => unit.parent?.checklist === target.checklist && unit.parent?.stepNumber === stepNumber,
  );
  if (owner) {
    throw new SubtaskRefusal(`step ${stepNumber} already owned by subtask ${owner.id}`);
  }
  if (unitById(index, id)) {
    throw new SubtaskRefusal(`subtask ${id} already exists; one id per task directory`);
  }
  if (parentRow.checked) {
    throw new SubtaskRefusal(
      `step ${stepNumber} is already checked; a subtask cannot be registered on a completed step`,
    );
  }

  // Registering a child on a step claims the work has reached it, and the child's
  // own completion ticks that box. Order is therefore enforced here rather than at
  // the child's tick (ADR-064 Amendment 7).
  if (!parentRow.checked) {
    const earlier = checklistOrder.firstUnmarkedEarlierStep(parent.items, stepNumber);
    if (earlier) {
      const when = checklistOrder
        .declared(taskDir, target.checklist, readFrozenTerminalContract(taskDir, target.checklist))
        .get(earlier.stepNumber);
      throw new SubtaskRefusal(
        `step ${stepNumber} cannot take a child while step ${earlier.stepNumber} ` +
          `(${earlier.label}) is unchecked. ` +
          (when
            ? `That step is optional (${when}); skip it with ./mark ${earlier.stepNumber} --skip "<reason>"`
            : 'Do that step first.'),
      );
    }
  }

  const { source, label, rendered } = renderSubtaskSource(taskDir, id, flags);

  const childItems = enumerateChecklistCheckboxes(rendered);
  if (childItems.length === 0) {
    throw new SubtaskRefusal(
      `a child unit must have at least one step — ${label} has no enumerable checkbox ` +
        `(section headings matching the informational skip list are not counted)`,
    );
  }
  const mismatches = checklistNumberingMismatches(rendered);
  if (mismatches.length > 0) {
    throw new SubtaskRefusal(
      `${label} has checklist numbering that does not match step positions:\n` +
        mismatches.map((line) => `- ${line}`).join('\n'),
    );
  }

  const paths = subtaskPaths(id);
  const now = new Date().toISOString();
  const unit = {
    id,
    parent: { checklist: target.checklist, stepNumber },
    checklist: paths.checklist,
    signal: paths.signal,
    source: {
      kind: source.kind,
      ...(source.ref ? { ref: source.ref } : {}),
      sha256: sha256Text(source.text),
      renderedSha256: sha256Text(rendered),
    },
    registeredAt: now,
  };

  // The child checklist is written last: a parent step that declares it as proof
  // (`[PROOF: subtasks/<id>.md]`) then also has its registry entry and signal, so a
  // registration cut short can only leave a step owned by an unfinished unit.
  const parentSignal = readJson(path.join(taskDir, target.signal));
  writeSignal(path.join(taskDir, paths.signal), {
    role: 'subtask',
    contextId: id,
    // Share the parent's attempt so every signal of one attempt correlates;
    // contextId tells them apart.
    ...(parentSignal.attemptId !== undefined ? { attemptId: parentSignal.attemptId } : {}),
    parent: unit.parent,
    status: 'running',
    checklistTiming: { schemaVersion: 1, source: paths.checklist, events: [] },
    timestamp: now,
  });
  writeSubtaskIndex(taskDir, { schemaVersion: 1, units: [...index.units, unit] });
  atomicWrite(path.join(taskDir, paths.checklist), rendered);

  console.log(
    `subtask ${id} registered on ${target.checklist} step ${stepNumber}: ${paths.checklist} (${childItems.length} step(s))`,
  );
  return 0;
}

/**
 * Read the source once and render it. `--sha256` binds the registration to that one
 * read: the digest compared is the one recorded, of the text that is rendered.
 */
function renderSubtaskSource(taskDir, id, flags) {
  const source = readSubtaskSource(flags.from, taskDir);
  const label = `Subtask ${id} source ${source.ref ?? '(inline)'}`;
  const digest = sha256Text(source.text);
  if (flags.sha256 !== undefined && digest !== String(flags.sha256).trim().toLowerCase())
    throw new SubtaskRefusal(`${label} is sha256 ${digest}, not the expected ${flags.sha256}`);
  let rendered;
  try {
    rendered = renderPlaceholders(
      stripMarkdownFrontmatter(source.text),
      taskVars(taskDir, flags.vars),
      label,
    );
  } catch (err) {
    throw new SubtaskRefusal(err instanceof Error ? err.message : String(err));
  }
  if (!rendered.endsWith('\n')) rendered += '\n';
  return { source, label, rendered };
}

/** Write what an interrupted registration of `unit` did not, when its source still matches. */
function finishRegistration(taskDir, unit, target, flags) {
  const { source, rendered } = renderSubtaskSource(taskDir, unit.id, flags);
  if (
    sha256Text(source.text) !== unit.source?.sha256 ||
    sha256Text(rendered) !== unit.source?.renderedSha256
  )
    throw new SubtaskRefusal(
      `subtask ${unit.id} was registered from a different source; this one cannot finish it`,
    );
  if (!fs.existsSync(path.join(taskDir, unit.signal))) {
    const parentSignal = readJson(path.join(taskDir, target.signal));
    writeSignal(path.join(taskDir, unit.signal), {
      role: 'subtask',
      contextId: unit.id,
      ...(parentSignal.attemptId !== undefined ? { attemptId: parentSignal.attemptId } : {}),
      parent: unit.parent,
      status: 'running',
      checklistTiming: { schemaVersion: 1, source: unit.checklist, events: [] },
      timestamp: new Date().toISOString(),
    });
  }
  atomicWrite(path.join(taskDir, unit.checklist), rendered);
  console.log(
    `subtask ${unit.id} registration finished on ${target.checklist} step ${unit.parent.stepNumber}: ${unit.checklist}`,
  );
  return 0;
}

/**
 * The child rows one token names: `n`, or a comma list of `n` and `a-b` (`2,4-6`). Every row must
 * exist in the child checklist. Zero, empty items, spaces, reversed ranges and a row named twice
 * (overlapping ranges included) are refused before anything is written.
 */
function parseRowList(raw, child, unit) {
  if (typeof raw !== 'string' || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(raw)) {
    throw usageRefusal(
      `subtask rows are one token: n, or a comma list of n and a-b like 2,4-6 (got ${raw})`,
    );
  }
  const last = Math.max(0, ...child.items.map((item) => item.stepNumber));
  const numbers = [];
  for (const part of raw.split(',')) {
    const [from, to = from] = part.split('-').map(Number);
    if (from < 1) throw usageRefusal(`subtask rows start at 1 (got ${part})`);
    if (to < from) throw usageRefusal(`reversed range ${part}: write ${to}-${from}`);
    if (to > last) {
      throw new SubtaskRefusal(`subtask ${unit.id} has no step ${to} in ${unit.checklist}`);
    }
    for (let n = from; n <= to; n += 1) numbers.push(n);
  }
  const duplicate = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (duplicate !== undefined) throw usageRefusal(`row ${duplicate} is named twice in ${raw}`);
  return numbers.map((n) => {
    const row = child.items.find((item) => item.stepNumber === n) ?? null;
    if (!row) throw new SubtaskRefusal(`subtask ${unit.id} has no step ${n} in ${unit.checklist}`);
    return row;
  });
}

/**
 * Tick every named row in one write of the child checklist. A row already ticked stays as it is,
 * the same as a single `sub <id> n`.
 */
function tickRows(child, rows) {
  const lines = [...child.lines];
  let changed = false;
  for (const row of rows) changed = markStepInLines(lines, row) || changed;
  if (changed) atomicWrite(child.absolute, lines.join('\n'));
}

/**
 * One timing event per row, deduplicated the way a single mark is: a row that already has an
 * event keeps it. Rows marked in one call share one `checkedAt`, so per-row durations after the
 * first read as 0 ms.
 */
function rowEvents(events, rows, now) {
  return rows.reduce((acc, row) => appendTimingEvent(acc, row.stepNumber, row.label, now), events);
}

function subStep(taskDir, unit, rawRows) {
  const child = parsedChecklistFile(taskDir, unit.checklist);
  const rows = parseRowList(rawRows, child, unit);
  tickRows(child, rows);

  const now = new Date().toISOString();
  const signal = readJson(path.join(taskDir, unit.signal));
  const timing = timingOf(signal, unit.checklist);
  const lastRow = rows[rows.length - 1];
  writeChildSignal(taskDir, unit, {
    status: 'running',
    stepLabel: lastRow.label,
    events: rowEvents(timing.events, rows, now),
    now,
  });
  resumeParentSignal(taskDir, unit, now);
  console.log(
    rows.length === 1
      ? `marked subtask ${unit.id} ${lastRow.stepNumber}: ${lastRow.label}`
      : `marked subtask ${unit.id} rows ${rawRows} (${rows.length} rows)`,
  );
  return 0;
}

/**
 * A child `blocked` blocked the parent signal too; resuming the child restores
 * `running` on both. Child progress also closes an operator wait. Otherwise the
 * parent is left alone: a child step is not a parent checklist mark.
 */
function resumeParentSignal(taskDir, unit, now) {
  const target = targetForChecklistBasename(unit.parent.checklist);
  const parentSignal = readJson(path.join(taskDir, target.signal));
  if (parentSignal.status !== 'blocked' && !parentSignal.waitingForOperator) return;
  const parent = parsedChecklistFile(taskDir, unit.parent.checklist);
  const parentRow = parent.items.find((item) => item.stepNumber === unit.parent.stepNumber) ?? null;
  writeParentSignal(taskDir, unit, {
    status: 'running',
    stepLabel: parentRow?.label ?? parentSignal.step ?? 'running',
    now,
  });
}

function subComplete(taskDir, unit, rest) {
  const flags = parseFlags(
    rest,
    ['--report', '--mark-last', '--acceptance-result', '--rows'],
    'sub complete',
  );
  if (flags.rows !== undefined && flags['mark-last']) {
    throw usageRefusal('--rows already names the final rows; drop --mark-last');
  }
  if (flags.report !== undefined) {
    const reportAbs = path.join(taskDir, flags.report);
    if (!fs.existsSync(reportAbs) || !fs.statSync(reportAbs).isFile()) {
      throw new SubtaskRefusal(`missing required artifact: ${flags.report}`);
    }
    if (!fs.readFileSync(reportAbs, 'utf8').trim()) {
      throw new SubtaskRefusal(`${flags.report} exists but is empty`);
    }
  }

  const child = parsedChecklistFile(taskDir, unit.checklist);
  // Every check below runs before the checklist is written, so a refused `--rows` call ticks
  // nothing. (An acceptance-derivation submit still records the child signal before refusing.)
  const named = flags.rows !== undefined ? parseRowList(flags.rows, child, unit) : [];
  const unchecked = child.items.filter(
    (item) => !item.checked && !named.some((row) => row.stepNumber === item.stepNumber),
  );
  const allowOneUnchecked = Boolean(flags['mark-last']);
  if (unchecked.length > (allowOneUnchecked ? 1 : 0)) {
    const summary = unchecked
      .slice(0, 5)
      .map((entry) => `${entry.stepNumber}:${entry.label}`)
      .join('; ');
    throw new SubtaskRefusal(
      `subtask ${unit.id} checklist incomplete — ${unchecked.length} step(s) still [ ] ` +
        `(${summary}${unchecked.length > 5 ? '; …' : ''})` +
        (allowOneUnchecked
          ? ''
          : ' — mark them, name them with --rows, or pass --mark-last for the final box'),
    );
  }
  const lastRow =
    allowOneUnchecked && unchecked.length === 1 ? unchecked[unchecked.length - 1] : null;
  const finalRows = lastRow ? [lastRow] : named;
  const projection = readJson(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  const admitted = projection.registration?.units?.find((row) => row.id === unit.id);
  if (admitted || flags['acceptance-result'] !== undefined) {
    if (!admitted) throw new SubtaskRefusal('Acceptance derivation is not enabled for this child.');
    if (!flags['acceptance-result'])
      throw usageRefusal(
        'Derivation completion requires --acceptance-result with the typed source classification.',
      );
    const resultPath = path.resolve(taskDir, flags['acceptance-result']);
    if (!resultPath.startsWith(`${path.resolve(taskDir)}${path.sep}`))
      throw usageRefusal('Acceptance result must stay inside the task directory.');
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    if (
      result.runId !== projection.registration.runId ||
      result.unitId !== unit.id ||
      result.generation !== projection.generation
    )
      throw new SubtaskRefusal(
        'Acceptance result names a different run, unit or worker generation.',
      );
    if (!admitted.result || !isDeepStrictEqual(admitted.result, result)) {
      const previous = readJson(path.join(taskDir, unit.signal));
      writeChildSignal(taskDir, unit, {
        status: 'running',
        stepLabel: 'Awaiting acceptance registration',
        events: timingOf(previous, unit.checklist).events,
        now: new Date().toISOString(),
        acceptanceDerivation: result,
      });
      throw new SubtaskRefusal(
        admitted.error
          ? `Acceptance derivation refused: ${admitted.error}. Correct the result and retry.`
          : 'Acceptance derivation submitted to the gateway. Retry after its registration acknowledgement.',
      );
    }
  }
  tickRows(child, finalRows);

  const now = new Date().toISOString();
  const signal = readJson(path.join(taskDir, unit.signal));
  const timing = timingOf(signal, unit.checklist);
  const events = rowEvents(timing.events, finalRows, now);
  const lastFinal = finalRows[finalRows.length - 1] ?? null;
  // No flow terminal contract for a child unit: no inferFlowType, no
  // terminalContractInputForChecklist, no check-task-artifact-contract.mjs.
  writeChildSignal(taskDir, unit, {
    status: 'complete',
    outcome: 'success',
    disposition: 'fixed',
    stepLabel: lastFinal?.label ?? signal.step ?? 'complete',
    ...(flags.report ? { reportPath: flags.report } : {}),
    events,
    now,
  });

  const parent = parsedChecklistFile(taskDir, unit.parent.checklist);
  const parentRow = parent.items.find((item) => item.stepNumber === unit.parent.stepNumber) ?? null;
  if (!parentRow) {
    throw new SubtaskRefusal(
      `parent step ${unit.parent.stepNumber} is no longer in ${unit.parent.checklist}; the checklist changed under the subtask`,
    );
  }
  markStepInFile(parent.absolute, parentRow);
  writeParentSignal(taskDir, unit, {
    status: 'running',
    stepLabel: parentRow.label,
    event: { stepNumber: parentRow.stepNumber, label: parentRow.label },
    now,
  });

  console.log(
    `subtask ${unit.id} complete: ticked ${unit.parent.checklist} step ${parentRow.stepNumber} (${parentRow.label})`,
  );
  return 0;
}

function subBlocked(taskDir, unit, rest) {
  const flags = parseFlags(rest, ['--reason'], 'sub blocked');
  const reason = flags.reason?.trim();
  if (!reason) throw usageRefusal('sub blocked requires --reason');

  const child = parsedChecklistFile(taskDir, unit.checklist);
  const signal = readJson(path.join(taskDir, unit.signal));
  const timing = timingOf(signal, unit.checklist);
  const open = child.items.find((item) => !item.checked) ?? null;
  const now = new Date().toISOString();
  // A child signal never carries `failed`: work that cannot finish is blocked
  // with a reason, and the operator uses the existing blocked-run actions.
  writeChildSignal(taskDir, unit, {
    status: 'blocked',
    outcome: 'partial',
    disposition: 'blocked',
    reason,
    stepLabel: signal.step ?? open?.label ?? 'blocked',
    events: timing.events,
    now,
  });

  const parent = parsedChecklistFile(taskDir, unit.parent.checklist);
  const parentRow = parent.items.find((item) => item.stepNumber === unit.parent.stepNumber) ?? null;
  writeParentSignal(taskDir, unit, {
    status: 'blocked',
    stepLabel: parentRow?.label ?? `step ${unit.parent.stepNumber}`,
    reason: `subtask ${unit.id}: ${reason}`,
    now,
  });

  console.log(`subtask ${unit.id} blocked: ${reason}`);
  return 0;
}

function subStatus(taskDir, unit) {
  console.log(JSON.stringify(subtaskProjection(taskDir, unit), null, 2));
  return 0;
}

/** `mark <task-dir> sub …`. Returns the process exit code; never throws. */
function runSubtaskCommand(taskDirRaw, args) {
  const taskDir = path.resolve(taskDirRaw);
  try {
    if (args.length === 0) throw usageRefusal(SUB_USAGE);
    if (args[0] === '--help' || args[0] === '-h') {
      printSubtaskHelp();
      return 0;
    }
    if (args[0] === 'start') return subStart(taskDir, args.slice(1));

    const id = args[0];
    const verb = args[1];
    if (verb === undefined) throw usageRefusal(SUB_USAGE);
    const index = readSubtaskIndex(taskDir);
    const unit = unitById(index, id);
    if (!unit) {
      const known = (index?.units ?? []).map((entry) => entry.id);
      throw new SubtaskRefusal(
        `unknown subtask ${id}${known.length ? ` (registered: ${known.join(', ')})` : ''}; ` +
          `register it with ./mark sub start ${id} --step N --from <source>`,
      );
    }
    if (verb === 'complete') return subComplete(taskDir, unit, args.slice(2));
    if (verb === 'blocked') return subBlocked(taskDir, unit, args.slice(2));
    // A space-separated row list would otherwise tick the first row and drop the rest.
    if (args.length > 2) {
      throw usageRefusal(
        verb === 'status'
          ? 'sub <id> status takes no arguments'
          : `sub <id> takes one row token; name several rows as 2,3,4 or 2-4 (got ${args.slice(1).join(' ')})`,
      );
    }
    if (verb === 'status') return subStatus(taskDir, unit);
    return subStep(taskDir, unit, verb);
  } catch (err) {
    if (err instanceof SubtaskRefusal) {
      console.error(err.message);
      return err.code;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

module.exports = {
  SUBTASK_INDEX_REL,
  SubtaskRefusal,
  completingParentSignal,
  openSubtaskRefusal,
  openSubtaskUnits,
  readSubtaskIndex,
  renderPlaceholders,
  runSubtaskCommand,
  stripMarkdownFrontmatter,
  subtaskIndexPath,
  subtaskOwningStep,
  subtaskProjection,
  taskVars,
};
