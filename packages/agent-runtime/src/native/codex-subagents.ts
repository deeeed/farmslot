import { inferSubagentActivityFromTool } from '@farmslot/protocol';

import type { NativeEventInput } from './types.js';

const SUBAGENT_LABEL_MAX_CHARS = 64;
const SUBAGENT_DESCRIPTION_MAX_CHARS = 160;

type JsonRecord = Record<string, unknown>;

function truncatePreview(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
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

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(nonEmptyString).filter((entry): entry is string => Boolean(entry));
}

function normalizedCodexCollabTool(item: JsonRecord): string | undefined {
  const raw = nonEmptyString(item.tool) ?? nonEmptyString(item.name);
  return raw ? raw.toLowerCase().replace(/[_-]/g, '') : undefined;
}

function resolveStateStatus(rawStatus: string | undefined): 'running' | 'completed' | 'failed' {
  const lower = rawStatus?.toLowerCase();
  if (lower === 'completed' || lower === 'done' || lower === 'idle') return 'completed';
  if (
    lower === 'errored' ||
    lower === 'error' ||
    lower === 'failed' ||
    lower === 'shutdown' ||
    lower === 'notfound'
  ) {
    return 'failed';
  }
  return 'running';
}

function isTerminalCodexFailureStatus(status: string | undefined): boolean {
  const lower = status?.toLowerCase();
  return (
    lower === 'failed' ||
    lower === 'error' ||
    lower === 'interrupted' ||
    lower === 'cancelled' ||
    lower === 'canceled'
  );
}

function emitCodexSpawn(
  item: JsonRecord,
  itemId: string,
  receivers: readonly string[],
  parentModel: string | undefined,
  publish: (event: NativeEventInput) => void,
): void {
  const failed = isTerminalCodexFailureStatus(nonEmptyString(item.status));
  const childId = receivers[0] ?? itemId;
  const rawModel = nonEmptyString(item.model);
  const inherited = !rawModel || rawModel.toLowerCase() === 'inherit';
  const model = inherited ? parentModel : rawModel;
  const agentType = nonEmptyString(item.agentType);
  const boundedAgentType = agentType
    ? truncatePreview(agentType, SUBAGENT_LABEL_MAX_CHARS)
    : undefined;
  const rawPrompt = nonEmptyString(item.prompt);
  const rawLabel = nonEmptyString(item.role) ?? boundedAgentType ?? rawPrompt ?? 'Subagent';
  const label = truncatePreview(rawLabel, SUBAGENT_LABEL_MAX_CHARS);
  const description = rawPrompt
    ? truncatePreview(rawPrompt, SUBAGENT_DESCRIPTION_MAX_CHARS)
    : undefined;
  publish({
    type: failed ? 'subagent.failed' : 'subagent.started',
    nativeId: childId,
    subagent: {
      id: childId,
      childSessionId: childId,
      spawnToolCallId: itemId,
      label,
      ...(boundedAgentType ? { agentType: boundedAgentType } : {}),
      ...(model ? { model: truncatePreview(model, SUBAGENT_LABEL_MAX_CHARS) } : {}),
      ...(inherited ? { modelInherited: true } : {}),
      ...(description && description !== label ? { description } : {}),
      ...(!failed ? { currentActivity: 'Generating' } : {}),
      async: true,
    },
  });
}

function emitCodexWaitStates(
  agentsStates: JsonRecord | undefined,
  publish: (event: NativeEventInput) => void,
): void {
  if (!agentsStates) return;
  for (const [childId, rawState] of Object.entries(agentsStates)) {
    const state = asRecord(rawState);
    const resolved = resolveStateStatus(nonEmptyString(state?.status));
    const type =
      resolved === 'completed'
        ? 'subagent.completed'
        : resolved === 'failed'
          ? 'subagent.failed'
          : 'subagent.updated';
    publish({
      type,
      nativeId: childId,
      subagent: {
        id: childId,
        childSessionId: childId,
        ...(resolved === 'running' ? { currentActivity: 'Generating' } : {}),
        async: true,
        updateOnly: true,
      },
    });
  }
}

/**
 * Emit normalized `subagent.*` lifecycle events for Codex multi-agent `collabAgentToolCall`
 * items so `spawnAgent` starts an async child while `wait` / `sendInput` / `closeAgent` update
 * or settle existing children without counting management calls as new subagents.
 */
