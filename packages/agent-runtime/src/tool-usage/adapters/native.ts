// Native session journal: `tool.started` / `tool.completed` events are already the stream's
// shape, paired by nativeId. Turn usage comes from `turn.completed` when the runner reported it.
import {
  geminiReferenceCostUsd,
  type NativeTurnTokens,
  nativeTurnTokens,
} from '@farmslot/protocol';

import type { TokenSample, ToolCallEvent, ToolUsageAdapter, ToolUsageStream } from '../stream.js';

import { isRecord, type JsonRecord, readJsonLines, text } from './jsonl.js';

const MAX_TOOL_IDENTIFIER_LENGTH = 64;
const CANONICAL_TOOL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;

/** Mirrors `ACP_TOOL_KINDS` in `native/acp.ts` so raw ACP kinds normalize identically. */
const ACP_KIND_ALIASES: Record<string, string> = {
  execute: 'command',
  read: 'file-read',
  edit: 'file-edit',
  delete: 'file-edit',
  move: 'file-edit',
  search: 'search',
  fetch: 'web',
};

function isCanonicalToolIdentifier(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value.length <= MAX_TOOL_IDENTIFIER_LENGTH &&
    CANONICAL_TOOL_IDENTIFIER_RE.test(value)
  );
}

function isAcpToolEvent(data: JsonRecord | undefined): boolean {
  return Boolean(
    data &&
    (data.sessionUpdate === 'tool_call' ||
      data.sessionUpdate === 'tool_call_update' ||
      typeof data.toolCallId === 'string'),
  );
}

function extractMetaToolName(data: JsonRecord | undefined): string | undefined {
  const meta = data && isRecord(data._meta) ? data._meta : undefined;
  if (!meta) return undefined;
  const direct = text(meta.toolName);
  if (isCanonicalToolIdentifier(direct)) return direct;
  const claudeCode = isRecord(meta.claudeCode) ? text(meta.claudeCode.toolName) : undefined;
  return isCanonicalToolIdentifier(claudeCode) ? claudeCode : undefined;
}

function normalizeToolKind(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return undefined;
  if (Object.hasOwn(ACP_KIND_ALIASES, lower)) return ACP_KIND_ALIASES[lower];
  return isCanonicalToolIdentifier(lower) ? lower : undefined;
}

function resolveCanonicalToolCategory(tool: JsonRecord, data: JsonRecord | undefined): string {
  const metaName = extractMetaToolName(data);
  if (metaName) return metaName;
  const toolKind = normalizeToolKind(text(tool.kind));
  if (toolKind && toolKind !== 'other' && toolKind !== 'unknown') return toolKind;
  const dataKind = normalizeToolKind(data ? text(data.kind) : undefined);
  if (dataKind && dataKind !== 'unknown') return dataKind;
  return toolKind ?? 'other';
}

/**
 * Resolves a stable, low-cardinality tool name from a native journal tool event.
 * ACP adapters place per-invocation display titles (paths, full shell commands) in `tool.name`,
 * so ACP events and non-identifier titles normalize to `_meta` tool names or canonical kinds.
 */
function resolveNativeToolName(event: JsonRecord): string {
  const tool = isRecord(event.tool) ? event.tool : {};
  const data = isRecord(event.data) ? event.data : undefined;
  const rawName = text(tool.name);
  if (isAcpToolEvent(data)) return resolveCanonicalToolCategory(tool, data);
  if (isCanonicalToolIdentifier(rawName)) return rawName;
  if (rawName) return resolveCanonicalToolCategory(tool, data);
  const category = resolveCanonicalToolCategory(tool, data);
  if (category !== 'other') return category;
  const explicitOther =
    normalizeToolKind(text(tool.kind)) === 'other' ||
    normalizeToolKind(data ? text(data.kind) : undefined) === 'other';
  return explicitOther ? 'other' : 'unknown';
}

/** One completed turn: when it completed, the model in force and the tokens it reported. */
export interface NativeJournalTurn {
  at?: string;
  model?: string;
  tokens?: NativeTurnTokens;
}

export interface NativeJournal {
  /** Structured records read. */
  lines: number;
  /** Every runner conversation the journal bound, in order. */
  conversations: string[];
  /** The last model the runner confirmed, else the launch's requested model. */
  model?: string;
  turns: NativeJournalTurn[];
  tools: ToolCallEvent[];
}

