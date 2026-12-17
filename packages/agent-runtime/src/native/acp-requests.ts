import type {
  NativeSessionResponse,
  NativeSessionTool,
  NativeToolDiff,
  NativeToolKind,
} from '@farmslot/protocol';
import { nativeSubagentIdFromToolCallId } from '@farmslot/protocol/client-cache';

import { type AcpObject, acpObject, acpString } from './acp-rpc.js';
import type { AcpSubagentTracker, AcpToolEventScope } from './acp-subagents.js';
import { type AcpAutoApprovalReason, SAFE_READ_ALLOWLIST_REASON } from './safe-read-approval.js';
import type { NativeEventInput } from './types.js';

export interface AcpRequestProvenance {
  toolCallId?: string;
  subagentId?: string;
}

/** Resolve foreign subagent provenance for an ACP client request (excluding `nativeSessionId`). */
export function resolveAcpRequestProvenance(
  method: string,
  params: AcpObject,
  nativeSessionId: string,
): AcpRequestProvenance {
  const rawToolCallId =
    method === 'session/request_permission' ? acpObject(params.toolCall).toolCallId : undefined;
  const toolCallId = typeof rawToolCallId === 'string' && rawToolCallId ? rawToolCallId : undefined;
  const subagentId = nativeSubagentIdFromToolCallId(toolCallId, nativeSessionId);
  return { toolCallId, subagentId };
}

/** Strip any runner-sent `subagentId` and attach adapter-resolved provenance (`null` for parent). */
export function withAcpProvenanceData(
  base: Record<string, unknown> | undefined,
  provenance: AcpRequestProvenance,
): Record<string, unknown> {
  const { subagentId: _rawSubagentId, ...sanitized } = base ?? {};
  return {
    ...sanitized,
    ...(provenance.toolCallId ? { toolCallId: provenance.toolCallId } : {}),
    subagentId: provenance.subagentId ?? null,
  };
}

/** Build the journaled automatic `approval.resolved` event for ACP auto-approval grants. */
export function buildAcpAutoApprovalEvent(
  messageId: string | number,
  request: AcpPendingRequest,
  reason: AcpAutoApprovalReason,
  provenance: AcpRequestProvenance,
): NativeEventInput {
  const nativeId = `${typeof messageId}:${messageId}`;
  return {
    type: 'approval.resolved',
    nativeId,
    request: { ...request.event.request!, id: nativeId },
    data: withAcpProvenanceData(
      {
        decision: 'approve',
        automatic: true,
        ...(reason === SAFE_READ_ALLOWLIST_REASON
          ? { approvalMode: 'ask', reason }
          : reason === 'worker-launch'
            ? { policy: 'worker-launch' }
            : { approvalMode: 'bypass' }),
      },
      provenance,
    ),
  };
}

/** Keep standard file edits in the shared tool contract; renderers never decode ACP. */
export function acpToolDiffs(content: unknown): NativeToolDiff[] | undefined {
  if (content === undefined) return undefined;
  if (!Array.isArray(content)) throw new Error('Invalid ACP tool content');
  const diffs: NativeToolDiff[] = [];
  for (const item of content) {
    const block = acpObject(item);
    if (block.type !== 'diff') continue;
    if (block.oldText !== undefined && block.oldText !== null && typeof block.oldText !== 'string')
      throw new Error('Invalid ACP previous file text');
    diffs.push({
      path: acpString(block.path),
      oldText: block.oldText ?? null,
      newText: acpString(block.newText),
    });
  }
  return diffs.length ? diffs : undefined;
}

/** Build tool event `data` stripping inline diff text and spoofed runner `subagentId`. */
export function buildAcpToolDetails(
  update: AcpObject,
  blocks: AcpObject[] | undefined,
  diffs: NativeToolDiff[] | undefined,
  subagentId: string | undefined,
): Record<string, unknown> {
  const baseDetails = diffs
    ? {
        ...update,
        // Old/new text is stored once in tool.diffs; retain other provider metadata.
        content: blocks?.map((block) => {
          if (block.type !== 'diff') return block;
          const { oldText: _old, newText: _new, ...metadata } = block;
          return metadata;
        }),
      }
    : update;
  // Strip any raw runner-sent `subagentId` and record adapter-resolved provenance (`null` for parent).
  const { subagentId: _rawToolSubagentId, ...sanitizedDetails } = baseDetails;
  return { ...sanitizedDetails, subagentId: subagentId ?? null };
}

