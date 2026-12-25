import {
  inferSubagentActivityFromTool,
  isSubagentToolCall,
  type NativeSessionSubagentUsage,
  type NativeSessionTool,
} from '@farmslot/protocol';

import {
  buildUsageFromTranscriptSummary,
  createIncrementalTranscriptReader,
  extractAcpSubagentSpawnResult,
  type IncrementalTranscriptReader,
} from './acp-subagent-transcript.js';
import { reportTimerFailure } from './timer-failure.js';
import type { NativeEventInput } from './types.js';

export {
  type AcpSubagentSpawnResult,
  type AntigravityTranscriptStepUsage,
  type AntigravityTranscriptSummary,
  defaultAllowedTranscriptRoots,
  extractAcpSubagentSpawnResult,
  readAntigravityTranscriptSummary,
} from './acp-subagent-transcript.js';

const DEFAULT_SUBAGENT_POLL_INTERVAL_MS = 2_000;
const CLOSE_POLL_TIMEOUT_MS = 1_500;
const SUBAGENT_LABEL_MAX_CHARS = 64;
const SUBAGENT_DESC_MAX_CHARS = 160;

interface PendingSpawnInfo {
  toolCallId: string;
  tool: NativeSessionTool;
  startedAtMs: number;
}

interface TrackedChildSubagent {
  id: string;
  spawnToolCallId: string;
  label: string;
  agentType?: string;
  model?: string;
  modelInherited?: boolean;
  description?: string;
  transcriptPath?: string;
  reader?: IncrementalTranscriptReader;
  startedAtMs: number;
  lastActivity?: string;
  lastSignature?: string;
  lastUsage?: NativeSessionSubagentUsage;
  lastModel?: string;
}

interface ChildEventExtra {
  model?: string;
  modelInherited?: boolean;
  currentActivity?: string;
  usage?: NativeSessionSubagentUsage;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractSpawnMetadata(tool: NativeSessionTool, parentModel: string | undefined) {
  const input = asRecord(tool.input);
  const rawLabel =
    nonEmptyString(input?.Role) ??
    nonEmptyString(input?.role) ??
    nonEmptyString(tool.title) ??
    nonEmptyString(input?.description) ??
    nonEmptyString(input?.TypeName) ??
    nonEmptyString(tool.name) ??
    'Subagent';
  const label = truncateText(rawLabel, SUBAGENT_LABEL_MAX_CHARS);
  const agentType = nonEmptyString(input?.TypeName) ?? nonEmptyString(input?.subagent_type);
  const rawModel = nonEmptyString(input?.Model) ?? nonEmptyString(input?.model);
  const inherited = !rawModel || rawModel.toLowerCase() === 'inherit';
  const model = inherited ? parentModel : rawModel;
  const rawDesc =
    nonEmptyString(input?.Prompt) ??
    nonEmptyString(input?.prompt) ??
    nonEmptyString(input?.description);
  const description = rawDesc ? truncateText(rawDesc, SUBAGENT_DESC_MAX_CHARS) : undefined;
  return {
    label,
    ...(agentType ? { agentType: truncateText(agentType, SUBAGENT_LABEL_MAX_CHARS) } : {}),
    ...(model ? { model: truncateText(model, SUBAGENT_LABEL_MAX_CHARS) } : {}),
    ...(inherited ? { modelInherited: true } : {}),
    ...(description && description !== label ? { description } : {}),
  };
}

function buildChildPayload(
  type: 'subagent.updated' | 'subagent.completed' | 'subagent.failed',
  child: TrackedChildSubagent,
  extra?: ChildEventExtra,
): NativeEventInput {
  const isTerminal = type === 'subagent.completed' || type === 'subagent.failed';
  const effectiveModel = extra?.model ?? child.lastModel ?? child.model;
  const effectiveInherited =
    extra?.model !== undefined
      ? extra.modelInherited
      : child.lastModel
        ? false
        : child.modelInherited;
  const activity = extra?.currentActivity ?? child.lastActivity;
  const usage = extra?.usage ?? child.lastUsage;
  return {
    type,
    nativeId: child.id,
    subagent: {
      id: child.id,
      childSessionId: child.id,
      spawnToolCallId: child.spawnToolCallId,
      label: child.label,
      ...(child.agentType ? { agentType: child.agentType } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveInherited ? { modelInherited: true } : {}),
      ...(child.description ? { description: child.description } : {}),
      ...(child.transcriptPath ? { transcriptPath: child.transcriptPath } : {}),
      async: true,
      ...(!isTerminal && activity ? { currentActivity: activity } : {}),
      ...(isTerminal ? { elapsedMs: Math.max(0, Date.now() - child.startedAtMs) } : {}),
      ...(usage ? { usage } : {}),
    },
  };
}

export interface AcpToolEventScope {
  commandId?: string;
  turnId?: string;
}

export interface AcpSubagentTracker {
  hasPendingSpawn(toolCallId: string): boolean;
  onToolStarted(toolCallId: string, tool: NativeSessionTool, subagentId?: string): void;
  emitToolCompleted(
    toolCallId: string,
    tool: NativeSessionTool,
    details: Record<string, unknown>,
    subagentId?: string,
    scope?: AcpToolEventScope,
  ): void;
  /** A spawned child has not finished yet. */
  hasRunningChildren(): boolean;
  pollNow(): Promise<void>;
  close(): Promise<void>;
}

class AcpSubagentTrackerImpl implements AcpSubagentTracker {
  private readonly pollIntervalMs: number;
  private readonly pendingSpawns = new Map<string, PendingSpawnInfo>();
  private readonly registeredSpawnTools = new Set<string>();
  private readonly activeChildren = new Map<string, TrackedChildSubagent>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private activePoll?: Promise<void>;
  private closed = false;

