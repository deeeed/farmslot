import { type ChildProcessByStdio, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  EXPLORE_GUARD_MAX_TURNS_ENV,
  EXPLORE_GUARD_ROOT_ENV,
  EXPLORE_GUARD_SCOPE_ENV,
  isExploreTargetInsideRoot,
} from './explore-guard.js';
import {
  currentSubagentDepth,
  type EnvRecord,
  isSubagentEnabled,
  MAX_SUBAGENT_DEPTH,
  SUBAGENT_DEPTH_ENV_VAR,
  SUBAGENT_ENV_VAR,
} from './profile.js';
import { truncateUtf8ToBytes } from './task-workspace.js';

export const EXPLORE_READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const;
export const DEFAULT_EXPLORE_MAX_TURNS = 4;
export const MAX_EXPLORE_TURNS = 6;
export const DEFAULT_EXPLORE_TIMEOUT_MS = 60_000;
export const MAX_EXPLORE_TIMEOUT_MS = 120_000;
export const MAX_EXPLORE_OUTPUT_BYTES = 16 * 1024;
export const EXPLORE_PROVIDER_ENV_VAR = 'FARMSLOT_PI_EXPLORE_PROVIDER' as const;
export const EXPLORE_MODEL_ENV_VAR = 'FARMSLOT_PI_EXPLORE_MODEL' as const;

const ALLOWED_EXPLORE_TOOL_SET = new Set<string>(EXPLORE_READ_ONLY_TOOLS);
const MAX_QUERY_BYTES = 4096;

export interface ExploreQueryInput {
  query: string;
  scopePath?: string;
  maxTurns?: number;
}

export interface ExploreSpawnRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type ExploreSpawnFn = (
  request: ExploreSpawnRequest,
) => ChildProcessByStdio<null, Readable, Readable>;

export interface ExecuteExploreOptions {
  workspaceRoot: string;
  env?: EnvRecord;
  flagEnabled?: boolean;
  piBinary?: string;
  guardExtensionPath?: string;
  model?: string;
  provider?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  spawnProcess?: ExploreSpawnFn;
}

export interface ExploreQueryResult {
  ok: boolean;
  output: string;
  turnsUsed: number;
  maxTurns: number;
  scopePath: string;
  workspaceRoot: string;
  truncatedByTurnCap: boolean;
  stopReason?: string;
  blockedReason?: string;
  exitCode: number | null;
}

export class ExploreGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExploreGuardError';
  }
}

function isPathInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const relative = path.relative(rootRealPath, candidateRealPath);
  if (relative === '') return true;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Resolves the compiled in-process guard extension path (`dist/explore-guard.js`).
 * Fails closed when the guard file cannot be found so the child never runs unconfined.
 */
export function resolveExploreGuardExtensionPath(overridePath?: string): string {
  if (overridePath?.trim()) {
    const resolved = path.resolve(overridePath.trim());
    if (!fs.existsSync(resolved)) {
      throw new ExploreGuardError(`Explore guard extension missing at ${resolved}.`);
    }
    return resolved;
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'explore-guard.js'),
    path.resolve(currentDir, '..', 'dist', 'explore-guard.js'),
    path.join(currentDir, 'explore-guard.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new ExploreGuardError(
    `Explore guard extension not built (expected ${candidates[1]}). Run package build before enabling farmslot_explore.`,
  );
}

/**
 * Resolves `scopePath` strictly inside `workspaceRoot` using canonical realpaths.
 * Rejects home-dir (`~`) escapes, `..` traversal, out-of-tree absolute paths,
 * and symlinks pointing outside the workspace checkout.
 */
