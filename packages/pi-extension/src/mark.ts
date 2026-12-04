import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { EnvRecord } from './profile.js';
import {
  isTrustedTaskDirResolution,
  resolveTaskDir,
  type ResolveTaskDirOptions,
} from './task-workspace.js';

const execFileAsync = promisify(execFile);

export const ALLOWED_MARK_SUBCOMMANDS = [
  'start',
  'step',
  'done',
  'complete',
  'blocked',
  'no-change',
  'wait',
  'resume',
  'note',
  'phase',
] as const;

export type MarkSubcommand = (typeof ALLOWED_MARK_SUBCOMMANDS)[number];

export interface MarkCommandInput {
  subcommand: string;
  step?: number | string;
  reason?: string;
  skip?: string;
  message?: string;
  phase?: string;
  who?: string;
  markLast?: boolean;
  noReview?: boolean;
  skipLearnings?: boolean;
  skipChecklist?: boolean;
  alreadyFixed?: boolean;
}

export interface ResolvedMarkInvocation {
  command: string;
  args: string[];
  cwd: string;
  taskDir: string;
  source: 'task-mark' | 'cwd-mark' | 'farmslot-agent' | 'mm-harness';
}

export interface MarkExecutionResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  source: ResolvedMarkInvocation['source'] | 'none';
}

export interface RunMarkOptions {
  cwd: string;
  env?: EnvRecord;
  /** Optional explicit task-dir/root overrides from Pi flags or `/farmslot-task path`. */
  taskDirOptions?: Pick<ResolveTaskDirOptions, 'commandTaskDir' | 'flagTaskDir' | 'flagTasksRoot'>;
  /** Whether Pi/caller explicitly trusts this checkout for auto-discovered tasks and checkout shims. */
  projectTrusted?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  agentBinary?: string;
  harnessBinary?: string;
}

const ALLOWED_SUBCOMMAND_SET = new Set<string>(ALLOWED_MARK_SUBCOMMANDS);
const STEP_PATTERN = /^[1-9]\d{0,3}$/;
const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 ._:/-]{0,127}$/;
const SHELL_META_PATTERN = /[;&|`$<>\\!\n\r\0]/;
const MAX_TEXT_BYTES = 2000;
const DEFAULT_MARK_TIMEOUT_MS = 120_000;
const DEFAULT_MARK_MAX_OUTPUT_BYTES = 256 * 1024;

export class MarkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarkValidationError';
  }
}

function assertCleanText(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new MarkValidationError(`${fieldName} must be a string.`);
  }
  if (value.includes('\0')) {
    throw new MarkValidationError(`${fieldName} must not contain NUL bytes.`);
  }
  if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new MarkValidationError(`${fieldName} contains disallowed control characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new MarkValidationError(`${fieldName} must not be empty.`);
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_TEXT_BYTES) {
    throw new MarkValidationError(`${fieldName} exceeds ${MAX_TEXT_BYTES} bytes.`);
  }
  return trimmed;
}

function assertSafeIdentifier(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new MarkValidationError(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new MarkValidationError(`${fieldName} must not be empty.`);
  }
  if (trimmed.startsWith('-')) {
    throw new MarkValidationError(`${fieldName} must not start with '-'.`);
  }
  if (SHELL_META_PATTERN.test(trimmed) || !SAFE_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new MarkValidationError(`${fieldName} contains disallowed characters.`);
  }
  return trimmed;
}

function parseValidatedStep(value: number | string | undefined, required: boolean): string | null {
  if (value === undefined) {
    if (required) {
      throw new MarkValidationError('step is required and must be a positive integer (1..9999).');
    }
    return null;
  }
  const token =
    typeof value === 'number'
      ? Number.isInteger(value)
        ? String(value)
        : ''
      : typeof value === 'string'
        ? value.trim()
        : '';
  if (!STEP_PATTERN.test(token)) {
    throw new MarkValidationError(
      `Invalid step "${String(value)}": expected a positive integer between 1 and 9999.`,
    );
  }
  return token;
}

