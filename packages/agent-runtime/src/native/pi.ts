import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPiFarmslotHarnessProfileId,
  type NativeAttachmentKind,
  type NativeSessionCapabilities,
  type NativeSessionTool,
  type NativeToolDiff,
  type NativeToolKind,
  type NativeTurnUsage,
  normalizeHarnessProfileId,
} from '@farmslot/protocol';
import { PI_THINKING_LEVELS } from '@farmslot/protocol/contracts/runs';

import { acpObject as piObject } from './acp-rpc.js';
import { buildPiPromptPayload } from './attachment-delivery.js';
import { type PiRecord, PiRpc } from './pi-rpc.js';
import { NativeRequestRefused } from './process.js';
import type { NativeAdapter, NativeAdapterOptions, NativeEventInput } from './types.js';

const { piReadOnlyReviewArgs } = createRequire(import.meta.url)(
  '../../scripts/workspace-trust.cjs',
) as { piReadOnlyReviewArgs: readonly string[] };

// Pi's bash tool has no default timeout; this extension gives a call without one 600 seconds.
// Tmux workers get the same default from Farmslot's observability extension.
const PI_BASH_TIMEOUT_EXTENSION = fileURLToPath(
  new URL('../../scripts/pi-bash-timeout.mjs', import.meta.url),
);

/**
 * Resolve the workspace/deployed `@farmslot/pi-extension` entry path for native `pi --mode rpc`.
 * Prefers the compiled `dist/extension.js` artifact, falls back to `src/extension.ts`,
 * and fails closed if no extension entry exists on the execution host.
 */
