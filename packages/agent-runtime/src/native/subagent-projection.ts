import {
  NATIVE_CONVERSATION_LIMITS,
  type NativeSessionEvent,
  type NativeSessionTool,
} from '@farmslot/protocol';

import { claudeToolKind } from './claude-headless.js';

/** Child tool output kept per projected event; the full output stays in the child transcript. */
const MAX_TOOL_OUTPUT_CHARS = 16 * 1024;
const MAX_TEXT_CHARS = NATIVE_CONVERSATION_LIMITS.textBytes;

type JsonRecord = Record<string, unknown>;
export type SubagentEventDraft = Omit<
  NativeSessionEvent,
  'sessionId' | 'sequence' | 'generation' | 'at' | 'commandId'
> & { at?: string; prompt?: true };

/** Assigns the identity a projected child event shares with its parent session's timeline. */
export class SubagentEventSink {
  readonly events: NativeSessionEvent[] = [];
  constructor(
    private readonly sessionId: string,
    private readonly generation: string,
    private readonly subagentId: string,
    public sequence: number,
  ) {}

  push(draft: SubagentEventDraft): void {
    const { at, prompt, ...rest } = draft;
    this.sequence += 1;
    this.events.push({
      ...rest,
      sessionId: this.sessionId,
      generation: this.generation,
      sequence: this.sequence,
      at: at ?? new Date(0).toISOString(),
      // Each child prompt is its own user message; everything else shares one child turn.
      commandId: prompt
        ? `subagent:${this.subagentId}:prompt:${this.sequence}`
        : `subagent:${this.subagentId}`,
    });
  }
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function bounded(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n… (truncated)`;
}

function blockText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((block) => text(asRecord(block)?.text))
    .filter((part): part is string => Boolean(part));
  return parts.length ? parts.join('\n') : undefined;
}

/** `<USER_REQUEST>…</USER_REQUEST>` holds the prompt Antigravity was given. */
function antigravityPrompt(content: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  return match?.[1] ?? content;
}

function antigravityToolStatus(status: string | undefined): string {
  if (status === 'DONE') return 'completed';
  if (status === 'RUNNING') return 'running';
  return 'failed';
}

function antigravityCall(call: unknown): NativeSessionTool {
  const rec = asRecord(call);
  const name = text(rec?.name) ?? 'Tool';
  const args = asRecord(rec?.args) ?? {};
  // Antigravity JSON-encodes each argument value.
  const decoded: JsonRecord = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') decoded[key] = value;
    else {
      try {
        decoded[key] = JSON.parse(value);
      } catch {
        decoded[key] = value; // A raw string argument is already its value.
      }
    }
  }
  const command = text(decoded.CommandLine);
  const path = text(decoded.Path) ?? text(decoded.AbsolutePath) ?? text(decoded.TargetFile);
  return {
    name,
    input: decoded,
    ...(command ? { kind: 'command' as const, command } : {}),
    ...(path ? { paths: [path] } : {}),
  };
}

/**
 * One Antigravity `transcript.jsonl` step. A planner step's tool calls are the steps that follow
 * it, so call `k` of step `i` pairs with the result row at step `i + 1 + k` without carried state.
 */
export function projectAntigravityStep(rec: JsonRecord, sink: SubagentEventSink): void {
  const type = text(rec.type)?.toUpperCase();
  const status = text(rec.status)?.toUpperCase();
  const at = text(rec.created_at);
  const step = typeof rec.step_index === 'number' ? rec.step_index : undefined;
  if (type === 'USER_INPUT') {
    const content = text(rec.content);
    if (content)
      sink.push({
        type: 'command.submitted',
        prompt: true,
        at,
        text: bounded(antigravityPrompt(content), MAX_TEXT_CHARS),
      });
    return;
  }
  if (type === 'PLANNER_RESPONSE') {
    const thinking = text(rec.thinking);
    if (thinking)
      sink.push({ type: 'thinking.delta', at, text: bounded(thinking, MAX_TEXT_CHARS) });
    const content = text(rec.content);
    if (content) sink.push({ type: 'text.delta', at, text: bounded(content, MAX_TEXT_CHARS) });
    const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
    calls.forEach((call, index) => {
      sink.push({
        type: 'tool.started',
        at,
        ...(step !== undefined ? { nativeId: `step:${step + 1 + index}` } : {}),
        tool: { ...antigravityCall(call), status: 'running' },
      });
    });
    const error = text(rec.error);
    if (error && status !== 'DONE') sink.push({ type: 'error', at, text: error });
    return;
  }
  if (type === 'GENERIC') {
    const output = text(rec.error) ?? text(rec.content) ?? '';
    const toolStatus = antigravityToolStatus(status);
    sink.push({
      type: toolStatus === 'running' ? 'tool.started' : 'tool.completed',
      at,
      ...(step !== undefined ? { nativeId: `step:${step}` } : {}),
      tool: { name: 'Tool', output: bounded(output, MAX_TOOL_OUTPUT_CHARS), status: toolStatus },
    });
    return;
  }
  if (type === 'ERROR_MESSAGE') {
    const error = text(rec.error) ?? text(rec.content);
    if (error) sink.push({ type: 'error', at, text: error });
  }
}

/** One line of a Claude Code child transcript (`subagents/agent-<id>.jsonl`). */
export function projectClaudeLine(rec: JsonRecord, sink: SubagentEventSink): void {
  const message = asRecord(rec.message);
  const at = text(rec.timestamp);
  if (!message) return;
  if (rec.type === 'user') {
    if (typeof message.content === 'string') {
      sink.push({
        type: 'command.submitted',
        prompt: true,
        at,
        text: bounded(message.content, MAX_TEXT_CHARS),
      });
      return;
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      const item = asRecord(block);
      if (item?.type === 'text' && text(item.text))
        sink.push({
          type: 'command.submitted',
          prompt: true,
          at,
          text: bounded(item.text as string, MAX_TEXT_CHARS),
        });
      else if (item?.type === 'tool_result' && text(item.tool_use_id))
        sink.push({
          type: 'tool.completed',
          at,
          nativeId: item.tool_use_id as string,
          tool: {
            name: 'Tool',
            output: bounded(blockText(item.content) ?? '', MAX_TOOL_OUTPUT_CHARS),
            status: item.is_error === true ? 'failed' : 'completed',
          },
        });
    }
    return;
  }
  if (rec.type !== 'assistant') return;
  for (const block of Array.isArray(message.content) ? message.content : []) {
    const item = asRecord(block);
    if (item?.type === 'thinking' && text(item.thinking))
      sink.push({
        type: 'thinking.delta',
        at,
        text: bounded(item.thinking as string, MAX_TEXT_CHARS),
      });
    else if (item?.type === 'text' && text(item.text))
      sink.push({ type: 'text.delta', at, text: bounded(item.text as string, MAX_TEXT_CHARS) });
    else if (item?.type === 'tool_use' && text(item.id)) {
      const name = text(item.name) ?? 'Tool';
      sink.push({
        type: 'tool.started',
        at,
        nativeId: item.id as string,
        tool: { name, input: item.input, status: 'running', ...claudeToolKind(name, item.input) },
      });
    }
  }
}
