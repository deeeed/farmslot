import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { EnvRecord } from './profile.js';

export const MAX_TASK_ANCHOR_BYTES = 2000;
export const TASK_DIR_FLAG_NAME = 'farmslot-task-dir' as const;
export const TASKS_ROOT_FLAG_NAME = 'farmslot-tasks-root' as const;
export const TASK_DIR_SEARCH_DEPTH = 3;
export const DEFAULT_TASK_ROOT_CANDIDATES = ['.task', 'temp/tasks', '.farmslot/tasks'] as const;

const TASK_DIR_MARKER_FILES = [
  'TASK.md',
  'CHECKLIST.md',
  'progress.json',
  'SIGNAL.json',
  'checklist-target.json',
] as const;

const RESERVED_TASK_INTERNAL_SUBDIRS = new Set(['artifacts', 'inputs', 'assets', 'subtasks']);

const PROJECT_CONFIG_CANDIDATES = [path.join('.farmslot', 'project.json'), 'project.json'] as const;

const CHECKLIST_SKIP_SECTIONS =
  /^\**\s*(acceptance criteria|description|task|affected area|screenshots|comments|root cause|rules|recipe acs|pre-merge)/i;

export type TaskDirSource =
  | 'command-task-dir'
  | 'flag-task-dir'
  | 'env-task-dir'
  | 'env-generic-task-dir'
  | 'env-task-file'
  | 'flag-tasks-root'
  | 'env-tasks-root'
  | 'project-config-task-dir'
  | 'cwd-dot-task'
  | 'cwd-temp-tasks'
  | 'cwd-discovered';

export type TaskDirResolutionMode = 'direct' | 'discovered';

export interface ResolvedTaskDir {
  taskDir: string;
  source: TaskDirSource;
  resolutionMode: TaskDirResolutionMode;
}

export interface ResolveTaskDirOptions {
  /** Runtime session override set via `/farmslot-task path <dir>`. */
  commandTaskDir?: string | null;
  /** CLI flag override set via `--farmslot-task-dir <dir>`. */
  flagTaskDir?: string | null;
  /** CLI flag override set via `--farmslot-tasks-root <dirs>`. */
  flagTasksRoot?: string | null;
  /**
   * When explicitly `false`, only exact, direct operator-explicit task dirs
   * (`command-task-dir`, `flag-task-dir`, `FARMSLOT_TASK_DIR`, `FARMSLOT_TASK_FILE`
   * with direct marker files) are returned. Walking any tasks root, generic `TASK_DIR`,
   * `FARMSLOT_TASKS_ROOT` / `--farmslot-tasks-root`, `project.json`, and default
   * candidate roots require a trusted checkout.
   * Defaults to `true` for direct programmatic inspection.
   */
  projectTrusted?: boolean;
}

export interface DiscoveredTaskDir {
  dir: string;
  /** Latest modification of SIGNAL.json, or null when the task never signalled. */
  signalMtimeMs: number | null;
  /** Latest modification of CHECKLIST.md, TASK.md, progress.json, or checklist-target.json. */
  markerMtimeMs: number | null;
  /** Latest modification across all recognized task marker files. */
  latestMtimeMs: number;
}

export interface ChecklistStep {
  number: number;
  checked: boolean;
  phase: string | null;
  label: string;
}

export interface TaskSignalSummary {
  file: string;
  status: string | null;
  phase: string | null;
  step: number | string | null;
  reason: string | null;
  role: string | null;
  timestamp: string | null;
}

export interface TaskProgressSummary {
  status: string | null;
  phase: string | null;
  step: number | string | null;
  completedSteps: number | null;
  totalSteps: number | null;
  summary: string | null;
}

export interface TaskWorkspaceSnapshot {
  taskDir: string;
  taskDirSource: TaskDirSource;
  taskDirResolutionMode: TaskDirResolutionMode;
  title: string | null;
  taskHeaderLines: string[];
  checklistFile: string | null;
  checklistError: string | null;
  totalSteps: number;
  completedSteps: number;
  activePhase: string | null;
  activeStep: {
    number: number | null;
    label: string;
    phase: string | null;
  } | null;
  remainingSteps: Array<{ number: number; label: string }>;
  progress: TaskProgressSummary | null;
  signal: TaskSignalSummary | null;
  markPath: string | null;
  markInvocationHint: string;
}

/**
 * Returns true for Farmslot-specific operator override sources that can bypass
 * project trust when resolving an exact direct task directory (`resolutionMode === 'direct'`).
 * Always prefer `isTrustedTaskDirResolution` when gating untrusted checkouts.
 */
