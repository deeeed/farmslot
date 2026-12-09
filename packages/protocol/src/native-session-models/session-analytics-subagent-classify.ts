import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionSubagentMetric,
  NativeSessionSubagentUsage,
  NativeSessionTool,
} from '../rpc/native-session.js';

import { estimateNativeSessionCostUsd } from './session-analytics-pricing.js';

export const NATIVE_ANALYTICS_MAX_SUBAGENTS = 24;
export const SUBAGENT_LABEL_MAX_CHARS = 64;
export const SUBAGENT_DESCRIPTION_MAX_CHARS = 160;
export const SUBAGENT_ACTIVITY_MAX_CHARS = 48;

/**
 * True when a subagent should be treated as actively running in the given session state.
 * Async subagents remain active while the parent session is alive (including `idle` between turns);
 * legacy synchronous subagents require an active turn state so orphaned entries never stick.
 */
export function isSubagentActiveInSession(
  child: Pick<NativeSessionSubagentMetric, 'status' | 'async'>,
  sessionState?: NativeSessionInfo['state'],
): boolean {
  if (child.status !== 'running') return false;
  if (sessionState === 'closed' || sessionState === 'failed') return false;
  if (child.async === true) return true;
  return (
    sessionState === undefined ||
    sessionState === 'running' ||
    sessionState === 'waiting' ||
    sessionState === 'starting'
  );
}

/**
 * Exact allowlist of canonical subagent spawn/delegation tool names across runners.
 * Management/inspection tools (`manage_subagents`, `define_subagent`, `list_subagents`,
 * `send_message`, `kill_subagent`, `wait_agent`, `send_input`, `close_agent`) are
 * intentionally excluded so they never create false-positive subagent entries.
 */
const SUBAGENT_SPAWN_TOOL_NAMES = new Set([
  'agent',
  'task',
  'subagent',
  'sub_agent',
  'sub-agent',
  'invoke_subagent',
  'spawn_agent',
  'dispatch_agent',
  'run_subagent',
  'create_subagent',
  'launch_subagent',
  'start_subagent',
  'delegate_agent',
  'delegate_subagent',
]);

export function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function truncateLabel(text: string): string {
  return truncateText(text, SUBAGENT_LABEL_MAX_CHARS);
}

/** Extract the unqualified tool name from namespaced forms (`mcp__ns__tool`, `ns:tool`, `ns/tool`). */
function normalizeToolIdentifier(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return '';
  if (SUBAGENT_SPAWN_TOOL_NAMES.has(lower)) return lower;
  const afterDunder = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
  const afterColon = afterDunder.includes(':')
    ? afterDunder.slice(afterDunder.lastIndexOf(':') + 1)
    : afterDunder;
  return afterColon.includes('/') ? afterColon.slice(afterColon.lastIndexOf('/') + 1) : afterColon;
}

/**
 * True ONLY when a normalized tool call spawns/delegates a subagent.
 * Management tools (`manage_subagents`, `define_subagent`, `list_subagents`, `send_message`,
 * `kill_subagent`, `wait_agent`, `send_input`, `close_agent`) return `false`.
 */
export function isSubagentToolCall(tool: NativeSessionTool | undefined): boolean {
  const raw = tool?.name?.trim();
  if (!raw) return false;
  return SUBAGENT_SPAWN_TOOL_NAMES.has(normalizeToolIdentifier(raw));
}

/** Map a child tool invocation to a concise normalized phase label for live activity strips. */
export function inferSubagentActivityFromTool(tool: NativeSessionTool | undefined): string {
  if (tool?.kind === 'file-read') return 'Reading file';
  if (tool?.kind === 'file-edit') return 'Editing file';
  if (tool?.kind === 'command') return 'Running command';
  if (tool?.kind === 'search') return 'Searching';
  if (tool?.kind === 'web') return 'Browsing web';
  const name = normalizeToolIdentifier(tool?.name ?? '');
  if (!name) return 'Running tool';
  if (/(?:^|_)(?:read|view|cat|open)_?(?:file|doc|image)?$/.test(name) || name === 'read_file') {
    return 'Reading file';
  }
  if (
    /(?:^|_)(?:edit|write|patch|replace|create|delete)_?(?:file)?$/.test(name) ||
    name === 'apply_patch'
  ) {
    return 'Editing file';
  }
  if (
    name === 'bash' ||
    name === 'shell' ||
    name === 'exec' ||
    name === 'run_command' ||
    name === 'commandexecution' ||
    name === 'command_status'
  ) {
    return 'Running command';
  }
  if (/(?:grep|glob|find|search|ripgrep|list_dir|^ls$)/.test(name)) return 'Searching';
  if (/(?:web|fetch|url|browser|http)/.test(name)) return 'Browsing web';
  if (name === 'send_message') return 'Reporting';
  return 'Running tool';
}