export interface AcpPendingRequest {
  event: NativeEventInput;
  response(value: NativeSessionResponse): AcpObject;
}

export function acpPermission(
  params: AcpObject,
  previous?: NativeEventInput['tool'],
): AcpPendingRequest {
  const tool = acpObject(params.toolCall);
  if (!Array.isArray(params.options)) throw new Error('ACP permission options are missing');
  const options = params.options.map(acpObject);
  const title =
    typeof tool.title === 'string' ? tool.title : (previous?.name ?? 'Allow runner action?');
  const input = tool.rawInput ?? previous?.input;
  return {
    event: {
      type: 'approval.requested',
      request: {
        id: '',
        title,
        detail: JSON.stringify(input ?? tool.content ?? []),
        tool: { name: title, input },
      },
      data: { toolCall: tool, options },
    },
    response(value) {
      if (!value.decision) throw new Error('Approval response requires a decision');
      // Always grant only this operation. Session-wide grants exceed this response's scope.
      const option = options.find(
        (option) => option.kind === (value.decision === 'approve' ? 'allow_once' : 'reject_once'),
      );
      if (!option) {
        if (value.decision === 'deny') return { outcome: { outcome: 'cancelled' } };
        throw new Error('Runner did not offer a one-time permission grant');
      }
      return { outcome: { outcome: 'selected', optionId: acpString(option.optionId) } };
    },
  };
}

/** Documented Cursor ACP extensions; no credential or agent-loop implementation. */
export function cursorRequest(method: string, params: AcpObject): AcpPendingRequest | undefined {
  if (method === 'cursor/create_plan')
    return {
      event: {
        type: 'approval.requested',
        request: {
          id: '',
          title: typeof params.name === 'string' ? params.name : 'Approve plan',
          detail: acpString(params.plan),
        },
        data: params,
      },
      response(value) {
        if (!value.decision) throw new Error('Plan approval requires a decision');
        return { outcome: { outcome: value.decision === 'approve' ? 'accepted' : 'rejected' } };
      },
    };
  if (method !== 'cursor/ask_question') return;
  if (!Array.isArray(params.questions)) throw new Error('Cursor questions are missing');
  const questions = params.questions.map((raw) => {
    const q = acpObject(raw);
    if (!Array.isArray(q.options)) throw new Error('Cursor question options are missing');
    const options = q.options.map((raw) => {
      const option = acpObject(raw);
      return { id: acpString(option.id), label: acpString(option.label) };
    });
    if (new Set(options.map((option) => option.label)).size !== options.length)
      throw new Error('Cursor question option labels are ambiguous');
    return {
      id: acpString(q.id),
      prompt: acpString(q.prompt),
      multiSelect: q.allowMultiple === true,
      options,
    };
  });
  return {
    event: {
      type: 'question.requested',
      request: {
        id: '',
        title: typeof params.title === 'string' ? params.title : 'Answer runner questions',
        questions,
      },
      data: params,
    },
    response(value) {
      if (!value.answers) throw new Error('Question response requires answers');
      return {
        outcome: {
          outcome: 'answered',
          answers: questions.map((q) => {
            const selected = value.answers![q.id];
            if (!selected?.length || (!q.multiSelect && selected.length !== 1))
              throw new Error('Each question requires a valid selection');
            return {
              questionId: q.id,
              selectedOptionIds: selected.map((label) => {
                const option = q.options.find((option) => option.label === label);
                if (!option) throw new Error('Unknown question option');
                return option.id;
              }),
            };
          }),
        },
      };
    },
  };
}

export interface AcpToolPartialState {
  text?: string;
  stdout?: string;
  stderr?: string;
}

function isAcpRecord(value: unknown): value is AcpObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function acpIncrementalDelta(previous: string, next: string): string {
  if (!next || next === previous) return '';
  if (!previous) return next;
  if (next.startsWith(previous)) return next.slice(previous.length);
  return next;
}

function acpToolOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return undefined;
  const texts: string[] = [];
  for (const item of output) {
    if (!isAcpRecord(item)) continue;
    const nested = isAcpRecord(item.content) ? item.content : undefined;
    const text =
      typeof item.text === 'string'
        ? item.text
        : typeof nested?.text === 'string'
          ? nested.text
          : undefined;
    if (text !== undefined) texts.push(text);
  }
  return texts.length ? texts.join('\n') : undefined;
}

export function seedAcpToolPartialState(output: unknown): AcpToolPartialState | undefined {
  if (
    isAcpRecord(output) &&
    (typeof output.stdout === 'string' || typeof output.stderr === 'string')
  ) {
    return {
      ...(typeof output.stdout === 'string' ? { stdout: output.stdout } : {}),
      ...(typeof output.stderr === 'string' ? { stderr: output.stderr } : {}),
    };
  }
  const text = acpToolOutputText(output);
  return text !== undefined ? { text } : undefined;
}

export function emitAcpToolOutputDelta(
  toolPartialState: Map<string, AcpToolPartialState>,
  id: string,
  output: unknown,
  publish: (event: NativeEventInput) => void,
  subagentId?: string,
): void {
  const state = toolPartialState.get(id) ?? {};
  const data = { subagentId: subagentId ?? null };
  if (
    isAcpRecord(output) &&
    (typeof output.stdout === 'string' || typeof output.stderr === 'string')
  ) {
    for (const stream of ['stdout', 'stderr'] as const) {
      const value = output[stream];
      if (typeof value !== 'string') continue;
      const chunk = acpIncrementalDelta(state[stream] ?? '', value);
      state[stream] = value;
      if (chunk) publish({ type: 'tool.output.delta', nativeId: id, chunk, stream, data });
    }
    toolPartialState.set(id, state);
    return;
  }
  const partial = acpToolOutputText(output);
  if (partial !== undefined) {
    const chunk = acpIncrementalDelta(state.text ?? '', partial);
    state.text = partial;
    toolPartialState.set(id, state);
    if (chunk) publish({ type: 'tool.output.delta', nativeId: id, chunk, data });
  }
}

const ACP_TOOL_KINDS: Record<string, NativeToolKind> = {
  execute: 'command',
  read: 'file-read',
  edit: 'file-edit',
  delete: 'file-edit',
  move: 'file-edit',
  search: 'search',
  fetch: 'web',
};

/**
 * What an ACP tool call does. An update that omits a field keeps the call's earlier value: Cursor
 * refreshes a shell call's input with its command without repeating the call's kind.
 */
function acpToolKind(
  update: AcpObject,
  previous: Pick<NativeSessionTool, 'kind'> | undefined,
): Pick<NativeSessionTool, 'kind' | 'command' | 'paths'> {
  const kind =
    typeof update.kind === 'string'
      ? Object.hasOwn(ACP_TOOL_KINDS, update.kind)
        ? ACP_TOOL_KINDS[update.kind]
        : 'other'
      : undefined;
  const input =
    update.rawInput && typeof update.rawInput === 'object'
      ? (update.rawInput as Record<string, unknown>)
      : {};
  const paths = (Array.isArray(update.locations) ? update.locations : []).flatMap(
    (location: unknown) => {
      const path =
        location && typeof location === 'object'
          ? (location as { path?: unknown }).path
          : undefined;
      return typeof path === 'string' ? [path] : [];
    },
  );
  return {
    ...(kind ? { kind } : {}),
    ...((kind ?? previous?.kind) === 'command' && typeof input.command === 'string'
      ? { command: input.command }
      : {}),
    ...(paths.length ? { paths } : {}),
  };
}

/** Clear parent-scoped tool maps when a parent turn finishes while preserving active child tools. */
export function clearAcpParentTools(
  tools: Map<string, NonNullable<NativeEventInput['tool']>>,
  toolPartialState: Map<string, AcpToolPartialState>,
  toolScopes: Map<string, AcpToolEventScope>,
  nativeSessionId: string,
): void {
  for (const key of [...tools.keys()]) {
    if (!nativeSubagentIdFromToolCallId(key, nativeSessionId)) tools.delete(key);
  }
  for (const key of [...toolPartialState.keys()]) {
    if (!nativeSubagentIdFromToolCallId(key, nativeSessionId)) toolPartialState.delete(key);
  }
  for (const key of [...toolScopes.keys()]) {
    if (!nativeSubagentIdFromToolCallId(key, nativeSessionId)) toolScopes.delete(key);
  }
}

