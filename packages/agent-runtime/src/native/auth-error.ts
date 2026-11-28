import { AcpRpcError } from './acp-rpc.js';
import { NativeStderrCapture } from './stderr.js';

export const RUNNER_AUTH_REQUIRED_CODE = 'RUNNER_AUTH_REQUIRED' as const;
export const ACP_AUTH_REQUIRED_CODE = -32000 as const;

export interface RunnerLoginSpec {
  binary: string;
  loginArgs: readonly string[];
}

export interface RunnerAuthErrorOptions {
  runner: string;
  node?: string;
  login?: RunnerLoginSpec;
  detail?: string;
  cause?: unknown;
}

export interface NativeAuthFailureInput {
  error?: unknown;
  stderrTail?: readonly string[];
  stdoutLines?: readonly string[];
}

const MAX_DIAGNOSTIC_LENGTH = 240;
const MAX_CAUSE_DEPTH = 4;

const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bplease sign in\b/iu,
  /\bsign[- ]?in (?:is )?required\b/iu,
  /\bnot signed in\b/iu,
  /\bnot logged in\b/iu,
  /\blogin (?:is )?required\b/iu,
  /\bauthentication (?:is )?(?:required|expired)\b/iu,
  /\bnot authenticated\b/iu,
  /\bunauthenticated\b/iu,
  /\bplease run [`'"]?(?:\/login|claude(?: auth)? login|codex login|agy(?: acp --login| login)|cursor-agent login|grok login|opencode auth login)[`'"]?/iu,
  /\brun [`'"]?(?:claude(?: auth)? login|codex login|agy(?: acp --login| login)|cursor-agent login|grok login|opencode auth login)[`'"]?/iu,
  /\boauth token (?:has )?expired\b/iu,
  /\bACP request failed \(-32000\)/u,
];

const redactor = new NativeStderrCapture({});

/** Redact secrets, strip ANSI sequences, and bound diagnostic text length. */
export function redactAuthDiagnostic(text: string): string {
  const cleaned = redactor.redact(text).replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= MAX_DIAGNOSTIC_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)}…`;
}

export function formatRunnerLoginCommand(runner: string, login?: RunnerLoginSpec): string {
  if (!login) return `${runner} login`;
  return [login.binary, ...login.loginArgs].filter(Boolean).join(' ');
}

export function formatRunnerAuthUserAction(
  runner: string,
  node?: string,
  login?: RunnerLoginSpec,
): string {
  const target = node ? ` on ${node}` : '';
  const command = formatRunnerLoginCommand(runner, login);
  if (login && login.loginArgs.length === 0) {
    return `Sign in to ${runner}${target} by running \`${command}\` and \`/login\`, then retry.`;
  }
  return `Sign in to ${runner}${target} by running \`${command}\`, then retry.`;
}

export function formatRunnerAuthMessage(options: {
  runner: string;
  node?: string;
  detail?: string;
}): string {
  const target = options.node ? ` on ${options.node}` : '';
  const detail = options.detail ? redactAuthDiagnostic(options.detail) : '';
  return detail
    ? `Native runner ${options.runner}${target} requires authentication: ${detail}`
    : `Native runner ${options.runner}${target} requires authentication.`;
}

/** Structured auth refusal raised when a native runner CLI is not signed in. */
export class NativeRunnerAuthError extends Error {
  override readonly name = 'NativeRunnerAuthError';
  readonly code = RUNNER_AUTH_REQUIRED_CODE;
  readonly runner: string;
  readonly node?: string;
  readonly loginCommand: string;
  readonly userAction: string;
  readonly detail?: string;

  constructor(options: RunnerAuthErrorOptions) {
    const detail = options.detail ? redactAuthDiagnostic(options.detail) : undefined;
    super(
      formatRunnerAuthMessage({ runner: options.runner, node: options.node, detail }),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.runner = options.runner;
    this.node = options.node;
    this.detail = detail;
    this.loginCommand = formatRunnerLoginCommand(options.runner, options.login);
    this.userAction = formatRunnerAuthUserAction(options.runner, options.node, options.login);
  }
}

export function isNativeRunnerAuthError(
  error: unknown,
): error is Error & { code: typeof RUNNER_AUTH_REQUIRED_CODE; userAction?: string } {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code?: unknown }).code === RUNNER_AUTH_REQUIRED_CODE
  );
}

function stripAcpPrefix(message: string): string {
  return message.replace(/^ACP request failed \(-32000\):\s*/u, '').trim();
}

function extractAttachedLines(error: unknown): string[] {
  if (!error || typeof error !== 'object') return [];
  const candidate = error as {
    stderrTail?: unknown;
    stdoutLines?: unknown;
    diagnosticLines?: unknown;
  };
  const lines: string[] = [];
  for (const list of [candidate.stderrTail, candidate.stdoutLines, candidate.diagnosticLines]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) lines.push(item);
      }
    }
  }
  return lines;
}

function matchAuthLine(lines: readonly string[]): string | undefined {
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(line))) {
      return redactAuthDiagnostic(stripAcpPrefix(line));
    }
  }
  return undefined;
}

/**
 * Inspect a structured error, its cause chain, and terminal stderr/stdout diagnostics
 * from an exited native runner process for an unauthenticated / sign-in-required failure.
 */
export function detectNativeAuthFailureDetail(input: NativeAuthFailureInput): string | undefined {
  const queue: Array<{ value: unknown; depth: number }> = [];
  if (input.error !== undefined) queue.push({ value: input.error, depth: 0 });
  const candidateLines: string[] = [];

  while (queue.length > 0) {
    const { value, depth } = queue.shift()!;
    if (value instanceof NativeRunnerAuthError) {
      return value.detail ?? redactAuthDiagnostic(value.message);
    }
    if (isNativeRunnerAuthError(value)) {
      return redactAuthDiagnostic(value.message);
    }
    if (value instanceof AcpRpcError && value.code === ACP_AUTH_REQUIRED_CODE) {
      return redactAuthDiagnostic(stripAcpPrefix(value.message));
    }
    if (typeof value === 'string') {
      candidateLines.push(value);
      continue;
    }
    if (value instanceof Error) {
      candidateLines.push(value.message);
      candidateLines.push(...extractAttachedLines(value));
      if (depth < MAX_CAUSE_DEPTH) {
        if (value.cause !== undefined) queue.push({ value: value.cause, depth: depth + 1 });
        if (value instanceof AggregateError) {
          for (const nested of value.errors) queue.push({ value: nested, depth: depth + 1 });
        }
      }
    } else if (value && typeof value === 'object') {
      candidateLines.push(...extractAttachedLines(value));
    }
  }

  if (input.stderrTail) candidateLines.push(...input.stderrTail);
  if (input.stdoutLines) candidateLines.push(...input.stdoutLines);

  return matchAuthLine(candidateLines);
}