export function isOperatorExplicitTaskSource(source: TaskDirSource): boolean {
  return (
    source === 'command-task-dir' ||
    source === 'flag-task-dir' ||
    source === 'env-task-dir' ||
    source === 'env-task-file'
  );
}

/**
 * Enforces the project-trust boundary for a resolved task workspace.
 * Only an exact direct task directory explicitly named by the operator
 * (`command-task-dir`, `flag-task-dir`, `FARMSLOT_TASK_DIR`, or `FARMSLOT_TASK_FILE`
 * with `resolutionMode === 'direct'`) may bypass `ctx.isProjectTrusted()`.
 * Walking any tasks root (`resolutionMode === 'discovered'`), generic `TASK_DIR`,
 * `FARMSLOT_TASKS_ROOT` / `--farmslot-tasks-root`, `project.json`, or default
 * workspace candidates always require `projectTrusted === true`.
 */
export function isTrustedTaskDirResolution(
  resolved: Pick<ResolvedTaskDir, 'source' | 'resolutionMode'>,
  projectTrusted: boolean,
): boolean {
  if (projectTrusted) return true;
  return resolved.resolutionMode === 'direct' && isOperatorExplicitTaskSource(resolved.source);
}

function resolveHomeDir(env?: EnvRecord): string {
  const envHome = env?.HOME?.trim() || env?.USERPROFILE?.trim();
  return envHome || os.homedir();
}

export function expandTildePath(rawPath: string, env?: EnvRecord): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') {
    return resolveHomeDir(env);
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(resolveHomeDir(env), trimmed.slice(2));
  }
  return trimmed;
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function fileMtimeMs(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function newestMtime(...values: Array<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length > 0 ? Math.max(...known) : null;
}

function inspectCandidateMtimes(dir: string): DiscoveredTaskDir | null {
  const signalMtimeMs = fileMtimeMs(path.join(dir, 'SIGNAL.json'));
  const markerMtimeMs = newestMtime(
    fileMtimeMs(path.join(dir, 'CHECKLIST.md')),
    fileMtimeMs(path.join(dir, 'TASK.md')),
    fileMtimeMs(path.join(dir, 'progress.json')),
    fileMtimeMs(path.join(dir, 'checklist-target.json')),
  );
  const latestMtimeMs = newestMtime(signalMtimeMs, markerMtimeMs);
  if (latestMtimeMs === null) return null;
  return {
    dir,
    signalMtimeMs,
    markerMtimeMs,
    latestMtimeMs,
  };
}

function hasTaskWorkspaceMarkers(dir: string): boolean {
  return TASK_DIR_MARKER_FILES.some((name) => isExistingFile(path.join(dir, name)));
}

function compareDiscoveredTaskDirs(left: DiscoveredTaskDir, right: DiscoveredTaskDir): number {
  if (right.latestMtimeMs !== left.latestMtimeMs) {
    return right.latestMtimeMs - left.latestMtimeMs;
  }
  const leftHasSignal = left.signalMtimeMs !== null ? 1 : 0;
  const rightHasSignal = right.signalMtimeMs !== null ? 1 : 0;
  if (rightHasSignal !== leftHasSignal) {
    return rightHasSignal - leftHasSignal;
  }
  if (left.dir === right.dir) return 0;
  return left.dir < right.dir ? -1 : 1;
}

interface DiscoverTaskDirsInternalOptions {
  skipTopLevelNames?: ReadonlySet<string>;
}

/**
 * Walks up to `TASK_DIR_SEARCH_DEPTH` (3) levels under `tasksRoot` looking for task
 * directories containing recognized task marker files. Matches `@farmslot/agent-runtime`'s
 * `discoverTaskDirs`: symlinked directory entries are never followed, and descent stops
 * as soon as a directory qualifies as a task dir (so `<task>/artifacts/` mirrors are
 * never mistaken for separate tasks).
 */
export function discoverTaskDirs(
  tasksRoot: string,
  internalOptions?: DiscoverTaskDirsInternalOptions,
): DiscoveredTaskDir[] {
  const found: DiscoveredTaskDir[] = [];
  if (!isExistingDirectory(tasksRoot)) return found;

  const skipTopLevel = internalOptions?.skipTopLevelNames;
  const visit = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (depth === 1 && skipTopLevel?.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      const candidate = inspectCandidateMtimes(child);
      if (candidate) {
        found.push(candidate);
      } else if (depth < TASK_DIR_SEARCH_DEPTH) {
        visit(child, depth + 1);
      }
    }
  };

  visit(tasksRoot, 1);
  return found;
}

