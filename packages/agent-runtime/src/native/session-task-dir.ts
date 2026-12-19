// Where a native chat's attached task lives, and the launch-time step that binds it (ADR-080 A4.1).
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ACCEPTANCE_STATUS_ARTIFACT, isNativeSessionId } from '@farmslot/protocol';
import { NATIVE_SESSION_TASK_ROOT } from '@farmslot/protocol/node/farm-paths';

/** Blocked for callers (`BLOCKED_NATIVE_SESSION_ENV_KEYS`); only the host sets it. */
export const SESSION_TASK_DIR_ENV = 'FARMSLOT_TASK_DIR';
const MARKER = 'session-task.json';
export const CHECKLIST = 'CHECKLIST.md';
export const SIGNAL = 'SIGNAL.json';
/** The files progress is read from. Others, such as logs under `artifacts/`, say nothing of it. */
export const SESSION_TASK_PROGRESS_FILES: ReadonlySet<string> = new Set([
  CHECKLIST,
  SIGNAL,
  ACCEPTANCE_STATUS_ARTIFACT,
]);

export interface SessionTaskMarker {
  version: 1;
  sessionId: string;
  source: string;
  /** Digest of the attached checklist and criteria; a repeated attach compares it. */
  digest: string;
  attachedAt: string;
  attachedGeneration: string;
  boundGeneration?: string;
}

export function sessionTaskDir(cwd: string, sessionId: string): string {
  if (!isNativeSessionId(sessionId)) throw new Error('Invalid native session id');
  return path.join(cwd, NATIVE_SESSION_TASK_ROOT, sessionId);
}

/** True only when every part below the workspace is a real directory, never a link out of it. */
export function isPlainDirectoryPath(cwd: string, target: string): boolean {
  let current = cwd;
  for (const part of path.relative(cwd, target).split(path.sep)) {
    current = path.join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info?.isDirectory()) return false;
  }
  return true;
}

export function readSessionTaskMarker(
  cwd: string,
  sessionId: string,
): SessionTaskMarker | undefined {
  const dir = sessionTaskDir(cwd, sessionId);
  if (!isPlainDirectoryPath(cwd, dir)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(dir, MARKER), 'utf8'));
  } catch (error) {
    // The workspace owns these files: one deleted or edited by hand reads as no attached task.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
  if (!value || typeof value !== 'object') return undefined;
  const marker = value as Partial<SessionTaskMarker>;
  const complete =
    marker.version === 1 &&
    marker.sessionId === sessionId &&
    [marker.source, marker.digest, marker.attachedAt, marker.attachedGeneration].every(
      (field) => typeof field === 'string',
    ) &&
    (marker.boundGeneration === undefined || typeof marker.boundGeneration === 'string');
  return complete ? (marker as SessionTaskMarker) : undefined;
}

export function writeSessionTaskMarker(dir: string, marker: SessionTaskMarker): void {
  const temp = path.join(dir, `.${MARKER}.${randomUUID()}`);
  try {
    writeFileSync(temp, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path.join(dir, MARKER));
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * The environment of a standalone chat about to start as `generation`. With an attached task the
 * runner gets its directory and the marker records the generation that has it. Without one, a
 * value inherited from the host's own launcher is dropped, so a chat never marks a run's checklist.
 */
export function bindSessionTask(
  environment: NodeJS.ProcessEnv,
  session: { id: string; cwd: string; generation: string },
): NodeJS.ProcessEnv {
  const { [SESSION_TASK_DIR_ENV]: _inherited, ...rest } = environment;
  try {
    const marker = readSessionTaskMarker(session.cwd, session.id);
    if (!marker) return rest;
    const dir = sessionTaskDir(session.cwd, session.id);
    writeSessionTaskMarker(dir, { ...marker, boundGeneration: session.generation });
    return { ...rest, [SESSION_TASK_DIR_ENV]: dir };
  } catch (error) {
    // An unreadable or read-only task directory must not stop the chat. The marker then keeps its
    // old generation, so clients go on showing the task as not bound.
    console.warn(`[session-task] ${session.id} starts without its task: ${String(error)}`);
    return rest;
  }
}