export function resolveWorkspacePiExtensionPath(overridePath?: string): string {
  if (overridePath?.trim()) {
    const explicit = overridePath.trim();
    if (!existsSync(explicit)) {
      throw new Error(`pi-farmslot-v1 extension entry not found at configured path: ${explicit}`);
    }
    return explicit;
  }
  const candidates = [
    // Monorepo workspace or sibling node_modules/@farmslot/pi-extension layout.
    fileURLToPath(new URL('../../../pi-extension/dist/extension.js', import.meta.url)),
    fileURLToPath(new URL('../../../pi-extension/src/extension.ts', import.meta.url)),
    // Deployed node layout: <nodeDir>/node_modules/@farmslot/agent-runtime/{dist,src}/native/pi.*
    fileURLToPath(
      new URL('../../../../../packages/pi-extension/dist/extension.js', import.meta.url),
    ),
    fileURLToPath(
      new URL('../../../../../packages/pi-extension/src/extension.ts', import.meta.url),
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `pi-farmslot-v1 requires @farmslot/pi-extension, but no extension entry was found on this host (checked ${candidates.join(', ')})`,
  );
}

export function buildPiNativeArgs(
  options: Pick<
    NativeAdapterOptions,
    | 'filesystemPolicy'
    | 'model'
    | 'effort'
    | 'resumeSessionId'
    | 'harnessProfileId'
    | 'piExtensionPath'
  >,
): string[] {
  const profileId = normalizeHarnessProfileId(options.harnessProfileId);
  const piExtensionActive = isPiFarmslotHarnessProfileId(profileId);
  const reviewArgs = options.filesystemPolicy ? [...piReadOnlyReviewArgs] : [];
  const isolateAmbientExtensions = Boolean(profileId) && !reviewArgs.includes('--no-extensions');
  return [
    ...reviewArgs,
    ...(isolateAmbientExtensions ? ['--no-extensions'] : []),
    '--extension',
    PI_BASH_TIMEOUT_EXTENSION,
    ...(piExtensionActive
      ? ['--extension', resolveWorkspacePiExtensionPath(options.piExtensionPath)]
      : []),
    '--mode',
    'rpc',
    ...(options.model ? ['--model', options.model] : []),
    // A `:<thinking>` model suffix is the more specific choice; Pi lets `--thinking` win.
    ...(options.effort && !PI_THINKING.test(options.model ?? '')
      ? ['--thinking', options.effort]
      : []),
    ...(options.resumeSessionId ? ['--session', options.resumeSessionId] : []),
  ];
}

export function buildPiNativeEnv(
  options: Pick<NativeAdapterOptions, 'env' | 'harnessProfileId'>,
): NodeJS.ProcessEnv | undefined {
  const profileId = normalizeHarnessProfileId(options.harnessProfileId);
  if (!profileId) return options.env;
  return {
    ...(options.env ?? process.env),
    FARMSLOT_HARNESS_PROFILE: profileId,
    // Keep opt-in explore subagent strictly OFF under managed profiles so host env cannot leak.
    FARMSLOT_PI_SUBAGENT: '0',
  };
}

const piString = (value: unknown) => (typeof value === 'string' ? value : undefined);
const piNumber = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const LOCAL_PROVIDERS = new Set(['localsparks', 'omlx', 'ollama', 'lmstudio', 'sparks']);
const MAX_WRITE_BEFORE_BYTES = 128 * 1024;

type PiWriteBefore = { kind: 'new' } | { kind: 'existing'; text: string } | { kind: 'unknown' };

function isLocalPiProvider(
  messageProvider: string | undefined,
  requestedModel: string | undefined,
  sessionProvider: string | undefined,
): boolean {
  const requestedProvider =
    requestedModel && requestedModel.includes('/')
      ? requestedModel.slice(0, requestedModel.indexOf('/'))
      : undefined;
  const resolved = (messageProvider ?? requestedProvider ?? sessionProvider)?.trim().toLowerCase();
  return resolved !== undefined && LOCAL_PROVIDERS.has(resolved);
}

function captureWriteBefore(cwd: string, args: unknown): PiWriteBefore {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as PiRecord) : {};
  const path = piString(input.path);
  if (!path) return { kind: 'unknown' };
  const target = resolve(cwd, path);
  try {
    const info = statSync(target);
    if (!info.isFile() || info.size > MAX_WRITE_BEFORE_BYTES) return { kind: 'unknown' };
    const buffer = readFileSync(target);
    if (buffer.includes(0)) return { kind: 'unknown' };
    return { kind: 'existing', text: buffer.toString('utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'new' };
    return { kind: 'unknown' };
  }
}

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

function piToolDiffs(
  name: string,
  input: PiRecord,
  writeBefore?: PiWriteBefore,
): NativeToolDiff[] | undefined {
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
    if (content === undefined) return undefined;
    if (writeBefore?.kind === 'new') return [{ path, oldText: null, newText: content }];
    if (writeBefore?.kind === 'existing')
      return [{ path, oldText: writeBefore.text, newText: content }];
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

const PI_TOOL_CMD_TITLE_CHARS = 72;
const PI_TOOL_SEARCH_TITLE_CHARS = 60;

function truncateToolTitle(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

/** Concise, scannable title for a Pi tool invocation (`read bootstrap.md`, `$ yarn test`, `grep foo`). */
export function piToolTitle(name: string, args: unknown): string | undefined {
  const lower = name.trim().toLowerCase();
  const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as PiRecord) : {};
  if (lower === 'read' || lower === 'write' || lower === 'edit') {
    const rawPath = piString(input.path) ?? piString(input.file_path);
    const trimmed = rawPath?.trim();
    if (!trimmed) return undefined;
    const base = trimmed.replace(/\/+$/, '').split('/').at(-1) || trimmed;
    return `${lower} ${base}`;
  }
  if (lower === 'bash' || lower === 'shell' || lower === 'exec') {
    const rawCommand = piString(input.command) ?? piString(input.cmd);
    const firstLine = rawCommand?.trim().split(/\r?\n/)[0]?.trim();
    if (!firstLine) return undefined;
    return `$ ${truncateToolTitle(firstLine, PI_TOOL_CMD_TITLE_CHARS)}`;
  }
  if (lower === 'grep' || lower === 'search' || lower === 'glob' || lower === 'find') {
    const rawQuery =
      piString(input.pattern) ??
      piString(input.query) ??
      piString(input.glob) ??
      piString(input.path);
    const firstLine = rawQuery?.trim().split(/\r?\n/)[0]?.trim();
    if (!firstLine) return undefined;
    return `${lower} ${truncateToolTitle(firstLine, PI_TOOL_SEARCH_TITLE_CHARS)}`;
  }
  return undefined;
}

function piTool(
  name: string,
  args: unknown,
  options?: { applied?: boolean; writeBefore?: PiWriteBefore },
): NativeSessionTool {
  const input = args && typeof args === 'object' ? (args as PiRecord) : {};
  const kind = Object.hasOwn(PI_TOOL_KINDS, name) ? PI_TOOL_KINDS[name] : 'other';
  const path = piString(input.path);
  const title = piToolTitle(name, args);
  const diffs = options?.applied ? piToolDiffs(name, input, options.writeBefore) : undefined;
  return {
    name,
    ...(title ? { title } : {}),
    input: args,
    kind,
    ...(kind === 'command' && typeof input.command === 'string' ? { command: input.command } : {}),
    ...(kind !== 'command' && path ? { paths: [path] } : {}),
    ...(diffs ? { diffs } : {}),
  };
}

/**
 * Derive Pi's declared attachment kinds strictly from Pi's reported model metadata.
 * Fails closed on vision/audio when `state.model.input` does not explicitly include them
 * (e.g. local text-only models or older Pi builds that omit `input`).
 */
export function piDeclaredAttachments(stateModel: PiRecord): NativeAttachmentKind[] {
  const inputs = Array.isArray(stateModel.input)
    ? stateModel.input.filter((item): item is string => typeof item === 'string')
    : [];
  const kinds: NativeAttachmentKind[] = [];
  if (inputs.includes('image')) kinds.push('image');
  if (inputs.includes('audio')) kinds.push('audio');
  // Pi sessions can inspect staged document files on disk.
  kinds.push('document');
  return kinds;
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
    attachments: ['document'],
  },
  async start(options, emit) {
    if ((options.mode ?? 'default') !== 'default') throw new Error('Unsupported Pi mode');
    let nativeSessionId = '';
    let sessionProvider: string | undefined;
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
    const writeBefore = new Map<string, PiWriteBefore>();
    const publish = (event: NativeEventInput) =>
      emit({ commandId: command?.id, turnId: command?.turnId, ...event });
    // The prompt reply and the run's first event can arrive in either order.
    const accept = () => {
      if (!command || command.accepted) return;
      command.accepted = true;
      publish({ type: 'command.accepted', text: command.text });
    };
    const rpc = new PiRpc(
      {
        ...options,
        env: buildPiNativeEnv(options),
      },
      buildPiNativeArgs(options),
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
                    local: isLocalPiProvider(
                      piString(final.provider),
                      options.model,
                      sessionProvider,
                    ),
                  };
                  publish({ type: 'turn.usage', usage });
                }
              }
            }
            break;
          }
          case 'tool_execution_start': {
            const toolCallId = piString(message.toolCallId);
            const toolName = String(message.toolName);
            toolArgs.set(String(message.toolCallId), message.args);
            if (toolCallId) {
              toolPartialText.delete(toolCallId);
              if (toolName === 'write') {
                writeBefore.set(toolCallId, captureWriteBefore(options.cwd, message.args));
              } else {
                writeBefore.delete(toolCallId);
              }
            }
            publish({
              type: 'tool.started',
              nativeId: toolCallId,
              tool: { ...piTool(toolName, message.args), status: 'in_progress' },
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
            const before = toolCallId ? writeBefore.get(toolCallId) : undefined;
            if (toolCallId) {
              toolPartialText.delete(toolCallId);
              writeBefore.delete(toolCallId);
            }
            const failed = message.isError === true;
            publish({
              type: 'tool.completed',
              nativeId: toolCallId,
              tool: {
                ...piTool(String(message.toolName), toolArgs.get(String(message.toolCallId)), {
                  applied: !failed,
                  writeBefore: before,
                }),
                output: message.result,
                status: failed ? 'failed' : 'completed',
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
            writeBefore.clear();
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
    let sessionCapabilities: NativeSessionCapabilities = piNativeAdapter.capabilities;
    try {
      const state = piObject(await request({ type: 'get_state' }));
      nativeSessionId = piString(state.sessionId) ?? '';
      if (!nativeSessionId) throw new Error('Pi did not report its session');
      if (options.resumeSessionId && nativeSessionId !== options.resumeSessionId)
        throw new Error('Pi loaded a different native session');
      const stateModel = state.model === undefined ? {} : piObject(state.model);
      sessionProvider = piString(stateModel.provider);
      sessionCapabilities = {
        ...piNativeAdapter.capabilities,
        attachments: piDeclaredAttachments(stateModel),
      };
      // Set the exact requested model, never a silent fallback. A bare ID leaves the
      // provider to Pi, and a `:<thinking>` suffix sets the level, as Pi's own `--model` does.
      if (options.model) {
        const requested = options.model.replace(PI_THINKING, '');
        const selected = requested.includes('/')
          ? `${String(stateModel.provider)}/${String(stateModel.id)}`
          : stateModel.id;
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
      capabilities: sessionCapabilities,
      // Pi's native tools never ask; the advertised approvals=false remains authoritative.
      async setApprovalMode() {
        if (command) throw new Error('Wait for the current turn before changing approvals');
      },
      async send(text, id, attachments) {
        if (closed) throw new Error('Pi session is closed');
        if (command) throw new Error('Pi turn is still active');
        const payload = buildPiPromptPayload(text, attachments);
        command = { id, turnId: randomUUID(), text, accepted: false };
        let data: PiRecord;
        try {
          data = piObject(
            await request({
              type: 'prompt',
              message: payload.message,
              ...(payload.images ? { images: payload.images } : {}),
            }),
          );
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
      async steer(text, id, attachments) {
        if (closed) throw new Error('Pi session is closed');
        if (!command)
          throw new NativeRequestRefused('Pi has no running turn to add the message to');
        const turnId = command.turnId;
        let payload: ReturnType<typeof buildPiPromptPayload>;
        try {
          payload = buildPiPromptPayload(text, attachments);
        } catch (error) {
          throw new NativeRequestRefused(
            error instanceof Error ? error.message : 'Failed to prepare turn attachments',
          );
        }
        await request({
          type: 'steer',
          message: payload.message,
          ...(payload.images ? { images: payload.images } : {}),
        });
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
