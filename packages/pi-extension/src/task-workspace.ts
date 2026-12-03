import fs from 'node:fs';
import path from 'node:path';

import type { EnvRecord } from './profile.js';

export const MAX_TASK_ANCHOR_BYTES = 2000;
const TASK_DIR_MARKER_FILES = [
  'TASK.md',
  'CHECKLIST.md',
  'progress.json',
  'SIGNAL.json',
  'checklist-target.json',
] as const;

const CHECKLIST_SKIP_SECTIONS =
  /^\**\s*(acceptance criteria|description|task|affected area|screenshots|comments|root cause|rules|recipe acs|pre-merge)/i;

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
  taskDirSource: 'env-task-dir' | 'env-task-file' | 'cwd-dot-task';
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

function hasTaskWorkspaceMarkers(dir: string): boolean {
  return TASK_DIR_MARKER_FILES.some((name) => isExistingFile(path.join(dir, name)));
}

export function resolveTaskDir(
  cwd: string,
  env: EnvRecord = process.env,
): { taskDir: string; source: TaskWorkspaceSnapshot['taskDirSource'] } | null {
  const envTaskDir = env.FARMSLOT_TASK_DIR?.trim();
  if (envTaskDir) {
    const resolved = path.resolve(cwd, envTaskDir);
    if (isExistingDirectory(resolved) && hasTaskWorkspaceMarkers(resolved)) {
      return { taskDir: resolved, source: 'env-task-dir' };
    }
    return null;
  }

  const envTaskFile = env.FARMSLOT_TASK_FILE?.trim();
  if (envTaskFile) {
    const resolved = path.dirname(path.resolve(cwd, envTaskFile));
    if (isExistingDirectory(resolved) && hasTaskWorkspaceMarkers(resolved)) {
      return { taskDir: resolved, source: 'env-task-file' };
    }
    return null;
  }

  const dotTask = path.resolve(cwd, '.task');
  if (isExistingDirectory(dotTask) && hasTaskWorkspaceMarkers(dotTask)) {
    return { taskDir: dotTask, source: 'cwd-dot-task' };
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
): TaskWorkspaceSnapshot | null {
  const resolved = resolveTaskDir(cwd, env);
  if (!resolved) return null;

  const { taskDir, source } = resolved;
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
