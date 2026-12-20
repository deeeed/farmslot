import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  containsCredentialLiteral,
  isRecord,
  isSecretValue,
  isTerminalWorkerSignalStatus,
  isWorkerSignalStatus,
  privateEvidenceTextIssue,
  redactCommandCredentials,
  redactPrivateOrigins,
  type WorkerSignalStatus,
} from '@farmslot/protocol';
import {
  checklistStepName,
  enumerateChecklistCheckboxes,
  INTERACTIVE_CHECKLIST_MARKDOWN,
  signalFileForChecklist,
  SUBTASK_ID_PATTERN,
  SUBTASK_INDEX_FILE,
  subtaskPaths,
  SUBTASKS_DIR,
  TASK_PROGRESS_MARKDOWN,
  WORKER_SIGNAL_FILE,
} from '@farmslot/protocol/checklist-target';

import { successor } from './edits.js';
import { errnoOf, invalid, ioFailure, ObservableWorkError } from './errors.js';
import { createLockFile, ensureDirectory, publishFile, readRegularFile } from './files.js';
import type { JsonObject } from './json.js';
import { withFileLock } from './lock.js';
import { isTerminalWorkState, WORK_ID, type WorkSnapshot, type WorkState } from './schema.js';
import {
  createWorkUnit,
  findWorkUnit,
  mutateWorkUnit,
  newWorkId,
  OWNER_LOCK_FILE,
  type WorkStoreOptions,
} from './store.js';

// Observable Work Spec v1 §10.3. SIGNAL.json and the checklist are the only authority for a
// managed run; work.json is a projection this module alone writes. Task paths stay in here.

export const FARMSLOT_RUN_PRODUCER = 'io.farmslot.run';
/** Not a unit id, so collection readers pass over it. */
const PROJECTIONS_DIR = '.farmslot-projections';
const MAPPING_FILE = 'unit.json';
const MAX_AUTHORITY_BYTES = 4 * 1024 * 1024;

export interface ReconcileOptions extends WorkStoreOptions {
  taskDir: string;
  /** The run's own identity. Defaults to the physical task directory, never to its name. */
  run?: string;
  /** A registered child unit (ADR-060) instead of the task's own checklist. */
  subtask?: string;
  title?: string;
}

export interface ReconcileResult {
  outcome: 'created' | 'updated' | 'unchanged' | 'deferred';
  /** Why nothing was projected. The next reconcile reads the authority again. */
  reason?: string;
  snapshot?: WorkSnapshot;
}

/** The fields this projector owns. Every other field of the unit is preserved. */
interface Projection {
  title: string;
  state: WorkState;
  note?: string;
  plan?: { total: number; done: number; current?: string };
  progressAt?: number;
}

interface Authority {
  signal: Record<string, unknown>;
  status: WorkerSignalStatus;
  attemptId: string;
  contextId: string;
  checklist: string;
}

const STATES: Record<WorkerSignalStatus, WorkState> = {
  running: 'running',
  blocked: 'blocked',
  complete: 'done',
  done: 'done',
  failed: 'failed',
};

/** A credential flag or label and the value after it, as in `--token abc` or `password: abc`. */
const CREDENTIAL_PAIR =
  /(?:--?[\w-]*(?:token|secret|passw(?:or)?d|passphrase|key|credentials?|auth)\b|\b(?:token|secret|password|passwd|passphrase|api[ _-]?key)\b(?= *(?:[:=]|is\b)))(?: *[:=] *| +is +| +)(?:"[^"]*"|'[^']*'|\S+)/gi;

/**
 * One plain line without credentials, private addresses, local paths or email addresses.
 * Undefined when nothing is left, or when it may still hold a credential.
 */
