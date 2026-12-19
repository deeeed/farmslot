// ADR-080 A4.1: materializes and reads the Task layer of a native chat, on its execution node.
// No terminal contract, completion gate or publish: `mark` records steps and the recipe engine
// stays the only verdict writer.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  enumerateChecklistCheckboxes,
  NATIVE_SESSION_TASK_CAPS,
  type NativeSessionInfo,
  type NativeSessionTaskAttachResult,
  type NativeSessionTaskStatus,
  normalizeNativeSessionTaskAttach,
  uncheckedChecklist,
} from '@farmslot/protocol';
import { NATIVE_SESSION_TASK_ROOT } from '@farmslot/protocol/node/farm-paths';

import { buildMarkShim, defaultMarkCommand, MARK_SHIM, TASK_DOCUMENT } from '../task-init/write.js';

import { NativeSessionMethodError } from './method-error.js';
import {
  CHECKLIST,
  isPlainDirectoryPath,
  readSessionTaskMarker,
  sessionTaskDir,
  type SessionTaskMarker,
  SIGNAL,
  writeSessionTaskMarker,
} from './session-task-dir.js';
import { installedSkillRoots } from './skill-discovery.js';
import { git } from './workspace.js';

const require = createRequire(import.meta.url);
const { acceptanceStatusList } = require('../../scripts/acceptance-ledger.cjs') as {
  acceptanceStatusList: (
    taskDir: string,
  ) => Array<{ id: string; text: string; verdict: string | null }>;
};

/** Checked in this order inside a skill; the first one with steps is the task. */
const SKILL_CHECKLISTS = [CHECKLIST, TASK_DOCUMENT, 'SKILL.md'];
const EXCLUDE_LINE = `**/${NATIVE_SESSION_TASK_ROOT}/`;

type TaskSession = Pick<NativeSessionInfo, 'id' | 'cwd' | 'generation' | 'workerManaged'>;

function refuse(message: string): never {
  throw new NativeSessionMethodError('INVALID_PARAMS', message);
}

const missing = (error: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/** The checklist of a skill directly inside an installed skill root, never of another path. */
async function skillChecklist(cwd: string, source: string): Promise<string> {
  const resolved = path.resolve(cwd, source);
  const dir = path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
  const installed =
    installedSkillRoots(cwd).includes(path.dirname(dir)) &&
    (await readOptional(path.join(dir, 'SKILL.md'))) !== undefined;
  if (!installed) refuse(`${source} is not a skill installed on this node`);
  for (const name of SKILL_CHECKLISTS) {
    const file = path.join(dir, name);
    const info = await stat(file).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!info?.isFile() || info.size > NATIVE_SESSION_TASK_CAPS.checklistBytes) continue;
    const unchecked = uncheckedChecklist(await readFile(file, 'utf8'));
    if (unchecked.ok) return unchecked.value;
  }
  return refuse(`${source} has no checklist of "- [ ] step" lines`);
}

function taskDocument(source: string, criteria: readonly string[]): string {
  return [
    '# Chat task',
    '',
    `Attached to this chat from ${source === 'inline' ? 'an inline checklist' : source}.`,
    '',
    `Follow \`${CHECKLIST}\` in order. Run \`"$FARMSLOT_TASK_DIR/${MARK_SHIM}" start\` once, then \`"$FARMSLOT_TASK_DIR/${MARK_SHIM}" <n>\` after each step. Use \`blocked --reason "..."\` if you cannot go on.`,
    '',
    'This task has no completion gate and publishes nothing: every step marked is the end of it.',
    ...(criteria.length
      ? ['', '## Acceptance criteria', '', ...criteria.map((text) => `- ${text}`)]
      : []),
    '',
  ].join('\n');
}

/** Keeps the task out of `git status`. The pattern matches at any depth: cwd may be a subfolder. */
async function excludeFromGit(cwd: string): Promise<void> {
  let located: string;
  try {
    located = await git(cwd, ['rev-parse', '--git-path', 'info/exclude']);
  } catch (error) {
    // A workspace that is not a git checkout has nothing to exclude.
    if (/not a git repository/i.test(String(error))) return;
    throw error;
  }
  const file = path.resolve(cwd, located.trim());
  const current = (await readOptional(file)) ?? '';
  if (current.split('\n').includes(EXCLUDE_LINE)) return;
  await mkdir(path.dirname(file), { recursive: true });
  const info = await lstat(file).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  const parent = await lstat(path.dirname(file));
  if (!parent.isDirectory() || (info && !info.isFile()))
    refuse(`${file} is a link to a shared file; add the line ${EXCLUDE_LINE} there yourself first`);
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  await writeFile(file, `${separator}${EXCLUDE_LINE}\n`, { flag: 'a' });
}