/**
 * Normalizes legacy `{ action: "2" | "start" | "complete" | ... }` tool calls
 * into the typed `MarkCommandInput` shape so prompts targeting the observability
 * `farmslot_mark` schema remain compatible.
 */
export function normalizeMarkToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.subcommand === 'string' && record.subcommand.trim().length > 0) {
    return record;
  }
  if (typeof record.action === 'string' && record.action.trim().length > 0) {
    const action = record.action.trim();
    const { action: _action, ...rest } = record;
    if (STEP_PATTERN.test(action)) {
      return { ...rest, subcommand: 'step', step: Number.parseInt(action, 10) };
    }
    if (action.toLowerCase() === 'complete') {
      return { markLast: true, ...rest, subcommand: 'complete' };
    }
    return { ...rest, subcommand: action };
  }
  return record;
}

/**
 * Validates typed mark input and builds a shell-free argv array.
 * Rejects unknown subcommands, shell metacharacters, NUL bytes, and option injection.
 */
export function validateAndBuildMarkArgv(input: MarkCommandInput): string[] {
  if (typeof input.subcommand !== 'string') {
    throw new MarkValidationError('subcommand must be a string.');
  }
  const rawSubcommand = input.subcommand.trim();
  if (SHELL_META_PATTERN.test(rawSubcommand) || !ALLOWED_SUBCOMMAND_SET.has(rawSubcommand)) {
    throw new MarkValidationError(
      `Unsupported mark subcommand "${rawSubcommand}". Allowed: ${ALLOWED_MARK_SUBCOMMANDS.join(', ')}.`,
    );
  }
  const subcommand = rawSubcommand as MarkSubcommand;

  const reason = input.reason !== undefined ? assertCleanText(input.reason, 'reason') : null;
  const skip = input.skip !== undefined ? assertCleanText(input.skip, 'skip') : null;
  const message = input.message !== undefined ? assertCleanText(input.message, 'message') : null;

  if (reason && skip) {
    throw new MarkValidationError('reason and skip cannot be supplied together.');
  }

  switch (subcommand) {
    case 'start':
      return ['start'];

    case 'resume':
      return ['resume'];

    case 'step': {
      const step = parseValidatedStep(input.step, true);
      const argv = [step!];
      if (reason) argv.push('--reason', reason);
      if (skip) argv.push('--skip', skip);
      return argv;
    }

    case 'done': {
      const step = parseValidatedStep(input.step, false);
      if (step) {
        const argv = [step];
        if (reason) argv.push('--reason', reason);
        return argv;
      }
      const argv = ['complete'];
      if (input.markLast) argv.push('--mark-last');
      if (input.noReview) argv.push('--no-review');
      if (input.skipLearnings) argv.push('--skip-learnings');
      if (input.skipChecklist) argv.push('--skip-checklist');
      return argv;
    }

    case 'complete': {
      const argv = ['complete'];
      if (input.markLast) argv.push('--mark-last');
      if (input.noReview) argv.push('--no-review');
      if (input.skipLearnings) argv.push('--skip-learnings');
      if (input.skipChecklist) argv.push('--skip-checklist');
      return argv;
    }

    case 'blocked': {
      const text = reason ?? message;
      if (!text) {
        throw new MarkValidationError('blocked requires a non-empty reason.');
      }
      const argv = ['blocked', '--reason', text];
      if (input.markLast) argv.push('--mark-last');
      return argv;
    }

    case 'no-change': {
      const text = reason ?? message;
      if (!text) {
        throw new MarkValidationError('no-change requires a non-empty reason.');
      }
      const argv = ['no-change', '--reason', text];
      if (input.alreadyFixed) argv.push('--already-fixed');
      if (input.markLast) argv.push('--mark-last');
      if (input.skipLearnings) argv.push('--skip-learnings');
      if (input.skipChecklist) argv.push('--skip-checklist');
      return argv;
    }

    case 'wait': {
      const argv = ['wait'];
      if (input.who !== undefined) {
        argv.push('--who', assertSafeIdentifier(input.who, 'who'));
      }
      const text = reason ?? message;
      if (text) argv.push('--reason', text);
      return argv;
    }

    case 'note': {
      const text = message ?? reason;
      if (!text) {
        throw new MarkValidationError('note requires a non-empty message or reason.');
      }
      const step = parseValidatedStep(input.step, false);
      if (step) {
        return [step, '--reason', text];
      }
      return ['note', text];
    }

    case 'phase': {
      const phase = assertSafeIdentifier(input.phase, 'phase');
      const argv = ['phase', phase];
      if (reason) argv.push('--reason', reason);
      return argv;
    }
  }
}

