import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type {
  NativeSessionTool,
  NativeToolDiff,
  NativeToolKind,
  NativeTurnUsage,
} from '@farmslot/protocol';
import { PI_THINKING_LEVELS } from '@farmslot/protocol/contracts/runs';

import { acpObject as piObject } from './acp-rpc.js';
import { type PiRecord, PiRpc } from './pi-rpc.js';
import { NativeRequestRefused } from './process.js';
import type { NativeAdapter, NativeEventInput } from './types.js';

const { piReadOnlyReviewArgs } = createRequire(import.meta.url)(
  '../../scripts/workspace-trust.cjs',
) as { piReadOnlyReviewArgs: readonly string[] };

// Pi's bash tool has no default timeout; this extension gives a call without one 600 seconds.
// Tmux workers get the same default from Farmslot's observability extension.
const PI_BASH_TIMEOUT_EXTENSION = fileURLToPath(
  new URL('../../scripts/pi-bash-timeout.mjs', import.meta.url),
);

const piString = (value: unknown) => (typeof value === 'string' ? value : undefined);
const piNumber = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const LOCAL_MODEL_PATTERN = /^(?:localsparks|omlx)\//;

// Records that belong to the running agent loop; queue, retry and extension notices do not
// show that Pi took the prompt.
const RUN_EVENTS = new Set([
  'agent_start',
  'turn_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'agent_settled',
]);
const PI_THINKING = new RegExp(`:(${PI_THINKING_LEVELS.join('|')})$`);

// Pi's built-in tools. Extension tools read as `other`.
const PI_TOOL_KINDS: Record<string, NativeToolKind> = {
  bash: 'command',
  read: 'file-read',
  edit: 'file-edit',
  write: 'file-edit',
  grep: 'search',
  find: 'search',
  ls: 'search',
};

function piToolDiffs(name: string, input: PiRecord): NativeToolDiff[] | undefined {
  const path = piString(input.path);
  if (!path) return undefined;
  if (name === 'edit') {
    const diffs: NativeToolDiff[] = [];
    if (Array.isArray(input.edits)) {
      for (const item of input.edits) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const edit = item as PiRecord;
        const oldText = piString(edit.oldText);
        const newText = piString(edit.newText);
        if (oldText !== undefined && newText !== undefined) diffs.push({ path, oldText, newText });
      }
    }
    const oldText = piString(input.oldText);
    const newText = piString(input.newText);
    if (!diffs.length && oldText !== undefined && newText !== undefined) {
      diffs.push({ path, oldText, newText });
    }
    return diffs.length ? diffs : undefined;
  }
  if (name === 'write') {
    const content = piString(input.content);
    if (content !== undefined) return [{ path, oldText: null, newText: content }];
  }
  return undefined;
}

function piPartialOutputText(partial: unknown): string | undefined {
  if (typeof partial === 'string') return partial;
  if (!partial || typeof partial !== 'object' || Array.isArray(partial)) return undefined;
  const record = partial as PiRecord;
  if (Array.isArray(record.content)) {
    const texts: string[] = [];
    for (const block of record.content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const text = piString((block as PiRecord).text);
      if (text !== undefined) texts.push(text);
    }
    return texts.length ? texts.join('\n') : undefined;
  }
  return piString(record.text);
}

/** Extract the new incremental suffix whether the runner sends cumulative snapshots or raw chunks. */
function incrementalOutputDelta(previous: string, next: string): string {
  if (!next || next === previous) return '';
  if (!previous) return next;
  if (next.startsWith(previous)) return next.slice(previous.length);
  // Rolling-window truncation drops a leading prefix of `previous`; match on line boundaries.
  for (
    let offset = previous.indexOf('\n');
    offset >= 0;
    offset = previous.indexOf('\n', offset + 1)
  ) {
    const suffix = previous.slice(offset + 1);
    if (suffix && next.startsWith(suffix)) return next.slice(suffix.length);
  }
  return next;
}

function piTool(name: string, args: unknown): NativeSessionTool {
  const input = args && typeof args === 'object' ? (args as PiRecord) : {};
  const kind = Object.hasOwn(PI_TOOL_KINDS, name) ? PI_TOOL_KINDS[name] : 'other';
  const path = piString(input.path);
  const diffs = piToolDiffs(name, input);
  return {
    name,
    input: args,
    kind,
    ...(kind === 'command' && typeof input.command === 'string' ? { command: input.command } : {}),
    ...(kind !== 'command' && path ? { paths: [path] } : {}),
    ...(diffs ? { diffs } : {}),
  };
}

/**
 * Pi's JSONL RPC mode (`pi --mode rpc`). Pi runs its tools without asking and has no
 * sandbox of its own, as in its terminal: the session reports no approvals.
 */