function signalStatus(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    const signal: unknown = JSON.parse(text);
    const status = signal && typeof signal === 'object' ? Reflect.get(signal, 'status') : undefined;
    return typeof status === 'string' ? status.slice(0, 40) : undefined;
  } catch (error) {
    // `mark` writes this file whole; one edited by hand carries no readable signal.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** The attached task as its files show it now, or undefined when the session has none. */
export async function readSessionTask(
  cwd: string,
  sessionId: string,
): Promise<NativeSessionTaskStatus | undefined> {
  const root = await realpath(cwd);
  const marker = readSessionTaskMarker(root, sessionId);
  if (!marker) return undefined;
  const dir = sessionTaskDir(root, sessionId);
  const [checklist, signal] = await Promise.all([
    readOptional(path.join(dir, CHECKLIST)),
    readOptional(path.join(dir, SIGNAL)),
  ]);
  const status = signalStatus(signal);
  return {
    source: marker.source,
    attachedAt: marker.attachedAt,
    attachedGeneration: marker.attachedGeneration,
    ...(marker.boundGeneration ? { boundGeneration: marker.boundGeneration } : {}),
    ...(status ? { signal: status } : {}),
    steps: enumerateChecklistCheckboxes(checklist ?? '').map((box) => ({
      step: box.stepNumber,
      text: box.rawLabel,
      checked: box.checked,
    })),
    criteria: acceptanceStatusList(dir).map(({ id, text, verdict }) => ({ id, text, verdict })),
    observedAt: new Date().toISOString(),
  };
}

async function writeTask(
  dir: string,
  checklist: string,
  criteria: readonly string[],
  marker: SessionTaskMarker,
): Promise<void> {
  const temp = `${dir}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.join(temp, 'inputs'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(temp, 'artifacts'));
    await writeFile(path.join(temp, CHECKLIST), checklist);
    await writeFile(path.join(temp, TASK_DOCUMENT), taskDocument(marker.source, criteria));
    const mark = path.join(temp, MARK_SHIM);
    await writeFile(mark, buildMarkShim(defaultMarkCommand(), true));
    await chmod(mark, 0o755);
    if (criteria.length)
      await writeFile(
        path.join(temp, 'inputs/handoff.json'),
        `${JSON.stringify({ schemaVersion: 1, surface: 'native-chat', flow: 'chat', task: { title: 'Chat task', acceptanceCriteria: criteria } }, null, 2)}\n`,
      );
    writeSessionTaskMarker(temp, marker);
    await rename(temp, dir);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/**
 * Attaches a checklist to a standalone chat. Repeating the same attach returns the task as it
 * stands; a different one is refused, so recorded steps are never replaced.
 */
export async function attachSessionTask(
  session: TaskSession,
  params: unknown,
): Promise<NativeSessionTaskAttachResult['task']> {
  if (session.workerManaged) refuse('A run worker already has its own task');
  const parsed = normalizeNativeSessionTaskAttach(params);
  if (!parsed.ok) refuse(parsed.error);
  const { source, acceptanceCriteria: criteria = [] } = parsed.value;
  const cwd = await realpath(session.cwd);
  const checklist = parsed.value.checklist ?? (await skillChecklist(cwd, source));
  const digest = createHash('sha256')
    .update(JSON.stringify({ source, checklist, criteria }))
    .digest('hex');
  const dir = sessionTaskDir(cwd, session.id);
  if (!readSessionTaskMarker(cwd, session.id)) {
    // Parent first: a link there would send the next mkdir outside the workspace.
    for (const part of [path.dirname(NATIVE_SESSION_TASK_ROOT), NATIVE_SESSION_TASK_ROOT]) {
      await mkdir(path.join(cwd, part), { recursive: true });
      if (!isPlainDirectoryPath(cwd, path.join(cwd, part)))
        refuse(`${part} in this workspace is a link; a task is only written inside the workspace`);
    }
    await excludeFromGit(cwd);
    try {
      await writeTask(dir, checklist, criteria, {
        version: 1,
        sessionId: session.id,
        source,
        digest,
        attachedAt: new Date().toISOString(),
        attachedGeneration: session.generation,
      });
    } catch (error) {
      // Another attach of this session won the rename; the digest check below decides.
      if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
    }
  }
  const marker = readSessionTaskMarker(cwd, session.id);
  if (!marker) refuse(`${dir} exists but is not a chat task; move it away and attach again`);
  if (marker.digest !== digest)
    refuse(`This chat already has a task from ${marker.source}; remove ${dir} to replace it`);
  return (await readSessionTask(cwd, session.id))!;
}