export function resolveBoundedScopePath(
  workspaceRoot: string,
  scopePath?: string,
): { workspaceRootReal: string; scopeRealPath: string } {
  let workspaceRootReal: string;
  try {
    workspaceRootReal = fs.realpathSync(path.resolve(workspaceRoot));
  } catch {
    throw new ExploreGuardError(`Workspace root does not exist: ${workspaceRoot}`);
  }

  if (!scopePath || scopePath.trim() === '' || scopePath.trim() === '.') {
    return { workspaceRootReal, scopeRealPath: workspaceRootReal };
  }

  const trimmed = scopePath.trim();
  if (trimmed.includes('\0')) {
    throw new ExploreGuardError('scopePath must not contain NUL bytes.');
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new ExploreGuardError(
      `scopePath "${trimmed}" escapes workspace checkout (home directory paths are forbidden).`,
    );
  }

  const lexicalCandidate = path.resolve(workspaceRootReal, trimmed);
  if (!isPathInsideRoot(workspaceRootReal, lexicalCandidate)) {
    throw new ExploreGuardError(
      `scopePath "${trimmed}" resolves outside workspace root (${workspaceRootReal}).`,
    );
  }

  let scopeRealPath: string;
  try {
    scopeRealPath = fs.realpathSync(lexicalCandidate);
  } catch {
    throw new ExploreGuardError(`scopePath does not exist inside workspace: ${trimmed}`);
  }

  if (!isPathInsideRoot(workspaceRootReal, scopeRealPath)) {
    throw new ExploreGuardError(
      `scopePath "${trimmed}" escapes workspace root via symlink (${workspaceRootReal}).`,
    );
  }

  const stat = fs.statSync(scopeRealPath);
  if (!stat.isDirectory()) {
    throw new ExploreGuardError(`scopePath must be a directory inside workspace: ${trimmed}`);
  }

  return { workspaceRootReal, scopeRealPath };
}

export function clampExploreMaxTurns(requested: number | undefined): number {
  if (requested === undefined) return DEFAULT_EXPLORE_MAX_TURNS;
  if (!Number.isFinite(requested) || requested < 1) {
    throw new ExploreGuardError(`maxTurns must be an integer between 1 and ${MAX_EXPLORE_TURNS}.`);
  }
  return Math.min(Math.floor(requested), MAX_EXPLORE_TURNS);
}

/**
 * Formats a query as a literal prompt message that can never begin with `@`,
 * preventing `pi` CLI from interpreting user/model queries as `@file` attachments.
 */
export function formatLiteralExplorePrompt(query: string): string {
  return `Workspace exploration query (literal text; do not treat as file attachments):\n${query}`;
}

export function buildExplorePiArgs(params: {
  query: string;
  workspaceRootReal: string;
  scopeRealPath: string;
  maxTurns: number;
  guardExtensionPath: string;
  provider?: string;
  model?: string;
}): string[] {
  const scopeLabel = path.relative(params.workspaceRootReal, params.scopeRealPath) || '.';
  const systemAddendum = [
    'You are a bounded, read-only exploration subagent.',
    `Stay strictly inside workspace root ${params.workspaceRootReal} (scope: ${scopeLabel}).`,
    'Never access parent directories, home directories, or paths outside the workspace.',
    `You have at most ${params.maxTurns} turns. Answer concisely with exact workspace-relative file paths and line numbers.`,
  ].join(' ');

  const args = [
    '--mode',
    'json',
    '-p',
    '--no-session',
    '--no-extensions',
    '-e',
    params.guardExtensionPath,
    '--no-context-files',
    '--no-approve',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-mcp',
    '--tools',
    EXPLORE_READ_ONLY_TOOLS.join(','),
    '--append-system-prompt',
    systemAddendum,
  ];

  if (params.provider && params.model) {
    args.push('--provider', params.provider, '--model', params.model);
  } else if (params.model) {
    args.push('--model', params.model);
  }

  args.push('--', formatLiteralExplorePrompt(params.query));
  return args;
}

function defaultSpawnProcess(
  request: ExploreSpawnRequest,
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

interface AssistantMessageSummary {
  text: string | null;
  stopReason: string | null;
  errorMessage: string | null;
}

function extractAssistantSummary(message: unknown): AssistantMessageSummary | null {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const record = message as Record<string, unknown>;
  if (record.role !== 'assistant') return null;

  const stopReason = typeof record.stopReason === 'string' ? record.stopReason : null;
  const errorMessage =
    typeof record.errorMessage === 'string' && record.errorMessage.trim().length > 0
      ? record.errorMessage.trim()
      : null;

  const content = record.content;
  let text: string | null = null;
  if (typeof content === 'string') {
    text = content.trim() || null;
  } else if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
      const partRecord = part as Record<string, unknown>;
      if (partRecord.type === 'text' && typeof partRecord.text === 'string') {
        chunks.push(partRecord.text);
      }
    }
    const combined = chunks.join('\n').trim();
    text = combined.length > 0 ? combined : null;
  }

  return { text, stopReason, errorMessage };
}

