import path from 'node:path';

import { type EvalVisualPhase, isRecord, isRunArtifactMediaPath } from '@farmslot/protocol';

type JsonRecord = Record<string, unknown>;

/** A run record split into its steps and everything it says about the run as a whole. */
export interface SidecarRecord {
  header: JsonRecord;
  steps: JsonRecord[];
  /** What was on screen, which holds for a file even when a step that names it passed. */
  observes: boolean;
}

export interface SidecarVerdict {
  reason: 'lock_screen_only' | 'timeout_or_error_frame';
  detail: string;
}

const STEP_LISTS = new Set(['steps', 'entries', 'nodes', 'results', 'observations', 'frames']);
const STATE_KEYS =
  /^(?:screen|state|route|view|page|activity|observed|(?:current|visible|active|observed|final|screen|app|device|foreground)[_-]?(?:screen|state|route|view|page|activity))s?$/i;
const TEXT_KEYS =
  /^(?:error|message|reason|failure|note|summary|detail|observation|description)s?$/i;

/** The capture tool lost its device or app, so no phase of a run can call the frame proof. */
const CONNECTION_LOST =
  /connection\s+(?:timed\s*out|timeout|refused|reset|closed|lost)|(?:connect|connecting)\b[^.\n]{0,60}timed\s*out|\b(?:ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH)\b|\bERR_(?:CONNECTION|TIMED_OUT|INTERNET)\w*/i;
const TIMED_OUT = /\btimed?[\s_-]*out\b/i;
const LOCK_STATE =
  /lock[\s_-]?screen|\bkeyguard\b|^\W*(?:lock|locked|unlock)\W*$|screen[\s_-]?locked/i;
const LOCK_LEFT = /unlocked|dismiss|\b(?:no|not|without)\b/i;
const LOCK_ONLY_TEXT =
  /(?:\bonly\b|\bstuck\b|\bstill\b|\bnever (?:left|got past|passed)\b)[^.\n]{0,40}\block[\s_-]?screen|\block[\s_-]?screen[\s_-]?only\b/i;
const NEGATED = /\b(?:not|no longer|never) (?:only |stuck |still )/i;
const LOCK_FLAG =
  /^(?:is[_-]?)?(?:device[_-]?|screen[_-]?)?(?:locked|lock[_-]?screen(?:[_-]?only)?)$/i;
const OUTCOME =
  /^(?:pass(?:ed)?|ok|done|success|succeeded|complete[d]?|fail(?:ed|ure)?|error|timeout|timed[_-]?out|skipped|running|ready|pending|visible|hidden|attached|active)$/i;
const FAILED = /^(?:fail|error|timed?[\s_-]*out|block)/i;
const NAME_KEYS = new Set(['name', 'id', 'title', 'label']);

export function sidecarRecord(json: unknown, observes: boolean): SidecarRecord {
  if (Array.isArray(json)) return { header: {}, steps: json.filter(isRecord), observes };
  if (!isRecord(json)) return { header: {}, steps: [], observes };
  const header: JsonRecord = {};
  const steps: JsonRecord[] = [];
  for (const [key, value] of Object.entries(json))
    if (STEP_LISTS.has(key) && Array.isArray(value)) steps.push(...value.filter(isRecord));
    else header[key] = value;
  return { header, steps, observes };
}

interface Leaf {
  key: string;
  value: unknown;
}

function collectLeaves(value: unknown, key: string, into: Leaf[]): void {
  if (Array.isArray(value)) for (const item of value) collectLeaves(item, key, into);
  else if (isRecord(value))
    for (const [name, item] of Object.entries(value))
      // `screen: { name: 'Lock' }` still says which screen it is.
      collectLeaves(item, key && NAME_KEYS.has(name) ? key : name, into);
  else into.push({ key, value });
}

/** Every media file of a run asks about the same records, so each record is flattened once. */
const leavesByRecord = new WeakMap<JsonRecord, Leaf[]>();

function leaves(record: JsonRecord): Leaf[] {
  let found = leavesByRecord.get(record);
  if (!found) {
    found = [];
    collectLeaves(record, '', found);
    leavesByRecord.set(record, found);
  }
  return found;
}

function failed(record: JsonRecord): boolean {
  if (record.ok === true) return false;
  if (record.ok === false || record.success === false || record.passed === false) return true;
  const outcome = [record.status, record.result, record.outcome, record.verdict];
  if (outcome.some((item) => typeof item === 'string' && FAILED.test(item.trim()))) return true;
  return (typeof record.error === 'string' && record.error !== '') || isRecord(record.error);
}

function failureText(record: JsonRecord): string {
  return leaves(record)
    .flatMap(({ value }) => (typeof value === 'string' ? [value] : []))
    .join('\n');
}