function isContainedRegularFile(rootDir: string, candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    const rootReal = fs.realpathSync(rootDir);
    const candidateReal = fs.realpathSync(candidate);
    const relative = path.relative(rootReal, candidateReal);
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

const WIN32_SHELL_FREE_EXTS = new Set(['.exe', '.com']);

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isBinaryAvailable(binary: string, env: EnvRecord, cwd: string): boolean {
  if (!binary) return false;
  if (binary.includes('/') || binary.includes('\\') || path.isAbsolute(binary)) {
    return isExecutableFile(path.resolve(cwd, binary));
  }
  const rawPath = env.PATH ?? env.Path ?? '';
  if (!rawPath) return false;
  const dirs = rawPath.split(path.delimiter).filter((dir) => dir.length > 0);
  // On Windows, `spawn(..., { shell: false })` rejects `.cmd`/`.bat` shims (CVE-2024-27980),
  // so only probe directly executable `.exe`/`.com` binaries.
  const winExts = (env.PATHEXT ?? '.COM;.EXE')
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => WIN32_SHELL_FREE_EXTS.has(ext.toLowerCase()));
  const exts =
    process.platform === 'win32' ? (winExts.length > 0 ? winExts : ['.EXE', '.COM']) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate =
        ext && !binary.toLowerCase().endsWith(ext.toLowerCase())
          ? path.join(dir, `${binary}${ext}`)
          : path.join(dir, binary);
      if (isExecutableFile(candidate)) return true;
    }
  }
  return false;
}

function isMissingBinaryEnoent(
  invocation: ResolvedMarkInvocation,
  childEnv: NodeJS.ProcessEnv,
): boolean {
  if (!isExistingDirectory(invocation.cwd)) {
    return false;
  }
  return !isBinaryAvailable(invocation.command, childEnv, invocation.cwd);
}

function formatMissingRunnerMessage(taskDir: string): string {
  return `No task mark runner found (${path.join(taskDir, 'mark')}, farmslot-agent, or mm-harness). Initialize a task via MetaMask skills (recipe-cook) or install @farmslot/agent-runtime.`;
}