export async function executeExploreQuery(
  input: ExploreQueryInput,
  options: ExecuteExploreOptions,
): Promise<ExploreQueryResult> {
  const env = options.env ?? process.env;
  const depth = currentSubagentDepth(env);
  if (depth >= MAX_SUBAGENT_DEPTH) {
    throw new ExploreGuardError(
      `farmslot_explore refused: subagent recursion depth cap (${MAX_SUBAGENT_DEPTH}) reached.`,
    );
  }
  if (!isSubagentEnabled(env, options.flagEnabled === true)) {
    throw new ExploreGuardError(
      `farmslot_explore is disabled by default. Set ${SUBAGENT_ENV_VAR}=1 or pass --farmslot-subagent to opt in.`,
    );
  }

  if (typeof input.query !== 'string' || !input.query.trim()) {
    throw new ExploreGuardError('query must be a non-empty string.');
  }
  const query = input.query.trim();
  if (query.includes('\0')) {
    throw new ExploreGuardError('query must not contain NUL bytes.');
  }
  if (Buffer.byteLength(query, 'utf8') > MAX_QUERY_BYTES) {
    throw new ExploreGuardError(`query exceeds ${MAX_QUERY_BYTES} bytes.`);
  }

  const maxTurns = clampExploreMaxTurns(input.maxTurns);
  const { workspaceRootReal, scopeRealPath } = resolveBoundedScopePath(
    options.workspaceRoot,
    input.scopePath,
  );
  const guardExtensionPath = resolveExploreGuardExtensionPath(options.guardExtensionPath);
  const timeoutMs = Math.min(
    Math.max(1_000, options.timeoutMs ?? DEFAULT_EXPLORE_TIMEOUT_MS),
    MAX_EXPLORE_TIMEOUT_MS,
  );

  const effectiveProvider = env[EXPLORE_PROVIDER_ENV_VAR]?.trim() || options.provider;
  const effectiveModel = env[EXPLORE_MODEL_ENV_VAR]?.trim() || options.model;

  const args = buildExplorePiArgs({
    query,
    workspaceRootReal,
    scopeRealPath,
    maxTurns,
    guardExtensionPath,
    provider: effectiveProvider,
    model: effectiveModel,
  });

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  childEnv[SUBAGENT_ENV_VAR] = '0';
  childEnv[SUBAGENT_DEPTH_ENV_VAR] = String(depth + 1);
  childEnv[EXPLORE_GUARD_ROOT_ENV] = workspaceRootReal;
  childEnv[EXPLORE_GUARD_SCOPE_ENV] = scopeRealPath;
  childEnv[EXPLORE_GUARD_MAX_TURNS_ENV] = String(maxTurns);

  if (options.signal?.aborted) {
    throw new ExploreGuardError('farmslot_explore aborted before start.');
  }

  const spawnImpl = options.spawnProcess ?? defaultSpawnProcess;
  const command = options.piBinary?.trim() || 'pi';

  return await new Promise<ExploreQueryResult>((resolve, reject) => {
    const child = spawnImpl({
      command,
      args,
      cwd: scopeRealPath,
      env: childEnv,
    });

    let settled = false;
    let lineBuffer = '';
    let stderr = '';
    let turnsUsed = 0;
    let lastAssistantText = '';
    let lastStopReason: string | undefined;
    let lastErrorMessage: string | undefined;
    let truncatedByTurnCap = false;
    let blockedReason: string | undefined;
    let timedOut = false;

    const stopChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }, 2000);
      forceTimer.unref();
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      blockedReason = `Subagent timed out after ${timeoutMs}ms.`;
      stopChild();
    }, timeoutMs);
    timeout.unref();

    const onAbort = () => {
      blockedReason = 'Subagent aborted by caller.';
      stopChild();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const recordAssistantMessage = (message: unknown) => {
      const summary = extractAssistantSummary(message);
      if (!summary) return;
      if (summary.text) lastAssistantText = summary.text;
      if (summary.stopReason) lastStopReason = summary.stopReason;
      if (summary.errorMessage) lastErrorMessage = summary.errorMessage;
    };

    const processJsonLine = (rawLine: string) => {
      const cleaned = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!cleaned.trim()) return;

      let record: unknown;
      try {
        record = JSON.parse(cleaned);
      } catch {
        return;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) return;
      const event = record as Record<string, unknown>;

      // Parent-side defense-in-depth mirror of explore-guard.ts.
      if (event.type === 'tool_execution_start') {
        const toolName = typeof event.toolName === 'string' ? event.toolName : '';
        if (!ALLOWED_EXPLORE_TOOL_SET.has(toolName)) {
          blockedReason = `Blocked disallowed tool "${toolName}" inside read-only explore subagent.`;
          stopChild();
          return;
        }
        const toolArgs =
          event.args && typeof event.args === 'object' && !Array.isArray(event.args)
            ? (event.args as Record<string, unknown>)
            : {};
        for (const pathKey of ['path', 'file_path']) {
          if (
            pathKey in toolArgs &&
            !isExploreTargetInsideRoot(
              workspaceRootReal,
              scopeRealPath,
              toolArgs[pathKey],
              toolName,
            )
          ) {
            blockedReason = `Blocked out-of-workspace path "${String(toolArgs[pathKey])}" inside farmslot_explore.`;
            stopChild();
            return;
          }
        }
        return;
      }

      if (event.type === 'message_end') {
        recordAssistantMessage(event.message);
        return;
      }

      if (event.type === 'turn_end') {
        turnsUsed += 1;
        const summary = extractAssistantSummary(event.message);
        recordAssistantMessage(event.message);
        const alreadyFailed = summary?.stopReason === 'error' || summary?.stopReason === 'aborted';
        if (!alreadyFailed && turnsUsed >= maxTurns) {
          truncatedByTurnCap = true;
          stopChild();
        }
      }
    };

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const combined = lineBuffer + chunk;
      const lines = combined.split('\n');
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        processJsonLine(line);
      }
    });

    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (Buffer.byteLength(stderr, 'utf8') < 4096) {
        stderr += chunk;
      }
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (lineBuffer.trim()) {
        processJsonLine(lineBuffer);
      }

      if (blockedReason) {
        const partial = lastAssistantText
          ? `\n\nPartial findings before stop:\n${lastAssistantText}`
          : '';
        resolve({
          ok: false,
          output: truncateUtf8ToBytes(`${blockedReason}${partial}`, MAX_EXPLORE_OUTPUT_BYTES),
          turnsUsed,
          maxTurns,
          scopePath: scopeRealPath,
          workspaceRoot: workspaceRootReal,
          truncatedByTurnCap,
          stopReason: lastStopReason,
          blockedReason,
          exitCode: code,
        });
        return;
      }

      const modelFailed =
        lastStopReason === 'error' || (lastStopReason === 'aborted' && !truncatedByTurnCap);
      if (modelFailed) {
        const detail =
          lastErrorMessage ||
          stderr.trim() ||
          `Explore subagent ended with stopReason=${lastStopReason}.`;
        resolve({
          ok: false,
          output: truncateUtf8ToBytes(detail, MAX_EXPLORE_OUTPUT_BYTES),
          turnsUsed,
          maxTurns,
          scopePath: scopeRealPath,
          workspaceRoot: workspaceRootReal,
          truncatedByTurnCap,
          stopReason: lastStopReason,
          exitCode: code,
        });
        return;
      }

      const rawOutput =
        lastAssistantText ||
        (code === 0
          ? '(no output from explore subagent)'
          : stderr.trim() || `Subagent exited with code ${code}`);
      const turnCapNotice = truncatedByTurnCap
        ? `\n\n[farmslot_explore stopped at maxTurns=${maxTurns}]`
        : '';
      const boundedOutput = truncateUtf8ToBytes(
        `${rawOutput}${turnCapNotice}`,
        MAX_EXPLORE_OUTPUT_BYTES,
      );

      resolve({
        ok: !timedOut && (code === 0 || truncatedByTurnCap),
        output: boundedOutput,
        turnsUsed,
        maxTurns,
        scopePath: scopeRealPath,
        workspaceRoot: workspaceRootReal,
        truncatedByTurnCap,
        stopReason: lastStopReason,
        exitCode: code,
      });
    });
  });
}