/**
 * Picks the freshest task directory under `tasksRoot` by newest marker mtime
 * (`SIGNAL.json` / `CHECKLIST.md` / `TASK.md` / `progress.json` / `checklist-target.json`),
 * tie-breaking on having a `SIGNAL.json`, then deterministic code-point path order.
 */
export function latestTaskDir(tasksRoot: string): string | undefined {
  const ranked = discoverTaskDirs(tasksRoot).sort(compareDiscoveredTaskDirs);
  return ranked[0]?.dir;
}

/**
 * Collects both direct markers on `rootDir` (if present) AND nested depth-<=3 task dirs
 * under `rootDir` so a stray marker file in a tasks root (such as `temp/tasks/progress.json`)
 * never hides fresher nested tasks. When `rootDir` itself has direct markers, reserved
 * task-internal subdirectories (`artifacts`, `inputs`, `assets`, `subtasks`) are skipped at
 * depth 1 so a flat task's own mirrors are never mistaken for nested tasks.
 */
function collectCandidatesFromRoot(rootDir: string): DiscoveredTaskDir[] {
  if (!isExistingDirectory(rootDir)) return [];
  const candidates: DiscoveredTaskDir[] = [];
  const direct = inspectCandidateMtimes(rootDir);
  if (direct) {
    candidates.push(direct);
  }
  const nested = discoverTaskDirs(
    rootDir,
    direct ? { skipTopLevelNames: RESERVED_TASK_INTERNAL_SUBDIRS } : undefined,
  );
  candidates.push(...nested);
  return candidates;
}

function resolveBestFromSingleRoot(rootDir: string): string | null {
  const candidates = collectCandidatesFromRoot(rootDir);
  if (candidates.length === 0) return null;
  candidates.sort(compareDiscoveredTaskDirs);
  return candidates[0].dir;
}

function resolveExplicitDirOrWalkRoot(
  resolvedDir: string,
  source: 'command-task-dir' | 'flag-task-dir' | 'env-task-dir',
  allowRootWalk: boolean,
): ResolvedTaskDir | null {
  if (!isExistingDirectory(resolvedDir)) return null;
  if (inspectCandidateMtimes(resolvedDir)) {
    return { taskDir: resolvedDir, source, resolutionMode: 'direct' };
  }
  if (!allowRootWalk) {
    return null;
  }
  const walked = latestTaskDir(resolvedDir);
  return walked ? { taskDir: walked, source, resolutionMode: 'discovered' } : null;
}

function parseTaskRootsList(cwd: string, raw: string, env?: EnvRecord): string[] {
  const delimiterSegments = raw
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  const resolvedRoots: string[] = [];
  const seen = new Set<string>();
  const pushRoot = (rawEntry: string): void => {
    const expanded = expandTildePath(rawEntry, env);
    if (!expanded) return;
    const resolved = path.resolve(cwd, expanded);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    resolvedRoots.push(resolved);
  };

  for (const segment of delimiterSegments) {
    if (segment.includes(',')) {
      const literalResolved = path.resolve(cwd, expandTildePath(segment, env));
      if (isExistingDirectory(literalResolved)) {
        pushRoot(segment);
        continue;
      }
      for (const piece of segment.split(',')) {
        const trimmedPiece = piece.trim();
        if (trimmedPiece) pushRoot(trimmedPiece);
      }
      continue;
    }
    pushRoot(segment);
  }

  return resolvedRoots;
}

function resolveBestFromRoots(cwd: string, rawRoots: string, env?: EnvRecord): string | null {
  const roots = parseTaskRootsList(cwd, rawRoots, env);
  if (roots.length === 0) return null;

  const seenDirs = new Set<string>();
  const candidates: DiscoveredTaskDir[] = [];
  for (const resolvedRoot of roots) {
    for (const candidate of collectCandidatesFromRoot(resolvedRoot)) {
      if (seenDirs.has(candidate.dir)) continue;
      seenDirs.add(candidate.dir);
      candidates.push(candidate);
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareDiscoveredTaskDirs);
  return candidates[0].dir;
}

function isContainedNonSymlinkDirectory(cwd: string, rawRelativePath: string): string | null {
  const trimmed = rawRelativePath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return null;
  if (trimmed.split(/[\\/]/).includes('..')) return null;

  const resolved = path.resolve(cwd, trimmed);
  const rel = path.relative(cwd, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }

  let current = cwd;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }

  try {
    const cwdReal = fs.realpathSync(cwd);
    const resolvedReal = fs.realpathSync(resolved);
    const realRel = path.relative(cwdReal, resolvedReal);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return null;
    }
  } catch {
    return null;
  }

  return resolved;
}