export function resolveMarkExecutable(
  input: MarkCommandInput,
  options: Pick<
    RunMarkOptions,
    'cwd' | 'env' | 'agentBinary' | 'harnessBinary' | 'projectTrusted' | 'taskDirOptions'
  >,
): ResolvedMarkInvocation {
  const argv = validateAndBuildMarkArgv(input);
  const env = options.env ?? process.env;
  const resolvedTask = resolveTaskDir(options.cwd, env, options.taskDirOptions);
  if (!resolvedTask) {
    throw new MarkValidationError(
      'No Farmslot task directory found (set FARMSLOT_TASK_DIR, TASK_DIR, FARMSLOT_TASKS_ROOT, --farmslot-task-dir, project.json task_dir, or create a temp/tasks/ or .task/ directory with task files).',
    );
  }

  const { taskDir } = resolvedTask;
  const taskTrusted = isTrustedTaskDirResolution(resolvedTask, options.projectTrusted === true);

  // Require trusted task provenance before running EITHER a local shim OR `farmslot-agent mark`,
  // because `farmslot-agent mark` can run deterministic checks declared in task inputs.
  if (!taskTrusted) {
    throw new MarkValidationError(
      `Refusing to run mark for discovered task directory ${taskDir} in an untrusted checkout. Trust the project in pi (e.g. --approve) or set FARMSLOT_TASK_DIR to the exact task directory.`,
    );
  }

  const taskMark = path.join(taskDir, 'mark');
  if (fs.existsSync(taskMark)) {
    if (!isContainedRegularFile(taskDir, taskMark)) {
      throw new MarkValidationError(
        `Refusing to execute ${taskMark}: mark shim must be a regular file contained inside ${taskDir}.`,
      );
    }
    return {
      command: taskMark,
      args: argv,
      // Preserve the selected checkout as cwd so frozen deterministic checks run against the checkout under review.
      cwd: options.cwd,
      taskDir,
      source: 'task-mark',
    };
  }

  // A checkout-root `./mark` shim belongs to the checkout, so it ALWAYS requires checkout trust (`projectTrusted === true`).
  const cwdMark = path.join(options.cwd, 'mark');
  if (fs.existsSync(cwdMark)) {
    if (options.projectTrusted !== true) {
      throw new MarkValidationError(
        `Refusing to execute untrusted checkout mark shim at ${cwdMark}. Trust the checkout in pi (e.g. --approve) or use a task-local mark shim.`,
      );
    }
    if (!isContainedRegularFile(options.cwd, cwdMark)) {
      throw new MarkValidationError(
        `Refusing to execute ${cwdMark}: mark shim must be a regular file contained inside ${options.cwd}.`,
      );
    }
    return {
      command: cwdMark,
      args: argv,
      cwd: options.cwd,
      taskDir,
      source: 'cwd-mark',
    };
  }

  // Standard `farmslot-agent mark` and `mm-harness checklist mark` (both backed by
  // mark-checklist-step.cjs) do not support standalone `phase` or step-less `note`.
  if (argv[0] === 'phase' || argv[0] === 'note') {
    throw new MarkValidationError(
      `farmslot-agent mark does not support standalone "${argv[0]}". Supply a step number for note (e.g. subcommand="note", step=1, message="...") or use a task-local ./mark shim.`,
    );
  }

  const agentBinary = options.agentBinary?.trim() || 'farmslot-agent';
  const harnessBinary = options.harnessBinary?.trim() || 'mm-harness';

  if (isBinaryAvailable(agentBinary, env, options.cwd)) {
    return {
      command: agentBinary,
      args: ['mark', taskDir, ...argv],
      cwd: options.cwd,
      taskDir,
      source: 'farmslot-agent',
    };
  }

  if (isBinaryAvailable(harnessBinary, env, options.cwd)) {
    return {
      command: harnessBinary,
      args: ['checklist', 'mark', taskDir, ...argv],
      cwd: options.cwd,
      taskDir,
      source: 'mm-harness',
    };
  }

  return {
    command: agentBinary,
    args: ['mark', taskDir, ...argv],
    cwd: options.cwd,
    taskDir,
    source: 'farmslot-agent',
  };
}

function stopProcessGroup(
  pid: number | undefined,
  ownsGroup: boolean,
  signal: NodeJS.Signals,
): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    void execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {
      // Ignore already-exited Windows process trees.
    });
    return;
  }
  try {
    process.kill(ownsGroup ? -pid : pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') {
      try {
        process.kill(pid, signal);
      } catch {
        // Ignore already-exited child.
      }
    }
  }
}

type SpawnMarkOutcome =
  | { kind: 'result'; result: MarkExecutionResult }
  | { kind: 'enoent'; error: NodeJS.ErrnoException };

