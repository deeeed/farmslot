// ADR-080 A4.1: the opt-in Task layer of a native chat. The execution node owns the files; the
// gateway only caches the progress it reads back.
import { enumerateChecklistCheckboxes } from '../checklist-target.js';

import { isNativeSessionId } from './native-session-links.js';

/** Internal gateway-to-node read of an attached task (never a public gateway RPC). */
export const NATIVE_SESSION_TASK_STATUS = 'native.session.task.status';

/** Relative to the session's own working directory; the session id is the last segment. */
export const NATIVE_SESSION_TASK_ROOT = '.farmslot/session-task';

export const NATIVE_SESSION_TASK_CAPS = {
  checklistBytes: 32 * 1024,
  steps: 100,
  criteria: 30,
  criterionChars: 500,
} as const;

/** `inline` with a `checklist`, or the path of a skill installed on the execution node. */
export interface NativeSessionTaskAttachParams {
  sessionId: string;
  executionNodeId?: string;
  source: 'inline' | (string & {});
  checklist?: string;
  acceptanceCriteria?: string[];
}

export interface NativeSessionTaskStep {
  /** 1-based; the number `mark` takes. */
  step: number;
  text: string;
  checked: boolean;
}

export interface NativeSessionTaskCriterion {
  id: string;
  text: string;
  /** Written by the recipe engine only; null until it records one. */
  verdict: string | null;
}

export interface NativeSessionTaskStatus {
  source: string;
  attachedAt: string;
  /** The generation that was live when the task was attached. */
  attachedGeneration: string;
  /** Last generation whose runner process was launched with `FARMSLOT_TASK_DIR`. */
  boundGeneration?: string;
  signal?: string;
  steps: NativeSessionTaskStep[];
  criteria: NativeSessionTaskCriterion[];
  observedAt: string;
}

export interface NativeSessionTaskAttachResult {
  sessionId: string;
  executionNodeId: string;
  /** False until a later generation starts with the task directory in its environment. */
  bound: boolean;
  task: NativeSessionTaskStatus;
}

/** What the gateway keeps per session, so a list row never waits on a node. */
export interface NativeSessionTaskProgress {
  completedSteps: number;
  totalSteps: number;
  signal?: string;
  acProven?: number;
  acTotal?: number;
  boundGeneration?: string;
  observedAt: string;
}

export function nativeSessionTaskProgress(
  task: NativeSessionTaskStatus,
): NativeSessionTaskProgress {
  return {
    completedSteps: task.steps.filter((step) => step.checked).length,
    totalSteps: task.steps.length,
    ...(task.signal ? { signal: task.signal } : {}),
    ...(task.criteria.length
      ? {
          acProven: task.criteria.filter((criterion) => criterion.verdict === 'proven').length,
          acTotal: task.criteria.length,
        }
      : {}),
    ...(task.boundGeneration ? { boundGeneration: task.boundGeneration } : {}),
    observedAt: task.observedAt,
  };
}

export function isNativeSessionTaskProgress(value: unknown): value is NativeSessionTaskProgress {
  if (!value || typeof value !== 'object') return false;
  const row: Record<string, unknown> = { ...value };
  const count = (key: string) => Number.isSafeInteger(row[key]) && Number(row[key]) >= 0;
  return (
    count('completedSteps') &&
    count('totalSteps') &&
    typeof row.observedAt === 'string' &&
    ['acProven', 'acTotal'].every((key) => row[key] === undefined || count(key)) &&
    ['signal', 'boundGeneration'].every(
      (key) => row[key] === undefined || typeof row[key] === 'string',
    )
  );
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const ATTACH_KEYS = new Set([
  'sessionId',
  'executionNodeId',
  'source',
  'checklist',
  'acceptanceCriteria',
]);

/** Every box starts unchecked: an attached checklist carries intent, never earlier results. */
export function uncheckedChecklist(markdown: string): Result<string> {
  if (new TextEncoder().encode(markdown).length > NATIVE_SESSION_TASK_CAPS.checklistBytes)
    return {
      ok: false,
      error: `checklist is larger than ${NATIVE_SESSION_TASK_CAPS.checklistBytes} bytes`,
    };
  const boxes = enumerateChecklistCheckboxes(markdown);
  if (boxes.length === 0)
    return { ok: false, error: 'checklist needs at least one "- [ ] step" line' };
  if (boxes.length > NATIVE_SESSION_TASK_CAPS.steps)
    return { ok: false, error: `checklist has more than ${NATIVE_SESSION_TASK_CAPS.steps} steps` };
  const lines = markdown.split('\n');
  for (const box of boxes)
    lines[box.lineIndex] = lines[box.lineIndex]!.replace(/- \[[xX]\]/, '- [ ]');
  return { ok: true, value: lines.join('\n') };
}

export function normalizeNativeSessionTaskAttach(
  value: unknown,
): Result<NativeSessionTaskAttachParams & { executionNodeId: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, error: 'Expected task attach parameters' };
  const input: Record<string, unknown> = { ...value };
  const unknown = Object.keys(input).find((key) => !ATTACH_KEYS.has(key));
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };
  const { sessionId, source, checklist } = input;
  const executionNodeId = input.executionNodeId ?? 'local';
  if (!isNativeSessionId(sessionId))
    return { ok: false, error: 'sessionId must be a lowercase session UUID' };
  if (typeof executionNodeId !== 'string' || !executionNodeId.trim())
    return { ok: false, error: 'executionNodeId must be a nonempty string' };
  if (typeof source !== 'string' || !source.trim() || /[\u0000-\u001f\u007f]/.test(source))
    return { ok: false, error: "source must be 'inline' or an installed skill path" };
  const criteria = normalizeCriteria(input.acceptanceCriteria);
  if (!criteria.ok) return criteria;
  let text: string | undefined;
  if (source === 'inline') {
    if (typeof checklist !== 'string')
      return { ok: false, error: 'an inline task needs a checklist' };
    const unchecked = uncheckedChecklist(checklist);
    if (!unchecked.ok) return unchecked;
    text = unchecked.value;
  } else if (checklist !== undefined)
    return { ok: false, error: 'checklist is only for an inline source' };
  return {
    ok: true,
    value: {
      sessionId,
      executionNodeId,
      source,
      ...(text !== undefined ? { checklist: text } : {}),
      ...(criteria.value.length ? { acceptanceCriteria: criteria.value } : {}),
    },
  };
}

function normalizeCriteria(value: unknown): Result<string[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > NATIVE_SESSION_TASK_CAPS.criteria)
    return {
      ok: false,
      error: `acceptanceCriteria must be a list of at most ${NATIVE_SESSION_TASK_CAPS.criteria}`,
    };
  const criteria: string[] = [];
  for (const item of value) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (!text || text.length > NATIVE_SESSION_TASK_CAPS.criterionChars || /[\r\n]/.test(text))
      return {
        ok: false,
        error: `each acceptance criterion is one line of at most ${NATIVE_SESSION_TASK_CAPS.criterionChars} characters`,
      };
    if (!criteria.includes(text)) criteria.push(text);
  }
  return { ok: true, value: criteria };
}