  constructor(
    private readonly publish: (event: NativeEventInput) => void,
    private readonly getParentModel: () => string | undefined,
    pollIntervalMs?: number,
    private readonly allowedTranscriptRoots?: readonly string[],
  ) {
    this.pollIntervalMs = pollIntervalMs ?? DEFAULT_SUBAGENT_POLL_INTERVAL_MS;
  }

  private stopTimer(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private syncTimer(): void {
    if (this.closed || this.activeChildren.size === 0) {
      this.stopTimer();
      return;
    }
    if (this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => {
      this.pollAll().catch(reportTimerFailure);
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private async pollOneChild(child: TrackedChildSubagent): Promise<void> {
    if (!child.reader) return;
    const { changed, summary } = await child.reader.poll();
    if (!changed || !summary || !this.activeChildren.has(child.id)) return;
    const usage = buildUsageFromTranscriptSummary(summary);
    if (usage) child.lastUsage = usage;
    if (summary.model) child.lastModel = summary.model;
    if (summary.currentActivity) child.lastActivity = summary.currentActivity;
    const nextInherited =
      summary.model && child.model && summary.model !== child.model ? false : child.modelInherited;
    if (summary.status === 'completed' || summary.status === 'failed') {
      this.activeChildren.delete(child.id);
      this.publish(
        buildChildPayload(
          summary.status === 'failed' ? 'subagent.failed' : 'subagent.completed',
          child,
          { model: summary.model, modelInherited: nextInherited, usage },
        ),
      );
      this.syncTimer();
      return;
    }
    const signature = JSON.stringify({
      m: summary.model,
      a: child.lastActivity,
      t: usage?.tokens,
      c: usage?.costUsd,
    });
    if (signature !== child.lastSignature) {
      child.lastSignature = signature;
      this.publish(
        buildChildPayload('subagent.updated', child, {
          model: summary.model,
          modelInherited: nextInherited,
          currentActivity: child.lastActivity,
          usage,
        }),
      );
    }
  }

  private pollAll(): Promise<void> {
    if (this.activePoll) return this.activePoll;
    if (this.activeChildren.size === 0) return Promise.resolve();
    const run = Promise.all(
      [...this.activeChildren.values()].map((child) => this.pollOneChild(child)),
    )
      .then(() => undefined)
      .finally(() => {
        this.activePoll = undefined;
        this.syncTimer();
      });
    this.activePoll = run;
    return run;
  }

  private handleManageSubagents(tool: NativeSessionTool): void {
    const input = asRecord(tool.input);
    const action = nonEmptyString(input?.Action ?? input?.action)?.toLowerCase();
    if (action !== 'kill' && action !== 'kill_all') return;
    const rawIds = input?.ConversationIds ?? input?.conversationIds;
    const targetIds =
      action === 'kill_all'
        ? [...this.activeChildren.keys()]
        : Array.isArray(rawIds)
          ? rawIds.map(nonEmptyString).filter((id): id is string => Boolean(id))
          : [];
    for (const id of targetIds) {
      const child = this.activeChildren.get(id);
      if (!child) continue;
      this.activeChildren.delete(id);
      this.publish(buildChildPayload('subagent.failed', child));
    }
    this.syncTimer();
  }

  hasPendingSpawn(toolCallId: string): boolean {
    return this.pendingSpawns.has(toolCallId) && !this.registeredSpawnTools.has(toolCallId);
  }

  onToolStarted(toolCallId: string, tool: NativeSessionTool, subagentId?: string): void {
    if (subagentId) {
      const child = this.activeChildren.get(subagentId);
      if (!child) return;
      const activity = inferSubagentActivityFromTool(tool);
      if (child.lastActivity !== activity) {
        child.lastActivity = activity;
        this.publish(buildChildPayload('subagent.updated', child, { currentActivity: activity }));
      }
      return;
    }
    if (isSubagentToolCall(tool)) {
      this.pendingSpawns.set(toolCallId, { toolCallId, tool, startedAtMs: Date.now() });
    }
  }

  emitToolCompleted(
    toolCallId: string,
    tool: NativeSessionTool,
    details: Record<string, unknown>,
    subagentId?: string,
    scope?: AcpToolEventScope,
  ): void {
    if (subagentId) {
      const child = this.activeChildren.get(subagentId);
      if (child && child.lastActivity !== 'Generating') {
        child.lastActivity = 'Generating';
        this.publish(
          buildChildPayload('subagent.updated', child, { currentActivity: 'Generating' }),
        );
      }
      this.publish({
        type: 'tool.completed',
        nativeId: toolCallId,
        ...(scope ? { commandId: scope.commandId, turnId: scope.turnId } : {}),
        tool,
        data: details,
      });
      return;
    }
    if (tool.name.trim().toLowerCase() === 'manage_subagents' && tool.status !== 'failed') {
      this.handleManageSubagents(tool);
      this.publish({ type: 'tool.completed', nativeId: toolCallId, tool, data: details });
      return;
    }
    const pending = this.pendingSpawns.get(toolCallId);
    const alreadyRegistered = this.registeredSpawnTools.has(toolCallId);
    const spawn =
      !alreadyRegistered && (pending || isSubagentToolCall(tool)) && tool.status !== 'failed'
        ? extractAcpSubagentSpawnResult(tool.output)
        : undefined;
    if (!spawn) {
      if (tool.status === 'failed') this.pendingSpawns.delete(toolCallId);
      this.publish({ type: 'tool.completed', nativeId: toolCallId, tool, data: details });
      return;
    }
    this.pendingSpawns.delete(toolCallId);
    this.registeredSpawnTools.add(toolCallId);
    const mergedTool: NativeSessionTool = pending
      ? {
          ...pending.tool,
          ...tool,
          ...(tool.input === undefined && pending.tool.input !== undefined
            ? { input: pending.tool.input }
            : {}),
        }
      : tool;
    const meta = extractSpawnMetadata(mergedTool, this.getParentModel());
    const child: TrackedChildSubagent = {
      id: spawn.conversationId,
      spawnToolCallId: toolCallId,
      ...meta,
      transcriptPath: spawn.transcriptPath,
      reader: spawn.transcriptPath
        ? createIncrementalTranscriptReader(spawn.transcriptPath, this.allowedTranscriptRoots, {
            includeSteps: false,
            expectedChildId: spawn.conversationId,
          })
        : undefined,
      startedAtMs: pending?.startedAtMs ?? Date.now(),
      lastActivity: 'Generating',
    };
    this.activeChildren.set(child.id, child);
    this.syncTimer();
    this.publish({
      type: 'tool.completed',
      nativeId: toolCallId,
      tool,
      data: { ...details, asyncSubagent: true, childSessionId: child.id },
    });
    this.publish({
      type: 'subagent.started',
      nativeId: child.id,
      subagent: {
        id: child.id,
        childSessionId: child.id,
        spawnToolCallId: toolCallId,
        ...meta,
        ...(child.transcriptPath ? { transcriptPath: child.transcriptPath } : {}),
        currentActivity: 'Generating',
        async: true,
      },
    });
  }

  hasRunningChildren(): boolean {
    return this.activeChildren.size > 0;
  }

  async pollNow(): Promise<void> {
    await this.pollAll();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopTimer();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drain = async () => {
      if (this.activePoll) await this.activePoll;
      if (this.activeChildren.size > 0) await this.pollAll();
    };
    try {
      await Promise.race([
        drain(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_POLL_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.activeChildren.clear();
      this.pendingSpawns.clear();
      this.registeredSpawnTools.clear();
    }
  }
}

/**
 * Tracks asynchronous ACP subagents (such as `invoke_subagent`), correlating child-scoped tool
 * events for live activity and polling child transcripts for model/token/cost/completion updates.
 */
export function createAcpSubagentTracker(options: {
  publish: (event: NativeEventInput) => void;
  getParentModel: () => string | undefined;
  pollIntervalMs?: number;
  allowedTranscriptRoots?: readonly string[];
}): AcpSubagentTracker {
  return new AcpSubagentTrackerImpl(
    options.publish,
    options.getParentModel,
    options.pollIntervalMs,
    options.allowedTranscriptRoots,
  );
}
