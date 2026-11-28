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
  profileId?: string;
  accountLabel?: string;
  login?: RunnerLoginSpec;
  detail?: string;
  cause?: unknown;
}

export interface NativeAuthFailureInput {
  error?: unknown;
}

const MAX_DIAGNOSTIC_LENGTH = 240;
const MAX_CAUSE_DEPTH = 4;

const redactor = new NativeStderrCapture({});

/** Redact secrets, strip ANSI sequences, and bound diagnostic text length. */
export function redactAuthDiagnostic(text: string): string {
  const cleaned = redactor.redact(text).replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= MAX_DIAGNOSTIC_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)}…`;
}

/** Format redacted terminal stderr/stdout lines strictly as explanatory text (never as auth classification). */
export function formatTerminalDiagnostics(
  stderrTail?: readonly string[],
  stdoutLines?: readonly string[],
): string | undefined {
  for (const list of [stderrTail, stdoutLines]) {
    if (!list?.length) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      const line = list[i]?.trim();
      if (line) return redactAuthDiagnostic(line);
    }
  }
  return undefined;
}

export function formatRunnerLoginCommand(runner: string, login?: RunnerLoginSpec): string {
  if (!login) return `${runner} login`;
  return [login.binary, ...login.loginArgs].filter(Boolean).join(' ');
}

function formatAccountSubject(runner: string, profileId?: string, accountLabel?: string): string {
  if (profileId) return `${runner} profile "${profileId}"`;
  if (accountLabel) return `${runner} account "${accountLabel}"`;
  return runner;
}

export function formatRunnerAuthUserAction(
  runner: string,
  node?: string,
  login?: RunnerLoginSpec,
  options?: { profileId?: string; accountLabel?: string },
): string {
  const subject = formatAccountSubject(runner, options?.profileId, options?.accountLabel);
  const target = node ? ` on ${node}` : '';
  const command = formatRunnerLoginCommand(runner, login);
  if (login && login.loginArgs.length === 0) {
    return `Sign in to ${subject}${target} by running \`${command}\` and \`/login\`, then retry.`;
  }
  return `Sign in to ${subject}${target} by running \`${command}\`, then retry.`;
}

function stripFormattedAuthPrefix(message: string): string {
  const match = message.match(/^Native runner .+ requires authentication(?::\s*([\s\S]*)|\.)?$/iu);
  if (!match) return message;
  return (match[1] ?? '').trim();
}

export function formatRunnerAuthMessage(options: {
  runner: string;
  node?: string;
  profileId?: string;
  accountLabel?: string;
  detail?: string;
}): string {
  const subject = formatAccountSubject(options.runner, options.profileId, options.accountLabel);
  const target = options.node ? ` on ${options.node}` : '';
  const stripped = options.detail ? stripFormattedAuthPrefix(options.detail) : '';
  const detail = stripped ? redactAuthDiagnostic(stripped) : '';
  return detail
    ? `Native runner ${subject}${target} requires authentication: ${detail}`
    : `Native runner ${subject}${target} requires authentication.`;
}

/** Structured auth refusal raised when a native runner CLI is not signed in. */
export class NativeRunnerAuthError extends Error {
  override readonly name = 'NativeRunnerAuthError';
  readonly code = RUNNER_AUTH_REQUIRED_CODE;
  readonly runner: string;
  readonly node?: string;
  readonly profileId?: string;
  readonly accountLabel?: string;
  readonly loginCommand: string;
  readonly userAction: string;
  readonly detail?: string;

  constructor(options: RunnerAuthErrorOptions) {
    const detail = options.detail ? redactAuthDiagnostic(options.detail) : undefined;
    super(
      formatRunnerAuthMessage({
        runner: options.runner,
        node: options.node,
        profileId: options.profileId,
        accountLabel: options.accountLabel,
        detail,
      }),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.runner = options.runner;
    this.node = options.node;
    this.profileId = options.profileId;
    this.accountLabel = options.accountLabel;
    this.detail = detail;
    this.loginCommand = formatRunnerLoginCommand(options.runner, options.login);
    this.userAction = formatRunnerAuthUserAction(options.runner, options.node, options.login, {
      profileId: options.profileId,
      accountLabel: options.accountLabel,
    });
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

/**
 * Extract structured native runner auth refusal details from a structured protocol error
 * (`NativeRunnerAuthError`, `code: 'RUNNER_AUTH_REQUIRED'`, or ACP `-32000`) and its cause chain.
 * Never derives auth status by regex-matching free-form stderr, stdout, or arbitrary error text.
 */
export function detectNativeAuthFailureDetail(input: NativeAuthFailureInput): string | undefined {
  const queue: Array<{ value: unknown; depth: number }> = [];
  if (input.error !== undefined) queue.push({ value: input.error, depth: 0 });

  while (queue.length > 0) {
    const { value, depth } = queue.shift()!;
    if (value instanceof NativeRunnerAuthError) {
      const stripped = value.detail ?? stripFormattedAuthPrefix(value.message);
      return redactAuthDiagnostic(stripped || 'CLI is not signed in');
    }
    if (isNativeRunnerAuthError(value)) {
      const stripped = stripFormattedAuthPrefix(value.message);
      return redactAuthDiagnostic(stripped || 'CLI is not signed in');
    }
    if (value instanceof AcpRpcError && value.code === ACP_AUTH_REQUIRED_CODE) {
      return redactAuthDiagnostic(stripAcpPrefix(value.message));
    }
    if (value instanceof Error && depth < MAX_CAUSE_DEPTH) {
      if (value.cause !== undefined) queue.push({ value: value.cause, depth: depth + 1 });
      if (value instanceof AggregateError) {
        for (const nested of value.errors) queue.push({ value: nested, depth: depth + 1 });
      }
    }
  }

  return undefined;
}
