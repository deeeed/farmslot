import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  type AcceptanceCriterionRef,
  type AcceptanceProofMode,
  type AcceptanceRegistration,
  type AcceptanceStatusLedger,
  isRecord,
  type RecipeClaimEvidence,
  type RecipeClaimLedger,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol';

/** Refusal matching `AcceptanceRefusal` in `@farmslot/agent-runtime/scripts/acceptance-ledger.cjs`. */
export class TaskAcceptanceRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskAcceptanceRefusal';
  }
}

/** Task-dir relative evidence path, refused when it escapes the dir or is missing. */
export function assertEvidencePath(taskDir: string, rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, '/').replace(/^\.\/+/u, '');
  if (!normalized || path.posix.isAbsolute(normalized) || path.isAbsolute(rawPath)) {
    throw new TaskAcceptanceRefusal(`evidence path must be relative to the task dir: ${rawPath}`);
  }
  if (normalized.split('/').some((segment) => segment === '..')) {
    throw new TaskAcceptanceRefusal(`evidence path must stay inside the task dir: ${rawPath}`);
  }
  if (!fs.existsSync(path.join(taskDir, normalized))) {
    throw new TaskAcceptanceRefusal(`evidence path does not exist: ${normalized}`);
  }
  return normalized;
}

export function isEnoentError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

export function taskRelativePath(realTask: string, file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const relative = path.relative(realTask, fs.realpathSync(file));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative.split(path.sep).join('/');
}

export function resolvePathIfExists(target: string): string {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    tail.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...tail);
}

export function parseCriterionRefs(items: readonly unknown[]): AcceptanceCriterionRef[] {
  const refs: AcceptanceCriterionRef[] = [];
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.text !== 'string') continue;
    const proofMode = parseProofMode(item.proofMode);
    refs.push({ id: item.id, text: item.text, ...(proofMode ? { proofMode } : {}) });
  }
  return refs;
}

function parseProofMode(value: unknown): AcceptanceProofMode | undefined {
  return value === 'visual' || value === 'state' || value === 'review' ? value : undefined;
}

export function isRecipeClaimEvidence(
  value: unknown,
): value is RecipeClaimEvidence & { recipeRunId?: string } {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.text === 'string' &&
    typeof value.verdict === 'string' &&
    Array.isArray(value.evidence) &&
    value.evidence.every((item) => typeof item === 'string') &&
    Array.isArray(value.recipeNodes) &&
    value.recipeNodes.every((item) => typeof item === 'string')
  );
}

export function summaryHasStopAfterNode(attemptDir: string): boolean {
  const summaryPath = path.join(attemptDir, 'summary.json');
  if (!fs.existsSync(summaryPath)) return false;
  const summary = readJsonValue(summaryPath);
  return isRecord(summary) && summary.stopAfterNode !== undefined;
}

export function isRecipeClaimLedger(value: unknown): value is RecipeClaimLedger {
  return (
    isRecord(value) &&
    value.schemaVersion === 2 &&
    typeof value.recipeRunId === 'string' &&
    Array.isArray(value.criteria) &&
    value.criteria.every(isRecipeClaimEvidence)
  );
}

export function parseClaimLedger(value: unknown): RecipeClaimLedger {
  if (!isRecipeClaimLedger(value)) {
    throw new TaskAcceptanceRefusal('Derived claims require schema 2.');
  }
  return value;
}

export function parseStoredLedger(value: unknown): AcceptanceStatusLedger | null {
  if (
    !isRecord(value) ||
    (value.schemaVersion !== 1 && value.schemaVersion !== 2) ||
    !Array.isArray(value.criteria)
  ) {
    return null;
  }
  return validateAcceptanceStatusLedger(value).length === 0 && isRecipeClaimLedger(value)
    ? value
    : null;
}

export function parseAcceptanceRegistration(value: unknown): AcceptanceRegistration | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.schemaVersion !== 1 ||
    typeof value.runId !== 'string' ||
    typeof value.revision !== 'number' ||
    !Array.isArray(value.original) ||
    !Array.isArray(value.derived) ||
    !Array.isArray(value.units)
  ) {
    return undefined;
  }
  const intake = isRecord(value.intake) ? value.intake : undefined;
  return {
    schemaVersion: 1,
    runId: value.runId,
    revision: value.revision,
    intake: {
      provider: 'github',
      repository: typeof intake?.repository === 'string' ? intake.repository : '',
      prNumber: typeof intake?.prNumber === 'number' ? intake.prNumber : 0,
      headSha: typeof intake?.headSha === 'string' ? intake.headSha : '',
      capturedAt: typeof intake?.capturedAt === 'string' ? intake.capturedAt : '',
    },
    original: value.original,
    derived: value.derived,
    units: value.units,
  };
}

export function isValidInheritedReference(
  reference: Record<string, unknown>,
  handoff: Record<string, unknown>,
): boolean {
  return (
    reference.schemaVersion === 1 &&
    reference.source === 'parent-run' &&
    handoff.flow === 'pr-complete' &&
    typeof reference.childRunId === 'string' &&
    Boolean(reference.childRunId) &&
    typeof reference.project === 'string' &&
    Boolean(reference.project) &&
    reference.childRunId === handoff.attemptId &&
    reference.project === handoff.project &&
    typeof reference.parentRunId === 'string' &&
    Boolean(reference.parentRunId) &&
    reference.parentRunId !== reference.childRunId &&
    typeof reference.headSha === 'string' &&
    /^[a-f0-9]{7,40}$/iu.test(reference.headSha) &&
    typeof reference.ledgerHash === 'string' &&
    /^[a-f0-9]{64}$/iu.test(reference.ledgerHash)
  );
}

export function readJsonValue(filePath: string): unknown {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return parsed;
}

export function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = readJsonValue(filePath);
  if (!isRecord(parsed)) throw new Error(`Expected JSON object in ${filePath}`);
  return parsed;
}

export function writeAtomicJson(destination: string, value: unknown, mode: number): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
