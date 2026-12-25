import { type NativeToolDiff, truncateUtf8Text } from '@farmslot/protocol';
import { NATIVE_CONVERSATION_LIMITS } from '@farmslot/protocol/rpc';

import { withoutRawToolData } from '../raw-tool-data.js';
import type { NativeEventInput } from '../types.js';

const MAX_TOOL_DIFFS_BYTES = 128 * 1024;
const MAX_DIAGNOSTIC_EVENT_BYTES = NATIVE_CONVERSATION_LIMITS.projectionBytes;

function compactDiagnostic(value: string): string;
function compactDiagnostic(value: unknown): unknown;
function compactDiagnostic(value: unknown): unknown {
  const json = JSON.stringify(value);
  const bytes = json === undefined ? 0 : Buffer.byteLength(json);
  return bytes > 64 * 1024 ? `[native event payload omitted: ${bytes} bytes]` : value;
}

function compactToolDiffs(
  diffs: NativeToolDiff[] | undefined,
  maxBytes = MAX_TOOL_DIFFS_BYTES,
): { diffs?: NativeToolDiff[]; notice?: string } {
  if (!diffs?.length) return { diffs };
  const totalBytes = Buffer.byteLength(JSON.stringify(diffs));
  if (totalBytes <= maxBytes) return { diffs };
  const kept: NativeToolDiff[] = [];
  let keptBytes = 2; // []
  let omittedBytes = 0;
  for (const diff of diffs) {
    const entryBytes = Buffer.byteLength(JSON.stringify(diff)) + (kept.length ? 1 : 0);
    if (keptBytes + entryBytes <= maxBytes) {
      kept.push(diff);
      keptBytes += entryBytes;
    } else {
      omittedBytes += entryBytes;
    }
  }
  const notice = `[native tool diffs omitted: ${omittedBytes || totalBytes} bytes]`;
  return { ...(kept.length ? { diffs: kept } : {}), notice };
}

function appendOmittedNotice(output: unknown, notice: string | undefined): unknown {
  if (!notice) return output;
  if (output === undefined) return notice;
  if (typeof output === 'string' && !output.includes(notice)) return `${output}\n${notice}`;
  return output;
}

function compactInitialToolDiffs(event: NativeEventInput): NativeEventInput {
  if (!event.tool?.diffs?.length) return event;
  const compacted = compactToolDiffs(event.tool.diffs);
  if (!compacted.notice) return event;
  const { diffs: _oldDiffs, ...restTool } = event.tool;
  const nextOutput = appendOmittedNotice(restTool.output, compacted.notice);
  return {
    ...event,
    tool: {
      ...restTool,
      ...(compacted.diffs ? { diffs: compacted.diffs } : {}),
      ...(nextOutput !== undefined ? { output: nextOutput } : {}),
    },
    data: { ...event.data, diffsOmitted: compacted.notice },
  };
}

function compactOversizedTool(
  tool: NonNullable<NativeEventInput['tool']>,
  diffsResult: { diffs?: NativeToolDiff[]; notice?: string } | undefined,
): NonNullable<NativeEventInput['tool']> {
  const finalOutput = appendOmittedNotice(compactDiagnostic(tool.output), diffsResult?.notice);
  const diffsPatch = diffsResult
    ? diffsResult.diffs
      ? { diffs: diffsResult.diffs }
      : { diffs: undefined }
    : {};
  return {
    ...tool,
    input: compactDiagnostic(tool.input),
    output: finalOutput,
    ...diffsPatch,
  };
}

/** A tool event's retained size: its input, output and diffs are cut to fit. */
const MAX_TOOL_EVENT_BYTES = 32 * 1024;
const MAX_TOOL_INPUT_BYTES = 8 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 12 * 1024;
const MAX_RETAINED_TOOL_DIFFS_BYTES = 12 * 1024;

function boundToolField(value: unknown, maxBytes: number): unknown {
  const json = JSON.stringify(value);
  const bytes = json === undefined ? 0 : Buffer.byteLength(json);
  if (bytes <= maxBytes) return value;
  if (typeof value !== 'string') return `[native event payload omitted: ${bytes} bytes]`;
  // The cap holds for the stored field: JSON escaping and the notice count against it.
  const notice = `\n[native tool payload truncated: ${bytes} bytes]`;
  let budget = maxBytes - Buffer.byteLength(JSON.stringify(notice));
  for (;;) {
    const bounded = `${truncateUtf8Text(value, Math.max(0, budget)).text}${notice}`;
    const over = Buffer.byteLength(JSON.stringify(bounded)) - maxBytes;
    if (over <= 0 || budget <= 0) return bounded;
    budget -= over;
  }
}

/** Tool events are most of a long session's history; keep each one small. */
function compactToolEvent(event: NativeEventInput): NativeEventInput {
  if (!event.tool || !event.type.startsWith('tool.')) return event;
  if (Buffer.byteLength(JSON.stringify(event)) <= MAX_TOOL_EVENT_BYTES) return event;
  const diffsResult = event.tool.diffs?.length
    ? compactToolDiffs(event.tool.diffs, MAX_RETAINED_TOOL_DIFFS_BYTES)
    : undefined;
  const { diffs: _diffs, ...tool } = event.tool;
  const output = appendOmittedNotice(
    boundToolField(tool.output, MAX_TOOL_OUTPUT_BYTES),
    diffsResult?.notice,
  );
  return {
    ...event,
    tool: {
      ...tool,
      ...(tool.input !== undefined
        ? { input: boundToolField(tool.input, MAX_TOOL_INPUT_BYTES) }
        : {}),
      ...(output !== undefined ? { output } : {}),
      ...(diffsResult?.diffs ? { diffs: diffsResult.diffs } : {}),
    },
    ...(diffsResult?.notice ? { data: { ...event.data, diffsOmitted: diffsResult.notice } } : {}),
  };
}

/** Bound observations without changing command acceptance or authoritative results. */
export function compactEventDiagnostics(event: NativeEventInput): NativeEventInput {
  const bounded = compactToolEvent(compactInitialToolDiffs(withoutRawToolData(event)));
  if (Buffer.byteLength(JSON.stringify(bounded)) <= MAX_DIAGNOSTIC_EVENT_BYTES) return bounded;
  const diffsResult = bounded.tool?.diffs?.length
    ? compactToolDiffs(bounded.tool.diffs, 64 * 1024)
    : undefined;
  const notice = diffsResult?.notice;
  const compactedData = bounded.data
    ? Object.fromEntries(
        Object.entries(bounded.data).map(([key, value]) => [key, compactDiagnostic(value)]),
      )
    : undefined;
  return {
    ...bounded,
    ...(bounded.text && !bounded.type.startsWith('command.')
      ? { text: compactDiagnostic(bounded.text) }
      : {}),
    ...(bounded.chunk ? { chunk: compactDiagnostic(bounded.chunk) } : {}),
    ...(bounded.tool ? { tool: compactOversizedTool(bounded.tool, diffsResult) } : {}),
    ...(compactedData || notice
      ? {
          data: {
            ...compactedData,
            ...(notice ? { diffsOmitted: notice } : {}),
          },
        }
      : {}),
  };
}