async function spawnMarkInvocation(
  invocation: ResolvedMarkInvocation,
  childEnv: NodeJS.ProcessEnv,
  options: {
    signal?: AbortSignal;
    timeoutMs: number;
    maxOutputBytes: number;
  },
): Promise<SpawnMarkOutcome> {
  if (options.signal?.aborted) {
    throw new Error('Mark invocation aborted before start.');
  }

  return await new Promise<SpawnMarkOutcome>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let outputExceeded = false;
    let timedOut = false;
    let cancellationStarted = false;

    const ownsGroup = process.platform !== 'win32';
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      detached: ownsGroup,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });

    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const killTree = () => {
      if (cancellationStarted) return;
      cancellationStarted = true;
      stopProcessGroup(child.pid, ownsGroup, 'SIGTERM');
      // Always escalate to SIGKILL on the whole process group even if the leader exited first.
      forceKillTimer = setTimeout(() => {
        stopProcessGroup(child.pid, ownsGroup, 'SIGKILL');
      }, 1000);
      forceKillTimer.unref();
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      killTree();
    }, options.timeoutMs);
    timeout.unref();

    const onAbort = () => {
      killTree();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const appendChunk = (target: 'stdout' | 'stderr', chunk: string) => {
      if (outputExceeded) return;
      const next = (target === 'stdout' ? stdout : stderr) + chunk;
      if (Buffer.byteLength(next, 'utf8') > options.maxOutputBytes) {
        outputExceeded = true;
        killTree();
        return;
      }
      if (target === 'stdout') stdout = next;
      else stderr = next;
    };

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => appendChunk('stdout', chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => appendChunk('stderr', chunk));

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error.code === 'ENOENT') {
        resolve({ kind: 'enoent', error });
        return;
      }
      reject(error);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (cancellationStarted) {
        // Ensure no surviving descendants in the process group outlive the leader.
        stopProcessGroup(child.pid, ownsGroup, 'SIGKILL');
      }
      cleanup();

      if (outputExceeded) {
        resolve({
          kind: 'result',
          result: {
            ok: false,
            exitCode: code,
            signal,
            command: invocation.command,
            args: invocation.args,
            stdout,
            stderr: `${stderr}\nMark output exceeded ${options.maxOutputBytes} byte limit.`.trim(),
            source: invocation.source,
          },
        });
        return;
      }

      if (timedOut) {
        resolve({
          kind: 'result',
          result: {
            ok: false,
            exitCode: code,
            signal,
            command: invocation.command,
            args: invocation.args,
            stdout,
            stderr: `${stderr}\nMark command timed out after ${options.timeoutMs}ms.`.trim(),
            source: invocation.source,
          },
        });
        return;
      }

      resolve({
        kind: 'result',
        result: {
          ok: code === 0,
          exitCode: code,
          signal,
          command: invocation.command,
          args: invocation.args,
          stdout,
          stderr,
          source: invocation.source,
        },
      });
    });
  });
}

export async function runMarkCommand(
  input: MarkCommandInput,
  options: RunMarkOptions,
): Promise<MarkExecutionResult> {
  const invocation = resolveMarkExecutable(input, options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MARK_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MARK_MAX_OUTPUT_BYTES;

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) delete childEnv[key];
      else childEnv[key] = value;
    }
  }

  const spawnOptions = { signal: options.signal, timeoutMs, maxOutputBytes };
  const primaryOutcome = await spawnMarkInvocation(invocation, childEnv, spawnOptions);
  if (primaryOutcome.kind === 'result') {
    return primaryOutcome.result;
  }

  if (invocation.source === 'farmslot-agent' && isMissingBinaryEnoent(invocation, childEnv)) {
    const harnessBinary = options.harnessBinary?.trim() || 'mm-harness';
    const fallbackInvocation: ResolvedMarkInvocation = {
      command: harnessBinary,
      args: ['checklist', 'mark', invocation.taskDir, ...invocation.args.slice(2)],
      cwd: invocation.cwd,
      taskDir: invocation.taskDir,
      source: 'mm-harness',
    };
    const fallbackOutcome = await spawnMarkInvocation(fallbackInvocation, childEnv, spawnOptions);
    if (fallbackOutcome.kind === 'result') {
      return fallbackOutcome.result;
    }
    if (!isMissingBinaryEnoent(fallbackInvocation, childEnv)) {
      throw fallbackOutcome.error;
    }
    return {
      ok: false,
      exitCode: null,
      signal: null,
      command: invocation.command,
      args: invocation.args,
      stdout: '',
      stderr: formatMissingRunnerMessage(invocation.taskDir),
      source: 'none',
    };
  }

  if (invocation.source === 'mm-harness' && isMissingBinaryEnoent(invocation, childEnv)) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      command: invocation.command,
      args: invocation.args,
      stdout: '',
      stderr: formatMissingRunnerMessage(invocation.taskDir),
      source: 'none',
    };
  }

  throw primaryOutcome.error;
}
