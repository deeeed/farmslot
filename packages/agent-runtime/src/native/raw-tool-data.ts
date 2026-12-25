import type { NativeSessionEvent } from '@farmslot/protocol';

/** Raw runner fields up to this size stay: ids, provenance, status and usage counters. */
const RAW_TOOL_FIELD_BYTES = 256;
/** Kept whatever their size: they join a tool's events, say whose tool it is, and count its use. */
const KEPT_TOOL_FIELDS: ReadonlySet<string> = new Set([
  'usage',
  'toolCallId',
  'subagentId',
  'childSessionId',
]);

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const fits = (value: unknown): boolean =>
  Buffer.byteLength(JSON.stringify(value) ?? '') <= RAW_TOOL_FIELD_BYTES;

/** The tool's canonical name, which tool usage reads from an ACP runner's otherwise large `_meta`. */
function metaToolName(value: unknown): Record<string, unknown> | undefined {
  const meta = objectOf(value);
  const nested = objectOf(meta?.claudeCode)?.toolName;
  const named = {
    ...(typeof meta?.toolName === 'string' ? { toolName: meta.toolName } : {}),
    ...(typeof nested === 'string' ? { claudeCode: { toolName: nested } } : {}),
  };
  return Object.keys(named).length && fits(named) ? named : undefined;
}

/**
 * A tool event without the large fields of `data`, the runner's own message: they repeat what
 * `tool` already holds normalized. Journals store it so, and viewers of older journals receive it.
 */
export function withoutRawToolData<T extends Pick<NativeSessionEvent, 'type' | 'tool' | 'data'>>(
  event: T,
): T {
  if (!event.tool || !event.data || !event.type.startsWith('tool.')) return event;
  const entries = Object.entries(event.data);
  const kept = entries.flatMap(([key, value]): [string, unknown][] => {
    if (KEPT_TOOL_FIELDS.has(key) || fits(value)) return [[key, value]];
    const named = key === '_meta' ? metaToolName(value) : undefined;
    return named ? [[key, named]] : [];
  });
  return kept.every(([, value], index) => value === entries[index]![1]) &&
    kept.length === entries.length
    ? event
    : { ...event, data: Object.fromEntries(kept) };
}
