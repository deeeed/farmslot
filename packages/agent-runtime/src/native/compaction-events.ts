import type { NativeContextCompactionEvidence } from '@farmslot/protocol';

import { handleCodexSubagentItem } from './codex-subagents.js';
import { formatClaudeCompactionNotice, isInteractiveCompactCommand } from './commands.js';
import type { NativeEventInput } from './types.js';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    const found = nonEmptyString(value);
    if (found) return found;
  }
  return undefined;
}

function firstFiniteNonNegative(values: readonly unknown[]): number | undefined {
  for (const value of values) {
    const found = finiteNonNegative(value);
    if (found !== undefined) return found;
  }
  return undefined;
}

function resolvePiCompactionTrigger(
  type: 'auto_compaction_end' | 'compaction',
  rawTrigger: unknown,
): 'auto' | 'manual' {
  if (type === 'auto_compaction_end') return rawTrigger === 'manual' ? 'manual' : 'auto';
  return rawTrigger === 'auto' ? 'auto' : 'manual';
}

/** Parse any Claude `system:compact_boundary` frame (auto or manual) into `context.compacted`. */
export function parseClaudeCompactionEvent(
  message: JsonRecord,
  nativeSessionId: string,
): NativeEventInput | undefined {
  if (message.type !== 'system' || message.subtype !== 'compact_boundary') return undefined;
  if (typeof message.session_id === 'string' && message.session_id !== nativeSessionId) {
    return undefined;
  }
  const metadata = asRecord(message.compact_metadata);
  const trigger: 'auto' | 'manual' = metadata.trigger === 'manual' ? 'manual' : 'auto';
  const boundaryId = nonEmptyString(message.uuid);
  const preTokens = finiteNonNegative(metadata.pre_tokens ?? metadata.preTokens);
  const postTokens = finiteNonNegative(metadata.post_tokens ?? metadata.postTokens);
  return {
    type: 'context.compacted',
    ...(boundaryId ? { nativeId: boundaryId } : {}),
    compaction: {
      trigger,
      ...(boundaryId ? { boundaryId } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    },
  };
}

/** Handle Claude `system:compact_boundary` for both auto-compaction and interactive `/compact`. */
export function handleClaudeCompactBoundary(options: {
  message: JsonRecord;
  nativeSessionId: string;
  commandId?: string;
  activeCommandText?: string;
  pendingCommands: Map<string, string>;
  claudeCompactionBoundary: (
    message: unknown,
    nativeSessionId: string,
  ) => NativeContextCompactionEvidence | undefined;
  startTurn: () => void;
  publish: (event: NativeEventInput) => void;
}): void {
  const {
    message,
    nativeSessionId,
    commandId,
    activeCommandText,
    pendingCommands,
    claudeCompactionBoundary,
    startTurn,
    publish,
  } = options;
  const compacted = parseClaudeCompactionEvent(message, nativeSessionId);
  if (commandId && isInteractiveCompactCommand(activeCommandText)) {
    const evidence = claudeCompactionBoundary(message, nativeSessionId);
    if (evidence) {
      for (const [text, pendingId] of pendingCommands) {
        if (pendingId !== commandId) continue;
        pendingCommands.delete(text);
        publish({ type: 'command.accepted', commandId, text });
        break;
      }
      startTurn();
      publish({ type: 'text.delta', text: formatClaudeCompactionNotice(evidence) });
    }
  }
  if (compacted) publish(compacted);
}

/** Parse a completed Codex `contextCompaction` item into `context.compacted`. */
export function parseCodexCompactionEvent(item: JsonRecord): NativeEventInput {
  const boundaryId = nonEmptyString(item.id);
  const trigger: 'auto' | 'manual' = item.trigger === 'manual' ? 'manual' : 'auto';
  const preTokens = finiteNonNegative(item.preTokens ?? item.pre_tokens ?? item.tokensBefore);
  const postTokens = finiteNonNegative(item.postTokens ?? item.post_tokens ?? item.tokensAfter);
  return {
    type: 'context.compacted',
    ...(boundaryId ? { nativeId: boundaryId } : {}),
    compaction: {
      trigger,
      ...(boundaryId ? { boundaryId } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    },
  };
}

/** Parse a Pi `auto_compaction_end` or `compaction` RPC frame (during or between turns). */
export function parsePiCompactionEvent(message: JsonRecord): NativeEventInput | undefined {
  const type = message.type;
  if (type !== 'auto_compaction_end' && type !== 'compaction') return undefined;
  if (message.aborted === true || message.error === true || nonEmptyString(message.errorMessage)) {
    return undefined;
  }
  const result = asRecord(message.result);
  const trigger = resolvePiCompactionTrigger(type, message.trigger ?? result.trigger);
  const boundaryId = firstNonEmptyString([
    result.boundaryId,
    result.firstKeptEntryId,
    result.id,
    message.boundaryId,
    message.firstKeptEntryId,
    message.id,
  ]);
  const preTokens = firstFiniteNonNegative([
    result.preTokens,
    result.pre_tokens,
    result.tokensBefore,
    message.preTokens,
    message.pre_tokens,
    message.tokensBefore,
  ]);
  const postTokens = firstFiniteNonNegative([
    result.postTokens,
    result.post_tokens,
    result.tokensAfter,
    message.postTokens,
    message.post_tokens,
    message.tokensAfter,
  ]);
  return {
    type: 'context.compacted',
    ...(boundaryId ? { nativeId: boundaryId } : {}),
    compaction: {
      trigger,
      ...(boundaryId ? { boundaryId } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    },
  };
}

/** Build a `context.compacted` event from confirmed worker maintenance compaction evidence. */
export function buildWorkerCompactionEvent(
  evidence: NativeContextCompactionEvidence,
): NativeEventInput {
  const preTokens = finiteNonNegative(evidence.preTokens);
  const postTokens = finiteNonNegative(evidence.postTokens);
  const boundaryId = nonEmptyString(evidence.boundaryId);
  return {
    type: 'context.compacted',
    ...(boundaryId ? { nativeId: boundaryId } : {}),
    compaction: {
      trigger: 'manual',
      ...(boundaryId ? { boundaryId } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    },
  };
}

/** Handle Codex `contextCompaction` or generic tool item notifications without adding handler branches. */
export function handleCodexNonMessageItem(options: {
  method: string;
  itemType: string;
  item: JsonRecord;
  itemId: string;
  parentModel?: string;
  trackedChildren?: Set<string>;
  pendingTools: Map<string, NonNullable<NativeEventInput['tool']>>;
  tool: NonNullable<NativeEventInput['tool']>;
  publish: (event: NativeEventInput) => void;
}): void {
  const {
    method,
    itemType,
    item,
    itemId,
    parentModel,
    trackedChildren,
    pendingTools,
    tool,
    publish,
  } = options;
  if (itemType === 'contextCompaction') {
    if (method === 'item/completed') publish(parseCodexCompactionEvent(item));
    return;
  }
  if (method === 'item/started') pendingTools.set(itemId, tool);
  else pendingTools.delete(itemId);
  publish({
    type: method === 'item/started' ? 'tool.started' : 'tool.completed',
    nativeId: itemId,
    tool,
    data: item,
  });
  handleCodexSubagentItem({
    method,
    itemType,
    item,
    itemId,
    parentModel,
    trackedChildren,
    publish,
  });
}

/** Handle Pi non-turn RPC events (`extension_ui_request`, `auto_compaction_end`, `compaction`). */
export function handlePiOutOfBandMessage(
  message: JsonRecord,
  write: (payload: JsonRecord) => void,
  publish: (event: NativeEventInput) => void,
): boolean {
  if (message.type === 'extension_ui_request') {
    if (['select', 'confirm', 'input', 'editor'].includes(String(message.method))) {
      write({ type: 'extension_ui_response', id: message.id, cancelled: true });
    }
    return true;
  }
  const compactionEvent = parsePiCompactionEvent(message);
  if (compactionEvent) {
    publish(compactionEvent);
    return true;
  }
  return false;
}