function applyNativeToolEvent(
  tools: ToolCallEvent[],
  byId: Map<string, ToolCallEvent>,
  event: JsonRecord,
  id: string | undefined,
  at: string | undefined,
): void {
  const toolKey = id
    ? `${text(event.generation) ?? ''}:${text(event.turnId) ?? ''}:${id}`
    : undefined;
  if (event.type === 'tool.started') {
    if (toolKey && byId.has(toolKey)) return;
    const call: ToolCallEvent = { id, name: resolveNativeToolName(event), issuedAt: at };
    tools.push(call);
    if (toolKey) byId.set(toolKey, call);
    return;
  }
  if (event.type === 'tool.completed' && toolKey) {
    const call = byId.get(toolKey);
    if (!call) return;
    if (at) call.completedAt ??= at;
    if (call.name === 'other' || call.name === 'unknown') {
      const resolved = resolveNativeToolName(event);
      if (resolved !== 'other' && resolved !== 'unknown') call.name = resolved;
    }
  }
}

/**
 * Reads a native session journal once; an event restated under the same sequence counts once.
 * A receipt reads it once and derives its totals, line count and step split from this snapshot.
 */
export async function readNativeJournal(file: string): Promise<NativeJournal> {
  const records = await readJsonLines(file);
  const journal: NativeJournal = { lines: records.length, conversations: [], turns: [], tools: [] };
  const byId = new Map<string, ToolCallEvent>();
  const seen = new Set<string>();
  let requestedModel: string | undefined;
  let confirmedModel: string | undefined;
  for (const record of records) {
    const info = isRecord(record.info) ? record.info : undefined;
    const conversation = text(info?.nativeSessionId);
    if (conversation && !journal.conversations.includes(conversation))
      journal.conversations.push(conversation);
    requestedModel = text(info?.model) ?? requestedModel;
    const event = record.event;
    if (!isRecord(event)) continue;
    if (typeof event.sequence === 'number') {
      const key = `${text(event.generation) ?? ''}:${event.sequence}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const at = text(event.at);
    const id = text(event.nativeId);
    if (event.type === 'session.started') {
      confirmedModel =
        (isRecord(event.data) ? text(event.data.model) : undefined) ?? confirmedModel;
    } else if (event.type === 'turn.completed') {
      const tokens = isRecord(event.usage) ? nativeTurnTokens(event.usage.tokens) : undefined;
      const model = confirmedModel ?? requestedModel;
      journal.turns.push({
        ...(at ? { at } : {}),
        ...(model ? { model } : {}),
        ...(tokens ? { tokens } : {}),
      });
    } else if (event.type === 'tool.started' || event.type === 'tool.completed') {
      applyNativeToolEvent(journal.tools, byId, event, id, at);
    }
  }
  const model = confirmedModel ?? requestedModel;
  return model ? { ...journal, model } : journal;
}

const NO_COMPACTIONS = 'The native journal records no compaction events';

export const nativeToolUsage: ToolUsageAdapter = {
  runner: 'native',
  async read(sessionPath) {
    return {
      tools: (await readNativeJournal(sessionPath)).tools,
      tokens: null,
      compactions: null,
      compactionsUnavailable: NO_COMPACTIONS,
    };
  },
};

/**
 * Antigravity's tool and token stream from one journal snapshot. Each turn's tokens are priced at
 * the Gemini reference rate in force when it completed; a turn without reported usage has unknown
 * cost.
 */
export function antigravityToolUsageStream(journal: NativeJournal): ToolUsageStream {
  const tokens: TokenSample[] = journal.turns.flatMap(({ at, model, tokens }) =>
    at
      ? [
          {
            at,
            tokens: tokens?.totalTokens ?? 0,
            costUsd: tokens && model ? geminiReferenceCostUsd(model, tokens, at) : null,
          },
        ]
      : [],
  );
  return {
    tools: journal.tools,
    tokens,
    compactions: null,
    compactionsUnavailable: NO_COMPACTIONS,
  };
}

/** Antigravity's transcript is its native journal. */
export const antigravityToolUsage: ToolUsageAdapter = {
  runner: 'antigravity',
  async read(sessionPath) {
    return antigravityToolUsageStream(await readNativeJournal(sessionPath));
  },
};
