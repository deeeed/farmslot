import type { NativeToolDiff } from '@farmslot/protocol';
import { NATIVE_CONVERSATION_LIMITS } from '@farmslot/protocol/rpc';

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

/** Bound observations without changing command acceptance or authoritative results. */
export function compactEventDiagnostics(event: NativeEventInput): NativeEventInput {
  const bounded = compactInitialToolDiffs(event);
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