function buildAcpToolFromUpdate(
  update: AcpObject,
  previous: NonNullable<NativeEventInput['tool']> | undefined,
  blocks: AcpObject[] | undefined,
  diffs: NativeToolDiff[] | undefined,
): { tool: NonNullable<NativeEventInput['tool']>; output: unknown } {
  const content = diffs ? blocks?.filter((block) => block.type !== 'diff') : update.content;
  const output =
    update.rawOutput ?? (Array.isArray(content) && !content.length ? undefined : content);
  const tool = {
    ...previous,
    name: typeof update.title === 'string' ? update.title : (previous?.name ?? 'Runner tool'),
    ...acpToolKind(update, previous),
    ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(diffs
      ? {
          diffs,
          paths: [...new Set([...(previous?.paths ?? []), ...diffs.map((diff) => diff.path)])],
        }
      : {}),
    ...(typeof update.status === 'string' ? { status: update.status } : {}),
  };
  return { tool, output };
}

const MAX_RETAINED_ACP_TOOLS = 256;

function pruneSettledTools(
  tools: Map<string, NonNullable<NativeEventInput['tool']>>,
  toolScopes: Map<string, AcpToolEventScope>,
): void {
  if (tools.size <= MAX_RETAINED_ACP_TOOLS) return;
  for (const [key, entry] of tools) {
    if (tools.size <= MAX_RETAINED_ACP_TOOLS) break;
    if (entry.status === 'completed' || entry.status === 'failed') {
      tools.delete(key);
      toolScopes.delete(key);
    }
  }
}

/** Process one ACP `tool_call` or `tool_call_update` for either parent or background child. */
export function handleAcpToolUpdate(args: {
  update: AcpObject;
  kind: 'tool_call' | 'tool_call_update';
  id: string;
  subagentId: string | undefined;
  currentScope: AcpToolEventScope;
  tools: Map<string, NonNullable<NativeEventInput['tool']>>;
  toolPartialState: Map<string, AcpToolPartialState>;
  toolScopes: Map<string, AcpToolEventScope>;
  publish: (event: NativeEventInput) => void;
  subagents: AcpSubagentTracker;
}): void {
  const {
    update,
    kind,
    id,
    subagentId,
    currentScope,
    tools,
    toolPartialState,
    toolScopes,
    publish,
    subagents,
  } = args;
  const previous = tools.get(id);
  const scope = toolScopes.get(id) ?? currentScope;
  if (!toolScopes.has(id)) toolScopes.set(id, scope);
  const scopedPublish = (event: NativeEventInput) =>
    publish({ ...event, commandId: scope.commandId, turnId: scope.turnId });
  const blocks =
    update.content === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(update.content)) throw new Error('Invalid ACP tool content');
          return update.content.map(acpObject);
        })();
  const diffs = acpToolDiffs(blocks);
  const details = buildAcpToolDetails(update, blocks, diffs, subagentId);
  const { tool, output } = buildAcpToolFromUpdate(update, previous, blocks, diffs);
  if (!previous) {
    scopedPublish({ type: 'tool.started', nativeId: id, tool, data: details });
    subagents.onToolStarted(id, tool, subagentId);
    if (output !== undefined) {
      const seeded = seedAcpToolPartialState(output);
      if (seeded) toolPartialState.set(id, seeded);
    }
  }
  tools.set(id, tool);
  const isTerminal = tool.status === 'completed' || tool.status === 'failed';
  const lateSpawnResult =
    isTerminal &&
    previous?.status === tool.status &&
    subagents.hasPendingSpawn(id) &&
    output !== undefined &&
    output !== previous?.output;
  if (isTerminal && (previous?.status !== tool.status || diffs !== undefined || lateSpawnResult)) {
    toolPartialState.delete(id);
    subagents.emitToolCompleted(id, tool, details, subagentId, scope);
    pruneSettledTools(tools, toolScopes);
    // Terminal status can precede the provider hook's corrected file diff or late spawn output.
    // Repeated completion is an upsert under the same native tool identity.
  } else if (previous && kind === 'tool_call_update' && !isTerminal && output !== undefined) {
    emitAcpToolOutputDelta(toolPartialState, id, output, scopedPublish, subagentId);
  }
}