function isContainedNonSymlinkFile(cwd: string, rawRelativePath: string): string | null {
  const trimmed = rawRelativePath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return null;
  if (trimmed.split(/[\\/]/).includes('..')) return null;

  const resolved = path.resolve(cwd, trimmed);
  const rel = path.relative(cwd, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }

  const segments = rel.split(path.sep).filter(Boolean);
  let current = cwd;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return null;
      const isLast = i === segments.length - 1;
      if (isLast ? !stat.isFile() : !stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }

  try {
    const cwdReal = fs.realpathSync(cwd);
    const resolvedReal = fs.realpathSync(resolved);
    const realRel = path.relative(cwdReal, resolvedReal);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return null;
    }
  } catch {
    return null;
  }

  return resolved;
}

function resolveProjectConfigTaskRoot(cwd: string): string | null {
  for (const relativeConfigPath of PROJECT_CONFIG_CANDIDATES) {
    const configPath = isContainedNonSymlinkFile(cwd, relativeConfigPath);
    if (!configPath) continue;
    const parsed = safeReadJsonObject(configPath);
    if (!parsed) continue;
    const rawTaskDir = readOptionalString(parsed, ['task_dir', 'taskDir']);
    if (!rawTaskDir) continue;
    return isContainedNonSymlinkDirectory(cwd, rawTaskDir);
  }
  return null;
}

function defaultRootSource(
  relativeRoot: (typeof DEFAULT_TASK_ROOT_CANDIDATES)[number],
): TaskDirSource {
  if (relativeRoot === '.task') return 'cwd-dot-task';
  if (relativeRoot === 'temp/tasks') return 'cwd-temp-tasks';
  return 'cwd-discovered';
}