export function extractSubagentLabel(tool: NativeSessionTool | undefined): string {
  const input = asRecord(tool?.input);
  const candidate =
    nonEmptyString(tool?.title) ??
    nonEmptyString(input?.role) ??
    nonEmptyString(input?.Role) ??
    nonEmptyString(input?.name) ??
    nonEmptyString(input?.description) ??
    nonEmptyString(input?.subagent_type) ??
    nonEmptyString(input?.TypeName) ??
    nonEmptyString(input?.prompt) ??
    nonEmptyString(input?.Prompt) ??
    nonEmptyString(tool?.name) ??
    'Subagent';
  return truncateLabel(candidate);
}

export function extractSubagentAgentType(tool: NativeSessionTool | undefined): string | undefined {
  const input = asRecord(tool?.input);
  const raw =
    nonEmptyString(input?.TypeName) ??
    nonEmptyString(input?.subagent_type) ??
    nonEmptyString(input?.agent_type) ??
    nonEmptyString(input?.agentType);
  return raw ? truncateLabel(raw) : undefined;
}

export function resolveModelSelection(
  rawModel: string | undefined,
  explicitInherited: boolean | undefined,
  parentModel: string | undefined,
  existing?: Pick<NativeSessionSubagentMetric, 'model' | 'modelInherited'>,
): { model?: string; modelInherited?: boolean } {
  const trimmed = nonEmptyString(rawModel);
  if (trimmed && trimmed.toLowerCase() !== 'inherit') {
    return {
      model: truncateLabel(trimmed),
      ...(explicitInherited === true ? { modelInherited: true } : {}),
    };
  }
  const wantsInherit =
    explicitInherited === true || trimmed?.toLowerCase() === 'inherit' || !existing?.model;
  if (wantsInherit) {
    const resolved = existing?.model ?? parentModel;
    return {
      ...(resolved ? { model: truncateLabel(resolved) } : {}),
      modelInherited: true,
    };
  }
  return {
    ...(existing?.model ? { model: existing.model } : {}),
    ...(existing?.modelInherited ? { modelInherited: true } : {}),
  };
}

export function extractToolModelSelection(
  event: NativeSessionEvent,
  parentModel: string | undefined,
  existing?: Pick<NativeSessionSubagentMetric, 'model' | 'modelInherited'>,
): { model?: string; modelInherited?: boolean } {
  const input = asRecord(event.tool?.input);
  const output = asRecord(event.tool?.output);
  const raw =
    nonEmptyString(output?.model) ?? nonEmptyString(input?.model) ?? nonEmptyString(input?.Model);
  return resolveModelSelection(raw, undefined, parentModel, existing);
}

export function extractSubagentDescription(
  tool: NativeSessionTool | undefined,
  label: string,
): string | undefined {
  const input = asRecord(tool?.input);
  const raw =
    nonEmptyString(input?.description) ??
    nonEmptyString(input?.prompt) ??
    nonEmptyString(input?.Prompt);
  if (!raw) return undefined;
  const bounded = truncateText(raw, SUBAGENT_DESCRIPTION_MAX_CHARS);
  return bounded === label ? undefined : bounded;
}

function firstFiniteNumber(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = finiteNonNegative(obj[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function optionalRounded(value: number | undefined): number | undefined {
  return value !== undefined ? Math.round(value) : undefined;
}

export function normalizeUsageObject(
  src: Record<string, unknown>,
): NativeSessionSubagentUsage | undefined {
  const usage = asRecord(src.usage) ?? src;
  const inputTokens = optionalRounded(firstFiniteNumber(usage, ['inputTokens', 'input_tokens']));
  const outputTokens = optionalRounded(firstFiniteNumber(usage, ['outputTokens', 'output_tokens']));
  const cacheReadTokens = optionalRounded(
    firstFiniteNumber(usage, ['cacheReadTokens', 'cache_read_tokens', 'cache_read_input_tokens']),
  );
  const cacheWriteTokens = optionalRounded(
    firstFiniteNumber(usage, [
      'cacheWriteTokens',
      'cache_write_tokens',
      'cache_creation_input_tokens',
    ]),
  );
  const reasoningTokens = optionalRounded(
    firstFiniteNumber(usage, ['reasoningTokens', 'thoughtTokens', 'thought_tokens']),
  );
  const explicitTotal = optionalRounded(
    firstFiniteNumber(usage, ['tokens', 'totalTokens', 'total_tokens']),
  );
  const tokens =
    explicitTotal ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
      : undefined);
  const costUsd = firstFiniteNumber(usage, [
    'costUsd',
    'cost_usd',
    'totalCostUsd',
    'total_cost_usd',
  ]);
  const costEstimated =
    typeof usage.costEstimated === 'boolean'
      ? usage.costEstimated
      : typeof src.costEstimated === 'boolean'
        ? src.costEstimated
        : undefined;
  const usageIncludedInParent =
    typeof usage.usageIncludedInParent === 'boolean'
      ? usage.usageIncludedInParent
      : typeof src.usageIncludedInParent === 'boolean'
        ? src.usageIncludedInParent
        : undefined;
  const result: NativeSessionSubagentUsage = {};
  if (tokens !== undefined) result.tokens = tokens;
  if (inputTokens !== undefined) result.inputTokens = inputTokens;
  if (outputTokens !== undefined) result.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) result.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) result.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens;
  if (costUsd !== undefined) result.costUsd = costUsd;
  if (Object.keys(result).length === 0) return undefined;
  if (costEstimated !== undefined) result.costEstimated = costEstimated;
  if (usageIncludedInParent !== undefined) result.usageIncludedInParent = usageIncludedInParent;
  return result;
}