export function scrubWorkText(value: string, limit: number): string | undefined {
  // A label has no length limit of its own; the patterns below need one.
  const line = value
    .slice(0, 8_192)
    .replace(/\p{Cs}/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  const clean = redactPrivateOrigins(redactCommandCredentials(line).text)
    .replace(/\b[Bb]earer +\S+/g, '[REDACTED]')
    .replace(CREDENTIAL_PAIR, '[REDACTED]')
    .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+\.[^\s@"'<>()]+/g, '[email]')
    .split(' ')
    .map((word) => {
      if (privateEvidenceTextIssue(word) || /^["'(]?~\//.test(word)) return '[path]';
      // An opaque value with no name beside it; the digit spares ordinary identifiers.
      return /\d/.test(word) && isSecretValue(word) ? '[REDACTED]' : word;
    })
    .join(' ');
  if (!clean || containsCredentialLiteral(clean)) return undefined;
  const characters = [...clean];
  return characters.length <= limit ? clean : `${characters.slice(0, limit - 1).join('')}…`;
}

/** Authority is read like a snapshot: regular files only, never a link or a waiting pipe. */
function readText(taskDir: string, name: string): string | undefined {
  const directory = path.join(taskDir, path.dirname(name));
  return readRegularFile(directory, path.basename(name), MAX_AUTHORITY_BYTES)?.toString('utf8');
}

function readRecord(taskDir: string, name: string): Record<string, unknown> | undefined {
  const text = readText(taskDir, name);
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalid(`${name} is not valid JSON: ${String(error)}`);
  }
  if (!isRecord(value)) throw invalid(`${name} is not a JSON object`);
  return value;
}

interface AuthorityFiles {
  /** Candidates in order, used only while the signal names no checklist itself. */
  checklist: readonly string[];
  signal: string;
}

function authorityFiles(subtask: string | undefined): AuthorityFiles {
  if (subtask === undefined)
    return {
      checklist: [INTERACTIVE_CHECKLIST_MARKDOWN, TASK_PROGRESS_MARKDOWN],
      signal: signalFileForChecklist(INTERACTIVE_CHECKLIST_MARKDOWN),
    };
  if (!SUBTASK_ID_PATTERN.test(subtask)) throw invalid(`${subtask} is not a subtask id`);
  const paths = subtaskPaths(subtask);
  return { checklist: [paths.checklist], signal: paths.signal };
}

/**
 * The checklist the signal was recorded against. Another file would count other rows, so a source
 * this adapter cannot read gives none rather than a substitute.
 */
function checklistNames(signal: Record<string, unknown>, files: AuthorityFiles): readonly string[] {
  const timing = signal.checklistTiming;
  const source = isRecord(timing) ? timing.source : undefined;
  if (files.checklist.length === 1 || typeof source !== 'string') return files.checklist;
  return /^[\w.-]+\.md$/.test(source) ? [source] : [];
}

/** Both files of one moment: `mark` replaces them one after the other. */
function readAuthority(taskDir: string, files: AuthorityFiles): Authority | string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const before = readText(taskDir, files.signal);
    if (before === undefined) return `there is no ${files.signal}`;
    const signal = readRecord(taskDir, files.signal);
    const names = signal ? checklistNames(signal, files) : files.checklist;
    const checklist = names
      .map((name) => readText(taskDir, name))
      .find((text) => text !== undefined);
    if (before !== readText(taskDir, files.signal) || !signal) continue;
    if (checklist === undefined)
      return `there is no ${names[0] ?? 'readable checklist named by the signal'}`;
    if (!isWorkerSignalStatus(signal.status))
      throw invalid(`${files.signal} has an unknown status`);
    if (typeof signal.attemptId !== 'string' || !signal.attemptId)
      return `${files.signal} names no attempt; mark start records one`;
    return {
      signal,
      status: signal.status,
      attemptId: signal.attemptId,
      contextId: typeof signal.contextId === 'string' ? signal.contextId : '',
      checklist,
    };
  }
  return `${files.signal} kept changing while it was read`;
}

function latestProgress(signal: Record<string, unknown>): number | undefined {
  const timing = signal.checklistTiming;
  if (!isRecord(timing) || !Array.isArray(timing.events)) return undefined;
  const times = timing.events
    .map((event) =>
      isRecord(event) && typeof event.checkedAt === 'string' ? Date.parse(event.checkedAt) : NaN,
    )
    .filter((time) => Number.isSafeInteger(time) && time >= 0);
  return times.length ? Math.max(...times) : undefined;
}

function noteOf({ signal, status }: Authority): string | undefined {
  const wait = signal.waitingForOperator;
  if (status === 'running') {
    if (!isRecord(wait)) return undefined;
    const reason = typeof wait.reason === 'string' ? scrubWorkText(wait.reason, 480) : undefined;
    return reason ? `Waiting for operator: ${reason}` : 'Waiting for operator';
  }
  return typeof signal.reason === 'string' ? scrubWorkText(signal.reason, 512) : undefined;
}

/** The projection the authority supports, or why it cannot be projected yet. */
function project(authority: Authority, options: ReconcileOptions, taskDir: string) {
  const { signal, status, checklist } = authority;
  const rows = enumerateChecklistCheckboxes(checklist);
  const open = rows.filter((row) => !row.checked);
  // `mark no-change` ends a run early by design and leaves the remaining rows unchecked. So does
  // a failure. Any other success with unchecked rows contradicts its own checklist.
  const endsEarly =
    status === 'failed' ||
    signal.disposition === 'already_fixed' ||
    signal.disposition === 'not_reproducible';
  if (isTerminalWorkerSignalStatus(status) && status !== 'blocked' && open.length && !endsEarly)
    return `the signal is ${status} but ${open.length} checklist row(s) are unchecked`;
  const heading = /^#\s+(.+)$/m;
  const title =
    options.title ??
    heading.exec(readText(taskDir, TASK_PROGRESS_MARKDOWN) ?? '')?.[1] ??
    heading.exec(checklist)?.[1];
  const current = open[0] && scrubWorkText(checklistStepName(open[0].rawLabel), 120);
  const waiting = status === 'running' && isRecord(signal.waitingForOperator);
  const projection: Projection = {
    title: (title && scrubWorkText(title, 120)) || 'Farmslot run',
    state: waiting ? 'blocked' : STATES[status],
  };
  const note = noteOf(authority);
  if (note) projection.note = note;
  if (rows.length)
    projection.plan = {
      total: rows.length,
      done: rows.length - open.length,
      ...(current ? { current } : {}),
    };
  const progressAt = latestProgress(signal);
  if (progressAt !== undefined) projection.progressAt = progressAt;
  return projection;
}

/** A child and its parent share an attempt and may share a context name, so the child is named. */
const mappingDirectory = (
  root: string,
  identity: { run: string; subtask?: string; contextId: string; attemptId: string },
) => {
  const { run, subtask = null, contextId, attemptId } = identity;
  const key = JSON.stringify([run, subtask, contextId, attemptId]);
  return path.join(root, PROJECTIONS_DIR, createHash('sha256').update(key).digest('hex'));
};

function readMapping(directory: string): string | undefined {
  const bytes = readRegularFile(directory, MAPPING_FILE, 1024);
  if (!bytes) return undefined;
  const id = bytes.toString('utf8').trim();
  if (!WORK_ID.test(id)) throw invalid(`${path.join(directory, MAPPING_FILE)} is not valid`);
  return id;
}

/** Hold this attempt's projector lock: one projector reads the authority and writes at a time. */
function asProjector<T>(directory: string, options: ReconcileOptions, action: () => T): T {
  const lock = path.join(directory, OWNER_LOCK_FILE);
  ensureDirectory(directory);
  try {
    createLockFile(lock);
  } catch (error) {
    // The lock file is created once and then shared by every projector of this attempt.
    if (errnoOf(error) !== 'EEXIST') throw ioFailure(`Cannot create ${lock}`, error);
  }
  return withFileLock(lock, action, {
    timeoutMs: options.lockTimeoutMs,
    strategy: options.lockStrategy,
  });
}

/**
 * Whether the authority decides something the unit does not say. A title is only a label and may be
 * given per call. Without a recorded mark, the unit's own creation time stands as `progressAt`.
 */
function claimsDiffer(current: WorkSnapshot, projection: Projection): boolean {
  const claims = ({ state, note, plan, progressAt }: Projection) => ({
    state,
    note,
    plan,
    progressAt: progressAt ?? current.progressAt,
  });
  return !isDeepStrictEqual(claims(current), claims(projection));
}

/** The published unit, or undefined when a new id is needed (§3.2 recovery). */
function usableUnit(root: string, id: string | undefined, projection: Projection) {
  if (id === undefined) return undefined;
  let current: WorkSnapshot | undefined;
  try {
    current = findWorkUnit(root, id)?.snapshot;
  } catch (error) {
    // A corrupt projection is left in place, quarantined, and replaced by a fresh unit.
    if (error instanceof ObservableWorkError && error.kind === 'invalid') return undefined;
    throw error;
  }
  // The same attempt went on after its unit closed, even if it ended the same way again: a final
  // unit cannot change, so what the authority says now needs a new id.
  if (current && isTerminalWorkState(current.state) && claimsDiffer(current, projection))
    return undefined;
  return current;
}

function parentUnit(
  taskDir: string,
  run: string,
  authority: Authority,
  options: ReconcileOptions,
): { parent?: string } | string {
  if (options.subtask === undefined) return {};
  const index = readRecord(taskDir, `${SUBTASKS_DIR}/${SUBTASK_INDEX_FILE}`);
  const units: unknown[] = Array.isArray(index?.units) ? index.units : [];
  const unit = units.find((entry) => isRecord(entry) && entry.id === options.subtask);
  const link = isRecord(unit) && isRecord(unit.parent) ? unit.parent : undefined;
  if (typeof link?.checklist !== 'string') return `${options.subtask} is not a registered child`;
  const checklist = path.basename(link.checklist);
  const files: AuthorityFiles =
    signalFileForChecklist(checklist) === WORKER_SIGNAL_FILE
      ? authorityFiles(undefined)
      : { checklist: [checklist], signal: signalFileForChecklist(checklist) };
  const signal = readRecord(taskDir, files.signal);
  const contextId = typeof signal?.contextId === 'string' ? signal.contextId : '';
  const { attemptId } = authority;
  const directory = mappingDirectory(options.root, { run, contextId, attemptId });
  const missing = 'the parent attempt has no current unit yet; reconcile it first';
  if (readMapping(directory) === undefined) return missing;
  // The edge is permanent, so it must name the unit the parent keeps, not a reserved id or one a
  // reopened parent is about to replace. The parent's projector lock is always taken after the
  // child's, never the other way round.
  return asProjector(directory, options, () => {
    const id = readMapping(directory);
    const unit = id === undefined ? null : findWorkUnit(options.root, id);
    if (!unit) return missing;
    const now = readAuthority(taskDir, files);
    // A parent that has moved to a newer attempt leaves this attempt's unit as it is.
    const sameAttempt = typeof now !== 'string' && now.attemptId === attemptId;
    if (sameAttempt && isTerminalWorkState(unit.snapshot.state)) {
      const projection = project(now, options, taskDir);
      if (typeof projection === 'string' || claimsDiffer(unit.snapshot, projection)) return missing;
    }
    return { parent: unit.snapshot.id };
  });
}

function createProjection(
  directory: string,
  projection: Projection,
  parent: { parent?: string },
  options: ReconcileOptions,
): ReconcileResult {
  // The id is recorded first. A crash before the unit exists leaves an id that no unit has, and
  // the next projector replaces it.
  const id = newWorkId();
  publishFile(directory, MAPPING_FILE, Buffer.from(`${id}\n`), options.io);
  const input: JsonObject = {
    producer: FARMSLOT_RUN_PRODUCER,
    title: projection.title,
    state: projection.state,
    ...(projection.note ? { note: projection.note } : {}),
    ...(projection.plan ? { plan: { ...projection.plan } } : {}),
    ...(projection.progressAt === undefined ? {} : { progressAt: projection.progressAt }),
    ...parent,
  };
  return { outcome: 'created', snapshot: createWorkUnit(input, options, id) };
}

function updateProjection(
  id: string,
  projection: Projection,
  options: ReconcileOptions,
): ReconcileResult {
  let question = false;
  const { snapshot, changed } = mutateWorkUnit(id, options, (current, at) => {
    question = current.ask !== undefined;
    if (question || isTerminalWorkState(current.state)) return null;
    const { title: _title, state: _state, note: _note, plan: _plan, ...kept } = current;
    const candidate = { ...kept, ...projection };
    // `mark` ticks a row before it records the event, so a later read may correct progressAt alone.
    const differs = claimsDiffer(current, projection) || current.title !== projection.title;
    return differs ? successor(current, candidate, at) : null;
  });
  if (question)
    return {
      outcome: 'deferred',
      reason: 'a question is open; its owner closes it first',
      snapshot,
    };
  return { outcome: changed ? 'updated' : 'unchanged', snapshot };
}

/**
 * Reread the authority and publish what differs. It always reads both files, whether or not a
 * unit exists, so a projection a crash left behind is corrected by the next call.
 */
export function reconcileFarmslotTask(options: ReconcileOptions): ReconcileResult {
  const files = authorityFiles(options.subtask);
  let taskDir: string;
  try {
    taskDir = realpathSync(options.taskDir);
  } catch (error) {
    throw invalid(`No task directory at ${options.taskDir}: ${String(error)}`);
  }
  const run = options.run ?? `task-dir:${taskDir}`;
  const first = readAuthority(taskDir, files);
  if (typeof first === 'string') return { outcome: 'deferred', reason: first };
  const directory = mappingDirectory(options.root, {
    run,
    subtask: options.subtask,
    contextId: first.contextId,
    attemptId: first.attemptId,
  });
  return asProjector(directory, options, () => {
    // The first read only chose the lock. What is published is read while holding it.
    const authority = readAuthority(taskDir, files);
    if (typeof authority === 'string') return { outcome: 'deferred', reason: authority };
    if (authority.attemptId !== first.attemptId || authority.contextId !== first.contextId)
      return { outcome: 'deferred', reason: 'a new attempt started; reconcile again' };
    const projection = project(authority, options, taskDir);
    if (typeof projection === 'string') return { outcome: 'deferred', reason: projection };
    const current = usableUnit(options.root, readMapping(directory), projection);
    if (current) return updateProjection(current.id, projection, options);
    const parent = parentUnit(taskDir, run, authority, options);
    if (typeof parent === 'string') return { outcome: 'deferred', reason: parent };
    return createProjection(directory, projection, parent, options);
  });
}