export function resolveTaskDir(
  cwd: string,
  env: EnvRecord = process.env,
  options: ResolveTaskDirOptions = {},
): ResolvedTaskDir | null {
  const allowDiscovery = options.projectTrusted !== false;

  // Tier 1: Explicit Farmslot operator overrides. Direct exact task dirs bypass project trust;
  // walking a tasks root with no direct markers requires a trusted checkout.
  const commandTaskDir = options.commandTaskDir?.trim();
  if (commandTaskDir) {
    return resolveExplicitDirOrWalkRoot(
      path.resolve(cwd, expandTildePath(commandTaskDir, env)),
      'command-task-dir',
      allowDiscovery,
    );
  }

  const flagTaskDir = options.flagTaskDir?.trim();
  if (flagTaskDir) {
    return resolveExplicitDirOrWalkRoot(
      path.resolve(cwd, expandTildePath(flagTaskDir, env)),
      'flag-task-dir',
      allowDiscovery,
    );
  }

  const envFarmslotTaskDir = env.FARMSLOT_TASK_DIR?.trim();
  if (envFarmslotTaskDir) {
    return resolveExplicitDirOrWalkRoot(
      path.resolve(cwd, expandTildePath(envFarmslotTaskDir, env)),
      'env-task-dir',
      allowDiscovery,
    );
  }

  // Generic TASK_DIR (often set by Make/CI/other tools): direct markers only (never walk),
  // never bypasses project trust, and falls through cleanly when not a valid task dir.
  const envTaskDir = env.TASK_DIR?.trim();
  if (envTaskDir && allowDiscovery) {
    const resolved = path.resolve(cwd, expandTildePath(envTaskDir, env));
    if (isExistingDirectory(resolved) && hasTaskWorkspaceMarkers(resolved)) {
      return { taskDir: resolved, source: 'env-generic-task-dir', resolutionMode: 'direct' };
    }
  }

  const envTaskFile = env.FARMSLOT_TASK_FILE?.trim();
  if (envTaskFile) {
    const resolved = path.dirname(path.resolve(cwd, expandTildePath(envTaskFile, env)));
    if (isExistingDirectory(resolved) && hasTaskWorkspaceMarkers(resolved)) {
      return { taskDir: resolved, source: 'env-task-file', resolutionMode: 'direct' };
    }
    return null;
  }

  // All root-walking and workspace-discovered tiers require a trusted checkout.
  if (!allowDiscovery) {
    return null;
  }

  // Tier 2a: Configured tasks root(s) via flag or env.
  const flagTasksRoot = options.flagTasksRoot?.trim();
  if (flagTasksRoot) {
    const taskDir = resolveBestFromRoots(cwd, flagTasksRoot, env);
    return taskDir ? { taskDir, source: 'flag-tasks-root', resolutionMode: 'discovered' } : null;
  }

  const envTasksRoot = env.FARMSLOT_TASKS_ROOT?.trim();
  if (envTasksRoot) {
    const taskDir = resolveBestFromRoots(cwd, envTasksRoot, env);
    return taskDir ? { taskDir, source: 'env-tasks-root', resolutionMode: 'discovered' } : null;
  }

  // Tier 2b: Trusted project config discovery (.farmslot/project.json, project.json).
  const projectConfigRoot = resolveProjectConfigTaskRoot(cwd);
  if (projectConfigRoot) {
    const taskDir = resolveBestFromSingleRoot(projectConfigRoot);
    if (taskDir) {
      return { taskDir, source: 'project-config-task-dir', resolutionMode: 'discovered' };
    }
  }

  // Tier 3: Trusted default candidate roots ranked identically to agent-runtime discover.ts.
  // Top-level `.task` preserves symlink support for managed checkouts; nested walking stays
  // strictly non-symlink via `discoverTaskDirs`, and `temp/tasks` / `.farmslot/tasks` remain
  // non-symlink contained roots.
  const seenDirs = new Set<string>();
  const defaultCandidates: Array<DiscoveredTaskDir & { source: TaskDirSource }> = [];
  for (const relativeRoot of DEFAULT_TASK_ROOT_CANDIDATES) {
    let candidateRoot: string | null;
    if (relativeRoot === '.task') {
      const dotTask = path.resolve(cwd, '.task');
      candidateRoot = isExistingDirectory(dotTask) ? dotTask : null;
    } else {
      candidateRoot = isContainedNonSymlinkDirectory(cwd, relativeRoot);
    }
    if (!candidateRoot) continue;
    const source = defaultRootSource(relativeRoot);
    for (const candidate of collectCandidatesFromRoot(candidateRoot)) {
      if (seenDirs.has(candidate.dir)) continue;
      seenDirs.add(candidate.dir);
      defaultCandidates.push({ ...candidate, source });
    }
  }

  if (defaultCandidates.length > 0) {
    defaultCandidates.sort(compareDiscoveredTaskDirs);
    const winner = defaultCandidates[0];
    return { taskDir: winner.dir, source: winner.source, resolutionMode: 'discovered' };
  }

  return null;
}

