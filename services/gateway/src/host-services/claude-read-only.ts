// One-shot `claude -p` on the host's own subscription login, with nothing the model can act with.
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { resolveDebriefScrubOptions, scrubDebriefText } from '@farmslot/handoff';
import { isRecord } from '@farmslot/protocol';

import { EXEC_TIMEOUT_EXIT_CODE, execFileArgv } from '../core/exec.js';
import type { LLMCallResult } from '../llm/index.js';
import { captureHelperAttempt, observeHelperUsage } from '../runtime/agent-usage-context.js';

/** Any of these would bill an API key or another gateway instead of the subscription login. */
const PAID_ROUTE_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];

/**
 * `--tools ""` removes only the built-in tools. MCP servers, hooks, plugins, skills and memory
 * files come from the operator's settings, so those are switched off as well.
 */
const READ_ONLY_ARGS = [
  '--tools',
  '',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--disable-slash-commands',
  '--no-session-persistence',
];

/** Its message is bounded and redacted, so callers may log it. */
export class ClaudeReadOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeReadOnlyError';
  }
}

function safeDiagnostic(text: string): string {
  // Redacted before it is cut, so a cut cannot hide half of a denied value.
  const clean = scrubDebriefText(text.trim(), {
    scrub: resolveDebriefScrubOptions(),
    tokens: { home: homedir() },
  });
  return clean?.slice(0, 300) ?? 'diagnostic withheld';
}

export interface ClaudeReadOnlyCall {
  model: string;
  prompt: string;
  usageRole: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Defaults to `claude` on the gateway's PATH. */
  claudeBin?: string;
}

export function claudeReadOnlyArgv(model: string, claudeBin = 'claude'): string[] {
  return [
    'env',
    ...['CLAUDECODE', ...PAID_ROUTE_ENV].flatMap((name) => ['-u', name]),
    claudeBin,
    '-p',
    '--model',
    model,
    ...READ_ONLY_ARGS,
    '--output-format',
    'stream-json',
    '--verbose',
  ];
}

function events(stdout: string): Record<string, unknown>[] {
  return stdout.split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return [];
    try {
      const value: unknown = JSON.parse(line);
      return isRecord(value) ? [value] : [];
    } catch (error) {
      // The stream is also read while its last line is still being written.
      if (!(error instanceof SyntaxError)) throw error;
      return [];
    }
  });
}

const isInit = (event: Record<string, unknown>) =>
  event.type === 'system' && event.subtype === 'init';

/** Why the CLI's own start receipt is not a tool-free subscription session. */
export function readOnlyViolation(init: Record<string, unknown> | undefined): string | undefined {
  if (!init) return 'the CLI reported no session start';
  for (const key of ['tools', 'mcp_servers']) {
    const value = init[key];
    if (!Array.isArray(value)) return `the CLI did not report its ${key}`;
    if (value.length) return `the CLI started with ${value.length} ${key}`;
  }
  if (init.apiKeySource !== 'none') return 'the CLI is not on the subscription login';
  return undefined;
}

function observeUsage(result: Record<string, unknown>, model: string): void {
  const usage = isRecord(result.usage) ? result.usage : {};
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const parts = [
    count(usage.input_tokens),
    count(usage.output_tokens),
    count(usage.cache_read_input_tokens),
    count(usage.cache_creation_input_tokens),
  ];
  observeHelperUsage(
    {
      actualModel: model,
      turns: count(result.num_turns),
      inputTokens: parts[0],
      outputTokens: parts[1],
      cacheRead: parts[2],
      cacheCreation: parts[3],
      totalTokens: parts.every((part) => part !== undefined)
        ? parts.reduce<number>((sum, part) => sum + (part ?? 0), 0)
        : undefined,
      costUsd: count(result.total_cost_usd),
    },
    typeof result.session_id === 'string' ? result.session_id : undefined,
  );
}

async function run(call: ClaudeReadOnlyCall): Promise<LLMCallResult> {
  const startedAt = Date.now();
  // An empty working directory: no project instructions or files are in reach.
  const cwd = await mkdtemp(path.join(tmpdir(), 'farmslot-claude-read-only-'));
  const controller = new AbortController();
  let head: string | undefined = '';
  let violation: string | undefined;
  try {
    const result = await execFileArgv(claudeReadOnlyArgv(call.model, call.claudeBin), {
      cwd,
      stdin: call.prompt,
      timeout: call.timeoutMs,
      signal: call.signal ? AbortSignal.any([call.signal, controller.signal]) : controller.signal,
      maxBuffer: 4 * 1024 * 1024,
      // The start receipt precedes the first model request, so a session with tools stops there.
      onOutput: (stream, data) => {
        if (head === undefined || stream !== 'stdout') return;
        head += data;
        const init = events(head).find(isInit);
        if (!init) return;
        head = undefined;
        violation = readOnlyViolation(init);
        if (violation) controller.abort();
      },
    });
    if (violation) throw new ClaudeReadOnlyError(`Read-only Claude call refused: ${violation}.`);
    if (result.exitCode === EXEC_TIMEOUT_EXIT_CODE)
      throw new ClaudeReadOnlyError(
        `Read-only Claude call exceeded ${Math.round(call.timeoutMs / 1000)}s.`,
      );
    const output = events(result.stdout);
    const answer = output.filter((event) => event.type === 'result').at(-1);
    if (result.exitCode !== 0 || answer?.is_error !== false || typeof answer.result !== 'string') {
      const reason = typeof answer?.result === 'string' ? answer.result : result.stderr;
      throw new ClaudeReadOnlyError(
        `Read-only Claude call failed (exit ${result.exitCode}): ${safeDiagnostic(reason)}`,
      );
    }
    const init = output.find(isInit);
    violation = readOnlyViolation(init);
    if (violation) throw new ClaudeReadOnlyError(`Read-only Claude call refused: ${violation}.`);
    const model = typeof init?.model === 'string' ? init.model : call.model;
    observeUsage(answer, model);
    return {
      text: answer.result,
      usage: { provider: 'cli:claude', model, durationMs: Date.now() - startedAt },
    };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Sends one prompt to Claude on the subscription login; the session has no tools of any kind. */
export function callClaudeReadOnly(call: ClaudeReadOnlyCall): Promise<LLMCallResult> {
  return captureHelperAttempt(
    {
      runner: 'claude',
      model: call.model,
      role: call.usageRole,
      source: 'provider-response',
    },
    () => run(call),
  );
}
