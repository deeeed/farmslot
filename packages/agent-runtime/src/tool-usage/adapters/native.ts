// Native session journal: `tool.started` / `tool.completed` events are already the stream's
// shape, paired by nativeId. Turn usage comes from `turn.completed` when the runner reported it.
import {
  geminiReferenceCostUsd,
  type NativeTurnTokens,
  nativeTurnTokens,
} from '@farmslot/protocol';

import { defaultAllowedTranscriptRoots } from '../../native/acp-subagent-transcript.js';
import type { TokenSample, ToolCallEvent, ToolUsageAdapter, ToolUsageStream } from '../stream.js';

import { isRecord, type JsonRecord, readJsonLines, text } from './jsonl.js';
import {
  buildSubagentTokenSamples,
  isSubagentLifecycleType,
  type NativeJournalSubagentUsage,
  recordJournalSubagentEvent,
  recordSpawnToolTranscript,
  resolvePendingSubagentTranscripts,
  type TrackedJournalSubagent,
} from './native-subagents.js';

export type { NativeJournalSubagentUsage } from './native-subagents.js';

const MAX_TOOL_IDENTIFIER_LENGTH = 64;
const CANONICAL_TOOL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;

/** Mirrors `ACP_TOOL_KINDS` in `native/acp-requests.ts` so raw ACP kinds normalize identically. */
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
  /** Timestamped child subagent usage deltas referenced by this journal. */
  subagents?: NativeJournalSubagentUsage[];
}

export interface ReadNativeJournalOptions {
  /** Allowed root directories when reconciling unfinished child transcripts. */
  allowedTranscriptRoots?: readonly string[];
  /** Home directory used to derive default allowed transcript roots. */
  home?: string;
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

interface NativeJournalScanState {
  journal: NativeJournal;
  byId: Map<string, ToolCallEvent>;
  subagents: Map<string, TrackedJournalSubagent>;
  seen: Set<string>;
  requestedModel?: string;
  confirmedModel?: string;
}

function foldNativeJournalRecord(state: NativeJournalScanState, record: JsonRecord): void {
  const info = isRecord(record.info) ? record.info : undefined;
  const conversation = text(info?.nativeSessionId);
  if (conversation && !state.journal.conversations.includes(conversation)) {
    state.journal.conversations.push(conversation);
  }
  state.requestedModel = text(info?.model) ?? state.requestedModel;
  const event = record.event;
  if (!isRecord(event)) return;
  if (typeof event.sequence === 'number') {
    const key = `${text(event.generation) ?? ''}:${event.sequence}`;
    if (state.seen.has(key)) return;
    state.seen.add(key);
  }
  const at = text(event.at);
  const id = text(event.nativeId);
  const activeModel = state.confirmedModel ?? state.requestedModel;
  if (event.type === 'session.started') {
    state.confirmedModel =
      (isRecord(event.data) ? text(event.data.model) : undefined) ?? state.confirmedModel;
  } else if (event.type === 'turn.completed') {
    const tokens = isRecord(event.usage) ? nativeTurnTokens(event.usage.tokens) : undefined;
    state.journal.turns.push({
      ...(at ? { at } : {}),
      ...(activeModel ? { model: activeModel } : {}),
      ...(tokens ? { tokens } : {}),
    });
  } else if (isSubagentLifecycleType(event.type)) {
    recordJournalSubagentEvent(state.subagents, event, id, at, activeModel);
  } else if (event.type === 'tool.started' || event.type === 'tool.completed') {
    applyNativeToolEvent(state.journal.tools, state.byId, event, id, at);
    recordSpawnToolTranscript(
      state.subagents,
      event,
      resolveNativeToolName(event),
      at,
      activeModel,
    );
  }
}

/**
 * Reads a native session journal once; an event restated under the same sequence counts once.
 * A receipt reads it once and derives its totals, line count and step split from this snapshot.
 */
export async function readNativeJournal(
  file: string,
  options?: ReadNativeJournalOptions,
): Promise<NativeJournal> {
  const records = await readJsonLines(file);
  const state: NativeJournalScanState = {
    journal: { lines: records.length, conversations: [], turns: [], tools: [] },
    byId: new Map<string, ToolCallEvent>(),
    subagents: new Map<string, TrackedJournalSubagent>(),
    seen: new Set<string>(),
  };
  for (const record of records) foldNativeJournalRecord(state, record);
  const model = state.confirmedModel ?? state.requestedModel;
  const allowedRoots =
    options?.allowedTranscriptRoots ?? defaultAllowedTranscriptRoots({ home: options?.home });
  const resolvedSubagents = state.subagents.size
    ? await resolvePendingSubagentTranscripts(state.subagents, model, allowedRoots)
    : undefined;
  return {
    ...state.journal,
    ...(model ? { model } : {}),
    ...(resolvedSubagents?.length ? { subagents: resolvedSubagents } : {}),
  };
}

const NO_COMPACTIONS = 'The native journal records no compaction events';

export const nativeToolUsage: ToolUsageAdapter = {
  runner: 'native',
  async read(sessionPath, options) {
    return {
      tools: (await readNativeJournal(sessionPath, { home: options?.home })).tools,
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
  const turnSamples: TokenSample[] = journal.turns.flatMap(({ at, model, tokens }) =>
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
    tokens: [...turnSamples, ...buildSubagentTokenSamples(journal.subagents, journal.model)],
    compactions: null,
    compactionsUnavailable: NO_COMPACTIONS,
  };
}

/** Antigravity's transcript is its native journal. */
export const antigravityToolUsage: ToolUsageAdapter = {
  runner: 'antigravity',
  async read(sessionPath, options) {
    return antigravityToolUsageStream(
      await readNativeJournal(sessionPath, { home: options?.home }),
    );
  },
};