function safeReadUtf8(filePath: string, maxBytes = 256 * 1024): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8');
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function safeReadJsonObject(filePath: string): Record<string, unknown> | null {
  const raw = safeReadUtf8(filePath);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function readOptionalString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function readOptionalNumber(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

function readOptionalStepToken(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function safeTaskLocalPath(taskDir: string, rawFileName: string | null): string | null {
  if (!rawFileName) return null;
  const trimmed = rawFileName.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return null;
  const resolved = path.resolve(taskDir, trimmed);
  const relative = path.relative(taskDir, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  return resolved;
}

/**
 * Mirrors `@farmslot/agent-runtime`'s `signalFileForChecklist`:
 * `TASK.md` / `CHECKLIST.md` map to `SIGNAL.json`, while role checklists like
 * `REVIEW.md` map to `REVIEW-SIGNAL.json`.
 */
export function signalFileForChecklist(checklistBasename: string): string {
  if (checklistBasename === 'TASK.md' || checklistBasename === 'CHECKLIST.md') {
    return 'SIGNAL.json';
  }
  const base = checklistBasename.replace(/\.md$/i, '');
  return `${base}-SIGNAL.json`;
}

function cleanStepLabel(rawLabel: string): string {
  return rawLabel
    .replace(/^\*{0,2}\d+[a-z]?[.)]\s*/i, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Enumerates markdown checklist steps using the same skip-section, `<details>`,
 * and fenced-code rules as `@farmslot/agent-runtime`.
 */
export function parseChecklistMarkdown(markdown: string): ChecklistStep[] {
  const steps: ChecklistStep[] = [];
  const lines = markdown.split(/\r?\n/);
  let inCodeBlock = false;
  let inDetails = 0;
  let inSkippedSection = false;
  let phase: string | null = null;
  let stepNumber = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    if (trimmed.startsWith('<details')) {
      const opens = (trimmed.match(/<details\b/g) ?? []).length;
      const closes = (trimmed.match(/<\/details/g) ?? []).length;
      inDetails = Math.max(0, inDetails + opens - closes);
      continue;
    }
    if (trimmed.startsWith('</details')) {
      inDetails = Math.max(0, inDetails - 1);
      continue;
    }
    if (inDetails > 0) continue;

    if (/^#{2,}\s+[^#]/.test(trimmed)) {
      const heading = trimmed.replace(/^#{2,}\s+/, '').trim();
      if (CHECKLIST_SKIP_SECTIONS.test(heading)) {
        inSkippedSection = true;
        continue;
      }
      inSkippedSection = false;
      phase = heading;
      continue;
    }
    if (inSkippedSection) continue;

    const match = trimmed.match(/^- \[( |x|X)\]\s*(.*)$/);
    if (!match) continue;
    stepNumber += 1;
    steps.push({
      number: stepNumber,
      checked: match[1].toLowerCase() === 'x',
      phase,
      label: cleanStepLabel(match[2]),
    });
  }

  return steps;
}

function extractTaskHeader(taskMarkdown: string): { title: string | null; headerLines: string[] } {
  const lines = taskMarkdown.split(/\r?\n/);
  let title: string | null = null;
  const headerLines: string[] = [];
  let inCodeBlock = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    if (!trimmed) {
      if (title && headerLines.length >= 4) break;
      continue;
    }
    if (!title && /^#\s+/.test(trimmed)) {
      title = trimmed.replace(/^#\s+/, '').trim();
      continue;
    }
    if (/^##\s+/.test(trimmed) && (title || headerLines.length > 0)) {
      break;
    }
    if (!title) {
      title = trimmed;
      continue;
    }
    headerLines.push(trimmed);
    if (headerLines.length >= 6) break;
  }

  return { title, headerLines };
}

function readProgressJson(taskDir: string): {
  progress: TaskProgressSummary | null;
  titleFallback: string | null;
} {
  const parsed = safeReadJsonObject(path.join(taskDir, 'progress.json'));
  if (!parsed) return { progress: null, titleFallback: null };

  const progress: TaskProgressSummary = {
    status: readOptionalString(parsed, ['status', 'state']),
    phase: readOptionalString(parsed, ['activePhase', 'phase', 'currentPhase']),
    step: readOptionalStepToken(parsed, ['activeStep', 'currentStep', 'step']),
    completedSteps: readOptionalNumber(parsed, ['completedSteps', 'doneSteps', 'completed']),
    totalSteps: readOptionalNumber(parsed, ['totalSteps', 'total']),
    summary: readOptionalString(parsed, ['summary', 'note', 'currentTask']),
  };

  const titleFallback = readOptionalString(parsed, ['title', 'ticket', 'task']);
  const hasAnyField =
    progress.status !== null ||
    progress.phase !== null ||
    progress.step !== null ||
    progress.completedSteps !== null ||
    progress.totalSteps !== null ||
    progress.summary !== null;

  return { progress: hasAnyField ? progress : null, titleFallback };
}

function readSignalSummary(
  taskDir: string,
  signalFileName: string | null,
): TaskSignalSummary | null {
  const signalPath = safeTaskLocalPath(taskDir, signalFileName);
  if (!signalPath) return null;
  const parsed = safeReadJsonObject(signalPath);
  if (!parsed) return null;

  return {
    file: path.basename(signalPath),
    status: readOptionalString(parsed, ['status', 'verdict']),
    phase: readOptionalString(parsed, ['phase']),
    step: readOptionalStepToken(parsed, ['step', 'lastStep', 'currentStep']),
    reason: readOptionalString(parsed, ['reason', 'message', 'blocker']),
    role: readOptionalString(parsed, ['role']),
    timestamp: readOptionalString(parsed, ['timestamp', 'updatedAt']),
  };
}

interface ResolvedChecklistAndSignal {
  checklistFile: string | null;
  steps: ChecklistStep[];
  signalFileName: string | null;
  error: string | null;
}

function resolveChecklistAndSignal(taskDir: string): ResolvedChecklistAndSignal {
  const manifestPath = path.join(taskDir, 'checklist-target.json');
  const manifestExists = fs.existsSync(manifestPath);

  if (manifestExists) {
    const targetManifest = safeReadJsonObject(manifestPath);
    if (!targetManifest) {
      return {
        checklistFile: null,
        steps: [],
        signalFileName: null,
        error: 'checklist-target.json exists but could not be parsed as a JSON object.',
      };
    }

    const rawChecklist = readOptionalString(targetManifest, ['checklist']);
    const rawSignal = readOptionalString(targetManifest, ['signal']);
    const resolvedChecklistPath = safeTaskLocalPath(taskDir, rawChecklist);
    if (rawChecklist && !resolvedChecklistPath) {
      return {
        checklistFile: null,
        steps: [],
        signalFileName: null,
        error: `checklist-target.json points outside taskDir: ${rawChecklist}`,
      };
    }

    const checklistBasename = resolvedChecklistPath ? path.basename(resolvedChecklistPath) : null;
    const derivedSignal =
      rawSignal ?? (checklistBasename ? signalFileForChecklist(checklistBasename) : 'SIGNAL.json');
    if (rawSignal && !safeTaskLocalPath(taskDir, rawSignal)) {
      return {
        checklistFile: checklistBasename,
        steps: [],
        signalFileName: null,
        error: `checklist-target.json signal points outside taskDir: ${rawSignal}`,
      };
    }

    if (!resolvedChecklistPath) {
      return {
        checklistFile: null,
        steps: [],
        signalFileName: derivedSignal,
        error: null,
      };
    }

    const content = safeReadUtf8(resolvedChecklistPath);
    if (content === null) {
      return {
        checklistFile: checklistBasename,
        steps: [],
        signalFileName: derivedSignal,
        error: `Target checklist ${checklistBasename} declared in checklist-target.json is missing or unreadable.`,
      };
    }

    return {
      checklistFile: checklistBasename,
      steps: parseChecklistMarkdown(content),
      signalFileName: derivedSignal,
      error: null,
    };
  }

  // Default worker layout matches `checklist-target.cjs`: select `CHECKLIST.md` when it exists
  // (even if it has no unchecked boxes yet), otherwise fall back to `TASK.md`.
  const checklistMdPath = path.join(taskDir, 'CHECKLIST.md');
  const taskMdPath = path.join(taskDir, 'TASK.md');
  const selectedPath = isExistingFile(checklistMdPath)
    ? checklistMdPath
    : isExistingFile(taskMdPath)
      ? taskMdPath
      : null;

  if (!selectedPath) {
    return {
      checklistFile: null,
      steps: [],
      signalFileName: 'SIGNAL.json',
      error: null,
    };
  }

  const content = safeReadUtf8(selectedPath);
  return {
    checklistFile: path.basename(selectedPath),
    steps: content !== null ? parseChecklistMarkdown(content) : [],
    signalFileName: 'SIGNAL.json',
    error: content === null ? `${path.basename(selectedPath)} exists but could not be read.` : null,
  };
}

export function inspectTaskWorkspace(
  cwd: string,
  env: EnvRecord = process.env,
  options: ResolveTaskDirOptions = {},
): TaskWorkspaceSnapshot | null {
  const resolved = resolveTaskDir(cwd, env, options);
  if (!resolved) return null;

  const { taskDir, source, resolutionMode } = resolved;
  const taskMdPath = path.join(taskDir, 'TASK.md');
  const taskMd = safeReadUtf8(taskMdPath);
  const { title: taskTitle, headerLines } = taskMd
    ? extractTaskHeader(taskMd)
    : { title: null, headerLines: [] };

  const target = resolveChecklistAndSignal(taskDir);
  const { checklistFile, steps, signalFileName, error: checklistError } = target;

  const { progress, titleFallback } = readProgressJson(taskDir);
  const signal = readSignalSummary(taskDir, signalFileName);

  const completedFromChecklist = steps.filter((step) => step.checked).length;
  const totalSteps = steps.length > 0 ? steps.length : (progress?.totalSteps ?? 0);
  const completedSteps =
    steps.length > 0 ? completedFromChecklist : (progress?.completedSteps ?? 0);

  const firstUnchecked = steps.find((step) => !step.checked) ?? null;
  const remainingSteps = steps
    .filter((step) => !step.checked)
    .slice(0, 3)
    .map((step) => ({ number: step.number, label: step.label }));

  const activePhase =
    firstUnchecked?.phase ??
    progress?.phase ??
    signal?.phase ??
    (steps.length > 0 ? steps[steps.length - 1].phase : null);

  const activeStep = firstUnchecked
    ? {
        number: firstUnchecked.number,
        label: firstUnchecked.label,
        phase: firstUnchecked.phase,
      }
    : progress?.step !== null && progress?.step !== undefined
      ? {
          number: typeof progress.step === 'number' ? progress.step : null,
          label: String(progress.step),
          phase: activePhase,
        }
      : null;

  const taskMarkPath = path.join(taskDir, 'mark');
  const cwdMarkPath = path.join(cwd, 'mark');
  const markPath = isExistingFile(taskMarkPath)
    ? taskMarkPath
    : isExistingFile(cwdMarkPath)
      ? cwdMarkPath
      : null;

  const markInvocationHint = markPath
    ? `${markPath} <step|complete|blocked>`
    : `farmslot-agent mark ${taskDir} <step|complete|blocked>`;

  return {
    taskDir,
    taskDirSource: source,
    taskDirResolutionMode: resolutionMode,
    title: taskTitle ?? titleFallback,
    taskHeaderLines: headerLines,
    checklistFile,
    checklistError,
    totalSteps,
    completedSteps,
    activePhase,
    activeStep,
    remainingSteps,
    progress,
    signal,
    markPath,
    markInvocationHint,
  };
}

export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const suffix = '\n... [truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) {
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  }

  const budget = maxBytes - suffixBytes;
  let end = 0;
  let used = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (used + charBytes > budget) break;
    used += charBytes;
    end += char.length;
  }

  return `${text.slice(0, end).trimEnd()}${suffix}`;
}

function compactSingleLine(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

/**
 * Builds a concise, deterministic, strictly bounded (<2 KB UTF-8) task-anchor
 * summary for injection at session start and across compaction/tree boundaries.
 */
export function buildTaskAnchor(
  snapshot: TaskWorkspaceSnapshot,
  maxBytes: number = MAX_TASK_ANCHOR_BYTES,
): string {
  const cappedBytes = Math.min(Math.max(128, maxBytes), MAX_TASK_ANCHOR_BYTES);
  const lines: string[] = ['Farmslot Task Anchor (re-read live from task workspace):'];

  lines.push(`- Task dir: ${snapshot.taskDir}`);
  if (snapshot.title) {
    lines.push(`- Title: ${compactSingleLine(snapshot.title, 180)}`);
  }

  if (snapshot.checklistError) {
    lines.push(`- Checklist warning: ${compactSingleLine(snapshot.checklistError, 180)}`);
  }

  const statusParts: string[] = [];
  const effectiveStatus = snapshot.signal?.status ?? snapshot.progress?.status;
  if (effectiveStatus) statusParts.push(`status=${effectiveStatus}`);
  if (snapshot.totalSteps > 0) {
    statusParts.push(`checklist=${snapshot.completedSteps}/${snapshot.totalSteps}`);
  }
  if (snapshot.checklistFile) {
    statusParts.push(`file=${snapshot.checklistFile}`);
  }
  if (statusParts.length > 0) {
    lines.push(`- Progress: ${statusParts.join(' | ')}`);
  }

  if (snapshot.activePhase) {
    lines.push(`- Active phase: ${compactSingleLine(snapshot.activePhase, 140)}`);
  }

  if (snapshot.activeStep) {
    const prefix = snapshot.activeStep.number !== null ? `#${snapshot.activeStep.number} ` : '';
    lines.push(`- Active step: ${prefix}${compactSingleLine(snapshot.activeStep.label, 180)}`);
  }

  if (snapshot.remainingSteps.length > 1) {
    const upcoming = snapshot.remainingSteps
      .slice(1)
      .map((step) => `#${step.number} ${compactSingleLine(step.label, 80)}`)
      .join('; ');
    lines.push(`- Next steps: ${upcoming}`);
  }

  if (snapshot.signal?.reason) {
    lines.push(`- Last signal note: ${compactSingleLine(snapshot.signal.reason, 180)}`);
  } else if (snapshot.progress?.summary) {
    lines.push(`- Progress note: ${compactSingleLine(snapshot.progress.summary, 180)}`);
  }

  lines.push(
    `- Mark command: ${snapshot.markInvocationHint} (prefer the farmslot_mark tool; never hand-edit SIGNAL.json)`,
  );

  if (snapshot.taskHeaderLines.length > 0) {
    const excerpt = snapshot.taskHeaderLines
      .slice(0, 3)
      .map((line) => compactSingleLine(line, 140))
      .join(' | ');
    lines.push(`- Task notes: ${excerpt}`);
  }

  return truncateUtf8ToBytes(lines.join('\n'), cappedBytes);
}
