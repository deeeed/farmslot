import {
  inferSubagentActivityFromTool,
  isSubagentToolCall,
  type NativeSessionSubagentUsage,
} from '@farmslot/protocol';

import type { NativeEventInput } from './types.js';

const SUBAGENT_LABEL_MAX_CHARS = 64;
const SUBAGENT_DESCRIPTION_MAX_CHARS = 160;

type JsonRecord = Record<string, unknown>;

function truncatePreview(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

interface ActiveClaudeTool {
  name: string;
  input?: unknown;
  asyncSubagent?: boolean;
  label?: string;
  agentType?: string;
  model?: string;
  modelInherited?: boolean;
  description?: string;
  startedAtMs: number;
}

interface ActiveBackgroundSubagent {
  id: string;
  spawnToolCallId: string;
  childSessionId?: string;
  label: string;
  agentType?: string;
  model?: string;
  modelInherited?: boolean;
  description?: string;
  startedAtMs: number;
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractStructuredBackgroundChildId(value: unknown): string | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  return (
    nonEmptyString(rec.backgroundTaskId) ??
    nonEmptyString(rec.background_task_id) ??
    nonEmptyString(rec.agentId) ??
    nonEmptyString(rec.agent_id) ??
    nonEmptyString(rec.task_id) ??
    nonEmptyString(rec.taskId)
  );
}

function extractBackgroundChildId(content: unknown, toolUseResult?: unknown): string | undefined {
  return (
    extractStructuredBackgroundChildId(toolUseResult) ?? extractStructuredBackgroundChildId(content)
  );
}

function parseSystemUsage(rawUsage: unknown): {
  usage?: NativeSessionSubagentUsage;
  durationMs?: number;
} {
  const rec = asRecord(rawUsage);
  const totalTokens = finiteNonNegative(rec?.total_tokens ?? rec?.totalTokens);
  const durationMs = finiteNonNegative(rec?.duration_ms ?? rec?.durationMs);
  const costUsd = finiteNonNegative(rec?.cost_usd ?? rec?.costUsd);
  const usage: NativeSessionSubagentUsage | undefined =
    totalTokens !== undefined || costUsd !== undefined
      ? {
          ...(totalTokens !== undefined ? { tokens: Math.round(totalTokens) } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          usageIncludedInParent: true,
        }
      : undefined;
  return { usage, durationMs };
}

export interface ClaudeSubagentTracker {
  setParentModel(model: unknown): void;
  getParentModel(): string | undefined;
  emitToolUse(
    tool: JsonRecord,
    toolKind: (name: string, input: unknown) => Record<string, unknown>,
  ): void;
  emitToolResult(result: JsonRecord, toolUseResult?: unknown): void;
  onSystemMessage(message: JsonRecord): boolean;
  clearTurnTools(): void;
  close(): void;
}

class ClaudeSubagentTrackerImpl implements ClaudeSubagentTracker {
  private parentModel?: string;
  private readonly activeTools = new Map<string, ActiveClaudeTool>();
  private readonly backgroundSubagents = new Map<string, ActiveBackgroundSubagent>();

  constructor(
    initialModel: string | undefined,
    private readonly publish: (event: NativeEventInput) => void,
  ) {
    this.parentModel = nonEmptyString(initialModel);
  }

  private findBackgroundByTaskId(taskId: string): ActiveBackgroundSubagent | undefined {
    for (const child of this.backgroundSubagents.values()) {
      if (
        child.childSessionId === taskId ||
        child.id === taskId ||
        child.spawnToolCallId === taskId
      ) {
        return child;
      }
    }
    return undefined;
  }

  private emitBackgroundCompletion(
    child: ActiveBackgroundSubagent,
    failed: boolean,
    usage?: NativeSessionSubagentUsage,
    elapsedMs?: number,
  ): void {
    this.backgroundSubagents.delete(child.spawnToolCallId);
    this.publish({
      type: failed ? 'subagent.failed' : 'subagent.completed',
      nativeId: child.id,
      subagent: {
        id: child.id,
        ...(child.childSessionId ? { childSessionId: child.childSessionId } : {}),
        spawnToolCallId: child.spawnToolCallId,
        label: child.label,
        ...(child.agentType ? { agentType: child.agentType } : {}),
        ...(child.model ? { model: child.model } : {}),
        ...(child.modelInherited ? { modelInherited: true } : {}),
        ...(child.description ? { description: child.description } : {}),
        async: true,
        elapsedMs: elapsedMs ?? Math.max(0, Date.now() - child.startedAtMs),
        ...(usage ? { usage } : {}),
      },
    });
  }

  setParentModel(model: unknown): void {
    const normalized = nonEmptyString(model);
    if (normalized) this.parentModel = normalized;
  }

  getParentModel(): string | undefined {
    return this.parentModel;
  }

  emitToolUse(
    tool: JsonRecord,
    toolKind: (name: string, input: unknown) => Record<string, unknown>,
  ): void {
    const toolId = nonEmptyString(tool.id);
    if (!toolId || this.activeTools.has(toolId)) return;
    const toolName = typeof tool.name === 'string' ? tool.name : 'Claude tool';
    const input = tool.input;
    const inputRec = asRecord(input);
    const asyncSubagent =
      isSubagentToolCall({ name: toolName }) && inputRec?.run_in_background === true;
    const rawModel = nonEmptyString(inputRec?.model) ?? nonEmptyString(inputRec?.Model);
    const modelInherited = !rawModel || rawModel.toLowerCase() === 'inherit';
    const rawResolvedModel = modelInherited ? this.parentModel : rawModel;
    const resolvedModel = rawResolvedModel
      ? truncatePreview(rawResolvedModel, SUBAGENT_LABEL_MAX_CHARS)
      : undefined;
    const rawLabel =
      nonEmptyString(inputRec?.description) ??
      nonEmptyString(inputRec?.name) ??
      nonEmptyString(inputRec?.subagent_type) ??
      toolName;
    const label = truncatePreview(rawLabel, SUBAGENT_LABEL_MAX_CHARS);
    const rawAgentType = nonEmptyString(inputRec?.subagent_type);
    const agentType = rawAgentType
      ? truncatePreview(rawAgentType, SUBAGENT_LABEL_MAX_CHARS)
      : undefined;
    const rawDescription = nonEmptyString(inputRec?.prompt);
    const boundedDesc = rawDescription
      ? truncatePreview(rawDescription, SUBAGENT_DESCRIPTION_MAX_CHARS)
      : undefined;
    const description = boundedDesc && boundedDesc !== label ? boundedDesc : undefined;
    const startedAtMs = Date.now();
    this.activeTools.set(toolId, {
      name: toolName,
      input,
      asyncSubagent,
      label,
      agentType,
      model: resolvedModel,
      modelInherited,
      description,
      startedAtMs,
    });
    this.publish({
      type: 'tool.started',
      nativeId: toolId,
      tool: {
        name: toolName,
        input,
        ...toolKind(typeof tool.name === 'string' ? tool.name : '', input),
      },
      data: tool,
    });
    if (!asyncSubagent) return;
    const bg: ActiveBackgroundSubagent = {
      id: toolId,
      spawnToolCallId: toolId,
      label,
      agentType,
      model: resolvedModel,
      modelInherited,
      description,
      startedAtMs,
    };
    this.backgroundSubagents.set(toolId, bg);
    this.publish({
      type: 'subagent.started',
      nativeId: toolId,
      subagent: {
        id: toolId,
        spawnToolCallId: toolId,
        label,
        ...(agentType ? { agentType } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(modelInherited ? { modelInherited: true } : {}),
        ...(description ? { description } : {}),
        currentActivity: 'Generating',
        async: true,
      },
    });
  }

  emitToolResult(result: JsonRecord, toolUseResult?: unknown): void {
    const toolId = nonEmptyString(result.tool_use_id);
    if (!toolId) return;
    const tracked = this.activeTools.get(toolId);
    if (!tracked) return;
    this.activeTools.delete(toolId);
    if (!tracked.asyncSubagent) {
      // A synchronous subagent's structured result names the child transcript it wrote.
      const childSessionId = isSubagentToolCall({ name: tracked.name })
        ? extractStructuredBackgroundChildId(
            toolUseResult ?? result.toolUseResult ?? result.tool_use_result,
          )
        : undefined;
      this.publish({
        type: 'tool.completed',
        nativeId: toolId,
        tool: {
          name: tracked.name,
          output: result.content,
          status: result.is_error === true ? 'failed' : 'completed',
        },
        data: childSessionId ? { ...result, childSessionId } : result,
      });
      return;
    }
    const bg = this.backgroundSubagents.get(toolId);
    if (result.is_error === true) {
      this.publish({
        type: 'tool.completed',
        nativeId: toolId,
        tool: { name: tracked.name, output: result.content, status: 'failed' },
        data: result,
      });
      if (bg) this.emitBackgroundCompletion(bg, true);
      return;
    }
    const childSessionId = extractBackgroundChildId(
      result.content,
      toolUseResult ?? result.toolUseResult ?? result.tool_use_result,
    );
    this.publish({
      type: 'tool.completed',
      nativeId: toolId,
      tool: { name: tracked.name, output: result.content, status: 'completed' },
      data: { ...result, asyncSubagent: true, ...(childSessionId ? { childSessionId } : {}) },
    });
    if (bg && childSessionId) {
      bg.childSessionId = childSessionId;
      this.publish({
        type: 'subagent.updated',
        nativeId: bg.id,
        subagent: {
          id: bg.id,
          childSessionId,
          spawnToolCallId: bg.spawnToolCallId,
          label: bg.label,
          ...(bg.agentType ? { agentType: bg.agentType } : {}),
          ...(bg.model ? { model: bg.model } : {}),
          ...(bg.modelInherited ? { modelInherited: true } : {}),
          currentActivity: 'Generating',
          async: true,
        },
      });
    }
  }

  private matchAndBindBackground(
    taskId: string | undefined,
    toolUseId: string | undefined,
  ): ActiveBackgroundSubagent | undefined {
    const bg =
      (toolUseId ? this.findBackgroundByTaskId(toolUseId) : undefined) ??
      (taskId ? this.findBackgroundByTaskId(taskId) : undefined);
    if (bg && taskId && bg.childSessionId !== taskId) {
      bg.childSessionId = taskId;
    }
    return bg;
  }

  onSystemMessage(message: JsonRecord): boolean {
    const subtype = nonEmptyString(message.subtype);
    if (
      subtype !== 'task_started' &&
      subtype !== 'task_notification' &&
      subtype !== 'task_progress'
    ) {
      return false;
    }
    const taskId = nonEmptyString(message.task_id) ?? nonEmptyString(message.taskId);
    const toolUseId = nonEmptyString(message.tool_use_id) ?? nonEmptyString(message.toolUseId);
    const bg = this.matchAndBindBackground(taskId, toolUseId);
    if (!bg) return false;
    const { usage, durationMs } = parseSystemUsage(message.usage);
    if (subtype === 'task_started' || subtype === 'task_progress') {
      const lastToolName = nonEmptyString(message.last_tool_name);
      this.publish({
        type: 'subagent.updated',
        nativeId: bg.id,
        subagent: {
          id: bg.id,
          ...(bg.childSessionId ? { childSessionId: bg.childSessionId } : {}),
          spawnToolCallId: bg.spawnToolCallId,
          label: bg.label,
          ...(bg.agentType ? { agentType: bg.agentType } : {}),
          ...(bg.model ? { model: bg.model } : {}),
          ...(bg.modelInherited ? { modelInherited: true } : {}),
          currentActivity: lastToolName
            ? inferSubagentActivityFromTool({ name: lastToolName })
            : 'Generating',
          async: true,
          ...(usage ? { usage } : {}),
        },
      });
      return true;
    }
    const status = nonEmptyString(message.status)?.toLowerCase();
    this.emitBackgroundCompletion(
      bg,
      status === 'failed' || status === 'error' || status === 'stopped',
      usage,
      durationMs,
    );
    return true;
  }

  clearTurnTools(): void {
    this.activeTools.clear();
  }

  close(): void {
    this.activeTools.clear();
    this.backgroundSubagents.clear();
  }
}

/**
 * Tracks synchronous and `run_in_background: true` Claude subagents (`Agent`/`Task`),
 * preserving tool names on `tool_result`, resolving inherited parent model, and folding
 * background task notifications into normalized `subagent.*` events.
 */
export function createClaudeSubagentTracker(options: {
  initialModel?: string;
  publish: (event: NativeEventInput) => void;
}): ClaudeSubagentTracker {
  return new ClaudeSubagentTrackerImpl(options.initialModel, options.publish);
}
