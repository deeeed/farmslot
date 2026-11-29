// Native session journal: `tool.started` / `tool.completed` events are already the stream's
// shape, paired by nativeId. Turn usage comes from `turn.completed` when the runner reported it.
import { stat } from 'node:fs/promises';

import {
  geminiReferenceCostUsd,
  type NativeTurnTokens,
  nativeTurnTokens,
} from '@farmslot/protocol';

import type { TokenSample, ToolCallEvent, ToolUsageAdapter } from '../stream.js';

import { isRecord, readJsonLines, text } from './jsonl.js';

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

let lastRead: { file: string; size: number; mtimeMs: number; journal: NativeJournal } | undefined;

/**
 * Reads a native session journal; an event restated under the same sequence counts once. One
 * receipt asks for totals, line count and tool split, so an unchanged journal is parsed once and
 * each caller gets its own copy.
 */
export async function readNativeJournal(file: string): Promise<NativeJournal> {
  const { size, mtimeMs } = await stat(file);
  if (lastRead?.file === file && lastRead.size === size && lastRead.mtimeMs === mtimeMs)
    return structuredClone(lastRead.journal);
  const journal = await parseNativeJournal(file);
  lastRead = { file, size, mtimeMs, journal };
  return structuredClone(journal);
}

async function parseNativeJournal(file: string): Promise<NativeJournal> {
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
    } else if (event.type === 'tool.started') {
      const toolKey = id
        ? `${text(event.generation) ?? ''}:${text(event.turnId) ?? ''}:${id}`
        : undefined;
      if (toolKey && byId.has(toolKey)) continue;
      const tool = isRecord(event.tool) ? event.tool : {};
      const call: ToolCallEvent = { id, name: text(tool.name) ?? 'unknown', issuedAt: at };
      journal.tools.push(call);
      if (toolKey) byId.set(toolKey, call);
    } else if (event.type === 'tool.completed' && id && at) {
      const toolKey = `${text(event.generation) ?? ''}:${text(event.turnId) ?? ''}:${id}`;
      const call = byId.get(toolKey);
      if (call) call.completedAt ??= at;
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
 * Antigravity's transcript is its native journal. Each turn's tokens are priced at the Gemini
 * reference rate in force when it completed; a turn without reported usage has unknown cost.
 */
export const antigravityToolUsage: ToolUsageAdapter = {
  runner: 'antigravity',
  async read(sessionPath) {
    const journal = await readNativeJournal(sessionPath);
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
  },
};