export function handleCodexSubagentItem(options: {
  method: string;
  itemType: string;
  item: JsonRecord;
  itemId: string;
  parentModel?: string;
  trackedChildren?: Set<string>;
  publish: (event: NativeEventInput) => void;
}): boolean {
  const { method, itemType, item, itemId, parentModel, trackedChildren, publish } = options;
  if (itemType !== 'collabAgentToolCall') return false;
  const toolKind = normalizedCodexCollabTool(item);
  if (
    toolKind !== 'spawnagent' &&
    toolKind !== 'closeagent' &&
    toolKind !== 'sendinput' &&
    toolKind !== 'resumeagent' &&
    toolKind !== 'wait' &&
    toolKind !== 'waitagent'
  ) {
    return false;
  }
  if (method !== 'item/completed') return true;
  const receivers = stringList(item.receiverThreadIds);
  const itemFailed = isTerminalCodexFailureStatus(nonEmptyString(item.status));
  if (toolKind === 'spawnagent') {
    if (trackedChildren && !itemFailed) {
      const childId = receivers[0] ?? itemId;
      trackedChildren.add(childId);
    }
    emitCodexSpawn(item, itemId, receivers, parentModel, publish);
    return true;
  }
  if (itemFailed) return true;
  if (toolKind === 'wait' || toolKind === 'waitagent') {
    emitCodexWaitStates(asRecord(item.agentsStates), publish);
    return true;
  }
  const isClose = toolKind === 'closeagent';
  for (const childId of receivers) {
    if (trackedChildren) {
      if (isClose) trackedChildren.delete(childId);
      else trackedChildren.add(childId);
    }
    publish({
      type: isClose ? 'subagent.completed' : 'subagent.started',
      nativeId: childId,
      subagent: {
        id: childId,
        childSessionId: childId,
        ...(!isClose ? { currentActivity: 'Generating' } : {}),
        async: true,
        updateOnly: true,
      },
    });
  }
  return true;
}

/**
 * Translate structured Codex child-thread notifications into `subagent.*` updates so children
 * report live activity and settle automatically even if the parent never issues a `wait` call.
 */
export function handleCodexChildThreadNotification(
  method: string | undefined,
  params: JsonRecord,
  trackedChildren: Set<string>,
  publish: (event: NativeEventInput) => void,
): boolean {
  const threadId = nonEmptyString(params.threadId);
  if (!method || !threadId || !trackedChildren.has(threadId)) return false;
  if (method === 'turn/started') {
    publish({
      type: 'subagent.updated',
      nativeId: threadId,
      subagent: {
        id: threadId,
        childSessionId: threadId,
        currentActivity: 'Generating',
        async: true,
        updateOnly: true,
      },
    });
    return true;
  }
  if (method === 'item/started') {
    const item = asRecord(params.item);
    const toolName = nonEmptyString(item?.type) ?? 'tool';
    publish({
      type: 'subagent.updated',
      nativeId: threadId,
      subagent: {
        id: threadId,
        childSessionId: threadId,
        currentActivity: inferSubagentActivityFromTool({ name: toolName }),
        async: true,
        updateOnly: true,
      },
    });
    return true;
  }
  if (method === 'turn/completed') {
    const turn = asRecord(params.turn);
    const turnStatus = nonEmptyString(turn?.status)?.toLowerCase();
    const failed =
      turnStatus === 'failed' || turnStatus === 'interrupted' || turnStatus === 'error';
    // Remove settled thread so a trailing `thread/status/changed: idle` cannot overwrite a failure.
    trackedChildren.delete(threadId);
    publish({
      type: failed ? 'subagent.failed' : 'subagent.completed',
      nativeId: threadId,
      subagent: { id: threadId, childSessionId: threadId, async: true, updateOnly: true },
    });
    return true;
  }
  if (method === 'thread/status/changed') {
    const statusObj = asRecord(params.status);
    const rawStatus = nonEmptyString(params.status) ?? nonEmptyString(statusObj?.type);
    const resolved = resolveStateStatus(rawStatus);
    if (resolved !== 'running') trackedChildren.delete(threadId);
    publish({
      type:
        resolved === 'completed'
          ? 'subagent.completed'
          : resolved === 'failed'
            ? 'subagent.failed'
            : 'subagent.started',
      nativeId: threadId,
      subagent: {
        id: threadId,
        childSessionId: threadId,
        ...(resolved === 'running' ? { currentActivity: 'Generating' } : {}),
        async: true,
        updateOnly: true,
      },
    });
    return true;
  }
  if (method === 'thread/closed' || method === 'thread/archived') {
    trackedChildren.delete(threadId);
    publish({
      type: 'subagent.completed',
      nativeId: threadId,
      subagent: { id: threadId, childSessionId: threadId, async: true, updateOnly: true },
    });
    return true;
  }
  return false;
}