export const piNativeAdapter: NativeAdapter = {
  capabilities: {
    contextCompaction: false,
    modes: ['default'],
    approvalModes: ['ask', 'bypass'],
    streaming: true,
    tools: true,
    approvals: false,
    questions: false,
    interrupt: true,
    resume: true,
    steer: true,
  },
  async start(options, emit) {
    if ((options.mode ?? 'default') !== 'default') throw new Error('Unsupported Pi mode');
    let nativeSessionId = '';
    let command:
      | {
          id: string;
          turnId: string;
          text: string;
          accepted: boolean;
          failure?: string;
          turnStartedAt?: number;
        }
      | undefined;
    let closed = false;
    // Pi sends a tool's arguments only when it starts, and sends cumulative snapshots on updates.
    const toolArgs = new Map<string, unknown>();
    const toolPartialText = new Map<string, string>();
    const publish = (event: NativeEventInput) =>
      emit({ commandId: command?.id, turnId: command?.turnId, ...event });
    // The prompt reply and the run's first event can arrive in either order.
    const accept = () => {
      if (!command || command.accepted) return;
      command.accepted = true;
      publish({ type: 'command.accepted', text: command.text });
    };
    const rpc = new PiRpc(
      options,
      [
        ...(options.filesystemPolicy ? piReadOnlyReviewArgs : []),
        '--extension',
        PI_BASH_TIMEOUT_EXTENSION,
        '--mode',
        'rpc',
        ...(options.model ? ['--model', options.model] : []),
        // A `:<thinking>` model suffix is the more specific choice; Pi lets `--thinking` win.
        ...(options.effort && !PI_THINKING.test(options.model ?? '')
          ? ['--thinking', options.effort]
          : []),
        ...(options.resumeSessionId ? ['--session', options.resumeSessionId] : []),
      ],
      (message) => {
        const type = message.type;
        if (type === 'extension_ui_request') {
          const method = message.method;
          // Extension dialogs have no native surface yet; answer so Pi does not wait.
          if (['select', 'confirm', 'input', 'editor'].includes(String(method)))
            rpc.write({ type: 'extension_ui_response', id: message.id, cancelled: true });
          return;
        }
        if (!command || !RUN_EVENTS.has(String(type))) return;
        accept();
        switch (type) {
          case 'agent_start':
            command.turnStartedAt ??= Date.now();
            publish({ type: 'turn.started' });
            break;
          case 'turn_start':
            command.turnStartedAt = Date.now();
            break;
          case 'message_update': {
            const update = piObject(message.assistantMessageEvent);
            if (update.type === 'text_delta')
              publish({ type: 'text.delta', text: piString(update.delta) ?? '' });
            else if (update.type === 'thinking_delta') {
              const text = piString(update.delta);
              if (text) publish({ type: 'thinking.delta', text });
            }
            break;
          }
          case 'message_end': {
            // Pi retries a failed model request itself, so only the last answer decides.
            const final = piObject(message.message);
            if (final.role === 'assistant') {
              command.failure =
                final.stopReason === 'error'
                  ? (piString(final.errorMessage) ?? 'Pi model request failed')
                  : undefined;
              const rawUsage =
                final.usage && typeof final.usage === 'object' && !Array.isArray(final.usage)
                  ? (final.usage as PiRecord)
                  : undefined;
              if (rawUsage) {
                const inputTokens = piNumber(rawUsage.input);
                const outputTokens = piNumber(rawUsage.output);
                const reasoningTokens =
                  piNumber(rawUsage.reasoning) ?? piNumber(rawUsage.thoughtTokens);
                const cacheReadTokens = piNumber(rawUsage.cacheRead);
                const costRecord =
                  rawUsage.cost &&
                  typeof rawUsage.cost === 'object' &&
                  !Array.isArray(rawUsage.cost)
                    ? (rawUsage.cost as PiRecord)
                    : undefined;
                const costUsd = piNumber(costRecord?.total);
                if (
                  inputTokens !== undefined ||
                  outputTokens !== undefined ||
                  reasoningTokens !== undefined ||
                  cacheReadTokens !== undefined ||
                  costUsd !== undefined
                ) {
                  const elapsedMs =
                    command.turnStartedAt !== undefined
                      ? Math.max(0, Date.now() - command.turnStartedAt)
                      : undefined;
                  const tokensPerSecond =
                    outputTokens !== undefined &&
                    outputTokens > 0 &&
                    elapsedMs !== undefined &&
                    elapsedMs > 0
                      ? Math.round((outputTokens / (elapsedMs / 1000)) * 10) / 10
                      : undefined;
                  const usage: NativeTurnUsage = {
                    ...(inputTokens !== undefined ? { inputTokens } : {}),
                    ...(outputTokens !== undefined ? { outputTokens } : {}),
                    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
                    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                    ...(costUsd !== undefined ? { costUsd } : {}),
                    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
                    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
                    local: LOCAL_MODEL_PATTERN.test(options.model ?? ''),
                  };
                  publish({ type: 'turn.usage', usage });
                }
              }
            }
            break;
          }
          case 'tool_execution_start': {
            const toolCallId = piString(message.toolCallId);
            toolArgs.set(String(message.toolCallId), message.args);
            if (toolCallId) toolPartialText.delete(toolCallId);
            publish({
              type: 'tool.started',
              nativeId: toolCallId,
              tool: { ...piTool(String(message.toolName), message.args), status: 'in_progress' },
            });
            break;
          }
          case 'tool_execution_update': {
            const toolCallId = piString(message.toolCallId);
            const partial = piPartialOutputText(message.partialResult);
            if (toolCallId && partial !== undefined) {
              const previous = toolPartialText.get(toolCallId) ?? '';
              const chunk = incrementalOutputDelta(previous, partial);
              toolPartialText.set(toolCallId, partial);
              if (chunk)
                publish({
                  type: 'tool.output.delta',
                  nativeId: toolCallId,
                  chunk,
                });
            }
            break;
          }
          case 'tool_execution_end': {
            const toolCallId = piString(message.toolCallId);
            if (toolCallId) toolPartialText.delete(toolCallId);
            publish({
              type: 'tool.completed',
              nativeId: toolCallId,
              tool: {
                ...piTool(String(message.toolName), toolArgs.get(String(message.toolCallId))),
                output: message.result,
                status: message.isError === true ? 'failed' : 'completed',
              },
            });
            break;
          }
          case 'agent_settled':
            if (command.failure && message.aborted !== true)
              publish({ type: 'error', text: command.failure });
            publish({
              type: 'turn.completed',
              status:
                message.aborted === true ? 'interrupted' : command.failure ? 'failed' : 'completed',
              data: { aborted: message.aborted === true },
            });
            command = undefined;
            toolArgs.clear();
            toolPartialText.clear();
            break;
        }
      },
      (error, processStopped, evidence) => {
        closed = true;
        publish({
          type: 'session.closed',
          ...(error ? { status: 'failed' as const } : {}),
          data: { processStopped, ...evidence, ...(error ? { error: error.message } : {}) },
        });
      },
    );
    // Pi replies to `prompt` only after its pre-run work, such as compaction, so the prompt
    // waits like ACP's session/prompt. `abort` replies once Pi has settled.
    const request = (record: PiRecord) =>
      rpc.request(
        record,
        record.type === 'prompt' ? null : record.type === 'abort' ? 60_000 : 30_000,
      );
    try {
      const state = piObject(await request({ type: 'get_state' }));
      nativeSessionId = piString(state.sessionId) ?? '';
      if (!nativeSessionId) throw new Error('Pi did not report its session');
      if (options.resumeSessionId && nativeSessionId !== options.resumeSessionId)
        throw new Error('Pi loaded a different native session');
      // Set the exact requested model, never a silent fallback. A bare ID leaves the
      // provider to Pi, and a `:<thinking>` suffix sets the level, as Pi's own `--model` does.
      if (options.model) {
        const requested = options.model.replace(PI_THINKING, '');
        const model = state.model === undefined ? {} : piObject(state.model);
        const selected = requested.includes('/')
          ? `${String(model.provider)}/${String(model.id)}`
          : model.id;
        if (selected !== requested) throw new Error(`Pi model is unavailable: ${options.model}`);
      }
      publish({
        type: 'session.started',
        nativeId: nativeSessionId,
        data: { identityConfirmed: true, sessionPath: piString(state.sessionFile) },
      });
    } catch (error) {
      await rpc.close();
      throw error;
    }
    return {
      nativeSessionId,
      capabilities: piNativeAdapter.capabilities,
      // Pi's native tools never ask; the advertised approvals=false remains authoritative.
      async setApprovalMode() {
        if (command) throw new Error('Wait for the current turn before changing approvals');
      },
      async send(text, id) {
        if (closed) throw new Error('Pi session is closed');
        if (command) throw new Error('Pi turn is still active');
        command = { id, turnId: randomUUID(), text, accepted: false };
        let data: PiRecord;
        try {
          data = piObject(await request({ type: 'prompt', message: text }));
        } catch (error) {
          command = undefined;
          throw error;
        }
        accept();
        // An extension command or input handler consumed the prompt: no run follows.
        if (data.disposition === 'handled') {
          publish({ type: 'turn.completed', status: 'completed', data: { handled: true } });
          command = undefined;
        }
      },
      // Pi delivers the message after the running turn's tool calls, before its next model call.
      async steer(text, id) {
        if (closed) throw new Error('Pi session is closed');
        if (!command)
          throw new NativeRequestRefused('Pi has no running turn to add the message to');
        const turnId = command.turnId;
        await request({ type: 'steer', message: text });
        publish({ type: 'command.accepted', commandId: id, turnId, text });
      },
      async respond() {
        throw new Error('Pi sessions have no native requests to answer');
      },
      async interrupt() {
        if (closed) throw new Error('Pi session is closed');
        if (!command) throw new Error('No active native turn to interrupt');
        // Pi keeps queued steering through an abort; a stopped turn's steer must not run later.
        await request({ type: 'clear_queue' });
        await request({ type: 'abort' });
      },
      close: () => rpc.close(),
    };
  },
};