export function extractSubagentUsageFromToolEvent(
  event: NativeSessionEvent,
): NativeSessionSubagentUsage | undefined {
  for (const src of [asRecord(event.tool?.output), asRecord(event.data)]) {
    if (!src) continue;
    const normalized = normalizeUsageObject(src);
    if (normalized) return normalized;
  }
  return undefined;
}

export function mergeUsageFields(
  existing: NativeSessionSubagentMetric | undefined,
  incoming: NativeSessionSubagentUsage | undefined,
): Partial<NativeSessionSubagentMetric> {
  const incomingHasTokens =
    incoming?.tokens !== undefined ||
    incoming?.inputTokens !== undefined ||
    incoming?.outputTokens !== undefined;
  const tokens = incoming?.tokens ?? existing?.tokens;
  const inputTokens = incoming?.inputTokens ?? existing?.inputTokens;
  const outputTokens = incoming?.outputTokens ?? existing?.outputTokens;
  const cacheReadTokens = incoming?.cacheReadTokens ?? existing?.cacheReadTokens;
  const cacheWriteTokens = incoming?.cacheWriteTokens ?? existing?.cacheWriteTokens;
  const reasoningTokens = incoming?.reasoningTokens ?? existing?.reasoningTokens;
  // Never keep a stale cost estimate when a newer cumulative token snapshot omits cost.
  const costUsd =
    incoming?.costUsd !== undefined
      ? incoming.costUsd
      : incomingHasTokens
        ? undefined
        : existing?.costUsd;
  const costEstimated =
    incoming?.costUsd !== undefined
      ? incoming.costEstimated
      : incomingHasTokens
        ? undefined
        : existing?.costEstimated;
  const usageIncludedInParent = incoming?.usageIncludedInParent ?? existing?.usageIncludedInParent;
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costEstimated !== undefined ? { costEstimated } : {}),
    ...(usageIncludedInParent !== undefined ? { usageIncludedInParent } : {}),
  };
}

export function computeElapsedMs(
  startedAt: string | undefined,
  endedAt: string | undefined,
  explicitMs: number | undefined,
): number | undefined {
  const direct = finiteNonNegative(explicitMs);
  if (direct !== undefined) return Math.round(direct);
  if (!startedAt || !endedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.round(end - start);
}

export function resolveChildSubagentMetric(
  child: NativeSessionSubagentMetric,
  parentModel: string | undefined,
  fallbackAt: string | undefined,
): { metric: NativeSessionSubagentMetric; costWasEstimated: boolean } {
  const needsInheritModel = !child.model || child.model.toLowerCase() === 'inherit';
  const resolvedModel = needsInheritModel ? parentModel : child.model;
  const modelInherited =
    child.modelInherited === true || (needsInheritModel && resolvedModel !== undefined);
  let costUsd = child.costUsd;
  let costWasEstimated = child.costEstimated === true;
  if (
    costUsd === undefined &&
    resolvedModel &&
    (child.inputTokens !== undefined || child.outputTokens !== undefined)
  ) {
    const estimated = estimateNativeSessionCostUsd(
      resolvedModel,
      {
        inputTokens: child.inputTokens ?? 0,
        outputTokens: child.outputTokens ?? 0,
        cacheReadTokens: child.cacheReadTokens ?? 0,
        cacheWriteTokens: child.cacheWriteTokens ?? 0,
      },
      child.completedAt ?? child.startedAt ?? fallbackAt,
    );
    if (estimated !== undefined && Number.isFinite(estimated)) {
      costUsd = estimated;
      costWasEstimated = true;
    }
  }
  const metric: NativeSessionSubagentMetric = {
    ...child,
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(modelInherited ? { modelInherited: true } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costWasEstimated && costUsd !== undefined ? { costEstimated: true } : {}),
  };
  return { metric, costWasEstimated };
}
