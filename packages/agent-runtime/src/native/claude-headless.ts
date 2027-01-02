import { createRequire } from 'node:module';

import type { NativeSessionTool } from '@farmslot/protocol';

import {
  blindNoSkills,
  modelQuestionsOffByRunner,
  noSkillsArgsByRunner,
} from './model-questions.js';
import type { NativeAdapterOptions } from './types.js';

const { claudeOperatorInstructionSettings } = createRequire(import.meta.url)(
  '../../scripts/workspace-trust.cjs',
) as {
  claudeOperatorInstructionSettings: (env: NodeJS.ProcessEnv) => { claudeMdExcludes?: string[] };
};

/** Headless turns cannot leave work waiting for a notification after they return. */
export function claudeHeadlessEnvironment(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    // MCP tasks are separate from automatic tool-call backgrounding, including in stream-json.
    CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: '1',
  };
}

// The background-task switch excludes Monitor. Remove that tool as well.
// https://code.claude.com/docs/en/env-vars#variables
export function claudeHeadlessDisallowedTools(modelQuestions?: 'off'): string[] {
  return [
    'Monitor',
    ...(modelQuestions === 'off' ? modelQuestionsOffByRunner.claude.args.slice(1) : []),
  ];
}

/** Every Claude tool that runs a command, fetches the web, or opens a file by path; an MCP server may offer more. */
const GUARDED_TOOLS =
  'Bash|PowerShell|Monitor|Read|Write|Edit|MultiEdit|NotebookEdit|Glob|Grep|LSP|WebSearch|WebFetch|mcp__.*';

/**
 * A blind trial's host /tmp guard as a PreToolUse hook. `--settings` applies whatever setting
 * sources the worker loads, and outranks a `disableAllHooks` in the operator's or the project's.
 */
export function claudeBlindGuardArgs(env: NodeJS.ProcessEnv = {}): string[] {
  const guard = env.FARMSLOT_BLIND_CLAUDE_GUARD;
  if (!guard) return [];
  // This host's own Node: the worker's PATH may name a version manager that needs a project pin.
  const command = [process.execPath, guard]
    .map((part) => `'${part.replaceAll("'", `'\\''`)}'`)
    .join(' ');
  const PreToolUse = [{ matcher: GUARDED_TOOLS, hooks: [{ type: 'command', command }] }];
  return ['--settings', JSON.stringify({ disableAllHooks: false, hooks: { PreToolUse } })];
}

/**
 * The launch's `--settings`, once: Claude applies only the last one it is given. A blind reviewer
 * keeps the read-only review arguments, except that hooks stay on for the guard. A blind review
 * trial's worker also loads no skill and none of the operator's instructions. Claude applies the last
 * `--setting-sources`, so read-only arguments that name the operator's name none there instead: the
 * review sandbox denies the project's.
 */
export function claudePolicyArgs(
  options: Pick<NativeAdapterOptions, 'env' | 'filesystemPolicy'>,
  reviewArgs: readonly string[],
): string[] {
  const settingsArgs = claudeSettingsArgs(options, reviewArgs);
  if (!blindNoSkills(options.env)) return settingsArgs;
  const sources = settingsArgs.indexOf('--setting-sources') + 1;
  return [
    ...noSkillsArgsByRunner.claude,
    ...settingsArgs.map((arg, index) => (sources && index === sources ? '' : arg)),
  ];
}

function claudeSettingsArgs(
  options: Pick<NativeAdapterOptions, 'env' | 'filesystemPolicy'>,
  reviewArgs: readonly string[],
): string[] {
  const guardArgs = claudeBlindGuardArgs(options.env);
  const added = {
    ...(guardArgs.length ? JSON.parse(guardArgs[1]!) : {}),
    ...claudeOperatorInstructionSettings(options.env ?? {}),
  };
  const base = options.filesystemPolicy ? reviewArgs : [];
  if (!Object.keys(added).length) return [...base];
  const settings = base.indexOf('--settings') + 1;
  if (!settings) return [...base, '--settings', JSON.stringify(added)];
  const merged = { ...JSON.parse(base[settings]!), ...added };
  return base.map((arg, index) => (index === settings ? JSON.stringify(merged) : arg));
}

/** Extract structured error text and metadata from a failed Claude stream-json `result` frame. */
export function extractClaudeResultError(
  message: Record<string, unknown>,
  turnAssistantError: unknown,
): { text: string; metadata: Record<string, unknown> } {
  const errors = Array.isArray(message.errors)
    ? message.errors.filter((error): error is string => typeof error === 'string')
    : [];
  const structuredErrors = Array.isArray(message.errors)
    ? message.errors.filter((entry) => entry && typeof entry === 'object')
    : [];
  const rawError = message.error ?? turnAssistantError;
  const statusCode = [
    message.http_status_code,
    message.httpStatusCode,
    message.status_code,
    message.statusCode,
    message.status,
  ].find((value): value is number => typeof value === 'number');
  const code = [
    message.error_code,
    message.errorCode,
    message.code,
    message.error_type,
    message.errorType,
    typeof rawError === 'string' ? rawError : undefined,
  ].find(
    (value): value is string | number => typeof value === 'string' || typeof value === 'number',
  );
  const metadata: Record<string, unknown> = {
    subtype: message.subtype,
    ...(statusCode !== undefined ? { httpStatusCode: statusCode } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(rawError !== undefined ? { error: rawError } : {}),
    ...(structuredErrors.length ? { errors: structuredErrors } : {}),
  };
  const text =
    (typeof message.result === 'string' && message.result) ||
    errors.join('\n') ||
    'Native runner reported a failed turn';
  return { text, metadata };
}

/** What a Claude Code tool call does: its kind, command line and files. */
export function claudeToolKind(
  name: string,
  input: unknown,
): Pick<NativeSessionTool, 'kind' | 'command' | 'paths'> {
  const value =
    input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const path = [value.file_path, value.notebook_path, value.path].find(
    (item): item is string => typeof item === 'string',
  );
  const paths = path ? { paths: [path] } : {};
  switch (name) {
    case 'Bash':
      return {
        kind: 'command',
        ...(typeof value.command === 'string' ? { command: value.command } : {}),
      };
    case 'Read':
      return { kind: 'file-read', ...paths };
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { kind: 'file-edit', ...paths };
    case 'Grep':
    case 'Glob':
      return { kind: 'search', ...paths };
    case 'WebFetch':
    case 'WebSearch':
      return { kind: 'web' };
    default:
      return { kind: 'other' };
  }
}