/**
 * Whether every screen the records name is the lock screen, or they say in words that nothing else
 * showed. Undefined when they name no screen at all.
 */
function showsOnlyLockScreen(records: readonly JsonRecord[]): boolean | undefined {
  const all = records.flatMap((record) => leaves(record));
  const states = all.flatMap(({ key, value }) =>
    typeof value === 'string' && STATE_KEYS.test(key) && value.trim() && !OUTCOME.test(value.trim())
      ? [value]
      : [],
  );
  if (states.length > 0)
    return states.every((state) => LOCK_STATE.test(state) && !LOCK_LEFT.test(state));
  const flags = all.filter(({ key, value }) => typeof value === 'boolean' && LOCK_FLAG.test(key));
  if (flags.length > 0) return flags.every(({ value }) => value === true);
  const told = all.some(
    ({ key, value }) =>
      typeof value === 'string' &&
      TEXT_KEYS.test(key) &&
      LOCK_ONLY_TEXT.test(value) &&
      !NEGATED.test(value),
  );
  return told || undefined;
}

function namesMedia(record: JsonRecord, mediaPath: string): boolean {
  const name = path.posix.basename(mediaPath);
  return leaves(record).some(({ value }) => {
    if (typeof value !== 'string' || path.posix.basename(value) !== name) return false;
    // A bare name matches; a longer path must agree with where the media really is.
    const inTask = value.lastIndexOf('artifacts/');
    return mediaPath.endsWith(inTask < 0 ? value.replace(/^\.\//, '') : value.slice(inTask));
  });
}

/** Whether a record is about other files only. Prose that mentions a file does not limit it. */
function namesOnlyOtherMedia(record: JsonRecord, mediaPath: string): boolean {
  const named = leaves(record).flatMap(({ value }) =>
    typeof value === 'string' && !/\s/.test(value) && isRunArtifactMediaPath(value) ? [value] : [],
  );
  if (named.length === 0 || namesMedia(record, mediaPath)) return false;
  // A capture tool's own temporary path cannot be compared, so the same file name is enough.
  const name = path.posix.basename(mediaPath);
  return !named.some(
    (value) =>
      value.startsWith('/') && !value.includes('artifacts/') && path.posix.basename(value) === name,
  );
}

function failureVerdict(
  headers: readonly JsonRecord[],
  steps: readonly JsonRecord[],
  phase: EvalVisualPhase | undefined,
): string | undefined {
  const failedSteps = steps.filter(failed);
  const failures = [...headers.filter(failed), ...failedSteps];
  const texts = failures.map(failureText);
  // A baseline is meant to fail, so there a plain timeout or error can be the reported bug.
  const patterns = phase === 'baseline' ? [CONNECTION_LOST] : [CONNECTION_LOST, TIMED_OUT];
  for (const pattern of patterns)
    for (const text of texts) {
      const match = pattern.exec(text);
      if (match) return match[0];
    }
  const nothingPassed = failures.length > 0 && failedSteps.length === steps.length;
  return phase !== 'baseline' && nothingPassed ? 'no recorded step passed' : undefined;
}

/**
 * Judges one media file by the run records around it. Steps that name the file speak for it, so a
 * later failure elsewhere in the run does not count against it. Records of what was on screen
 * count unless they name only other files, and decide alone when those steps name no screen.
 */
export function sidecarVerdict(
  mediaPath: string,
  allSidecars: readonly SidecarRecord[],
  phase: EvalVisualPhase | undefined,
): SidecarVerdict | undefined {
  const about = (record: JsonRecord) => !namesOnlyOtherMedia(record, mediaPath);
  const sidecars = allSidecars.map((sidecar) =>
    sidecar.observes
      ? {
          ...sidecar,
          header: about(sidecar.header) ? sidecar.header : {},
          steps: sidecar.steps.filter(about),
        }
      : sidecar,
  );
  const steps = sidecars.flatMap((sidecar) => sidecar.steps);
  const owners = steps.filter((step) => namesMedia(step, mediaPath));
  const everyHeader = sidecars.map(({ header }) => header);
  if (showsOnlyLockScreen(owners) ?? showsOnlyLockScreen([...everyHeader, ...steps]))
    return { reason: 'lock_screen_only', detail: 'only the lock screen was recorded' };
  const failure =
    owners.length > 0
      ? failureVerdict(
          sidecars.filter(({ observes }) => observes).map(({ header }) => header),
          owners,
          phase,
        )
      : failureVerdict(everyHeader, steps, phase);
  return failure ? { reason: 'timeout_or_error_frame', detail: failure } : undefined;
}
