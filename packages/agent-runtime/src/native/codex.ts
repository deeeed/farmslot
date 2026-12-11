import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

import type {
  NativeSessionResponse,
  NativeSessionTool,
  NativeStructuredResult,
} from '@farmslot/protocol';
import {
  DEFAULT_CODEX_EFFORT,
  resolveCodexReasoningEffort,
} from '@farmslot/protocol/contracts/runs';
import {
  nativeResultJsonSchema,
  nativeStructuredResult,
  PIPELINE_REPAIR_VISUAL_RESULT_SCHEMA,
  PIPELINE_VISUAL_RESULT_SCHEMA,
} from '@farmslot/protocol/recipe/pipeline-visual-judgments';

import { buildCodexTurnInput } from './attachment-delivery.js';
import { buildCodexAppServerArgs } from './codex-args.js';
import { handleCodexChildThreadNotification } from './codex-subagents.js';
import { CodexSessionUsageTracker } from './codex-usage.js';
import { handleCodexNonMessageItem } from './compaction-events.js';
import { nativeChecklist } from './plan.js';
import { JsonLineProcess, NativeRequestRefused } from './process.js';
import type { NativeAdapter, NativeEventInput } from './types.js';
import { validateNativeWorkerFilesystemPolicy } from './worker-launch.js';

const READ_ONLY_PROFILE = 'farmslot-read-only-source';
/**
 * The app-server leaves Codex's plan tool off unless the thread enables it; without it a turn
 * sends no `turn/plan/updated` (measured on 0.166). The tool only reports progress.
 */
const CODEX_PLAN_TOOL = { 'tools.update_plan.enabled': true };

/** Git's shared metadata can live outside a linked worktree's writable root. */
async function gitWritableRoot(cwd: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  let common: string;
  try {
    const result = await promisify(execFile)(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd, env, timeout: 10000 },
    );
    common = result.stdout.trim();
  } catch (error) {
    // Non-repository conversations need no extra write grant. Git's refusal
    // leaves the ordinary workspace sandbox in place rather than broadening it.
    if ((error as { code?: unknown }).code === 128) return undefined;
    throw error;
  }
  return realpath(common);
}

function wireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a native protocol object');
  return value as Record<string, unknown>;
}

function wireString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a native protocol string');
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The command line Codex ran, without the shell it wraps every command in:
 * `/bin/zsh -lc 'git status'` ran `git status`. Anything else stays as Codex sent it.
 */
export function codexCommandLine(command: string): string {
  const wrapped = /^(?:\S*\/)?(?:ba|z)?sh -l?c (.+)$/s.exec(command);
  return (wrapped && shellWord(wrapped[1])) || command;
}

/** The text as one shell word with its quoting removed, or undefined when it is not one word. */
function shellWord(text: string): string | undefined {
  let word = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return undefined;
      word += text.slice(i + 1, end);
      i = end;
    } else if (char === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\' && '"\\$`'.includes(text[j + 1] ?? '')) j++;
        word += text[j];
      }
      if (j >= text.length) return undefined;
      i = j;
    } else if (char === '\\') word += text[++i] ?? '';
    else if (/\s/.test(char)) return undefined;
    else word += char;
  }
  return word;
}

/** What a Codex item does: its kind, command line and files. */
function codexToolKind(
  itemType: string,
  item: Record<string, unknown>,
): Pick<NativeSessionTool, 'kind' | 'command' | 'paths'> {
  if (itemType === 'commandExecution') {
    const command = optionalString(item.command);
    return { kind: 'command', ...(command ? { command: codexCommandLine(command) } : {}) };
  }
  if (itemType === 'fileChange') {
    const paths = (Array.isArray(item.changes) ? item.changes : []).flatMap((change: unknown) => {
      const path =
        change && typeof change === 'object' ? (change as { path?: unknown }).path : undefined;
      return typeof path === 'string' ? [path] : [];
    });
    return { kind: 'file-edit', ...(paths.length ? { paths } : {}) };
  }
  return { kind: itemType === 'webSearch' ? 'web' : 'other' };
}

function questions(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('Expected native question list');
  return value.map((entry) => {
    const question = wireObject(entry);
    const options = question.options ?? [];
    if (!Array.isArray(options)) throw new Error('Expected native question options');
    return {
      id: wireString(question.id),
      prompt: wireString(question.question),
      multiSelect: false,
      options: options.map((entry) => {
        const option = wireObject(entry);
        return { label: wireString(option.label), description: optionalString(option.description) };
      }),
    };
  });
}

const codexToolFromItem = (itemType: string, item: Record<string, unknown>) => ({
  name: itemType,
  input: item.command ?? item.arguments ?? item.changes,
  output: item.aggregatedOutput ?? item.result,
  status: optionalString(item.status),
  ...codexToolKind(itemType, item),
});

export const codexNativeAdapter: NativeAdapter = {
  filesystemPolicyUnavailableReason: (version) => {
    const parsed = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
    return parsed && (Number(parsed[1]) > 0 || Number(parsed[2]) >= 154)
      ? undefined
      : 'Read-only source review requires Codex 0.154.0 or newer';
  },
  capabilities: {
    contextCompaction: false,
    modes: ['default', 'plan'],
    approvalModes: ['ask', 'bypass'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: false,
    interrupt: true,
    resume: true,
    structuredResultSchemas: [PIPELINE_VISUAL_RESULT_SCHEMA, PIPELINE_REPAIR_VISUAL_RESULT_SCHEMA],
    resumeAcrossWorkspaces: true,
    steer: true,
    attachments: ['image', 'document'],
  },
  async start(options, emit) {
    let effort = DEFAULT_CODEX_EFFORT;
    let approvalMode = options.approvalMode ?? 'ask';
    let gitRoot: string | undefined;
    let nativeSessionId = '';
    let resolvedModel = options.model;
    let structuredResult: NativeStructuredResult | undefined;
    let structuredResultError: string | undefined;
    let turnId: string | undefined;
    let commandId: string | undefined;
    let startingTurn: Promise<unknown> | undefined;
    const requests = new Map<
      string,
      { id: string | number; method: string; params: Record<string, unknown> }
    >();
    const publish = (event: NativeEventInput) => emit({ commandId, turnId, ...event });
    const pendingTools = new Map<string, NonNullable<NativeEventInput['tool']>>();
    const trackedChildren = new Set<string>();
    const usageTracker = new CodexSessionUsageTracker();
    const process = new JsonLineProcess(
      options.executable,
      buildCodexAppServerArgs(options),
      { ...options, includeDetachedGroups: true },
      (message) => {
        const params = wireObject(message.params ?? {});
        const method = optionalString(message.method);
        if (params.threadId && nativeSessionId && params.threadId !== nativeSessionId) {
          return void handleCodexChildThreadNotification(method, params, trackedChildren, publish);
        }
        if (message.id !== undefined && method) {
          if (typeof message.id !== 'string' && typeof message.id !== 'number')
            throw new Error('Expected a native request ID');
          const requestId = String(message.id);
          if (
            [
              'item/commandExecution/requestApproval',
              'item/fileChange/requestApproval',
              'item/permissions/requestApproval',
              'item/tool/requestUserInput',
            ].includes(method)
          ) {
            if (approvalMode === 'bypass' && method !== 'item/tool/requestUserInput') {
              // Bypass grants runner approvals without a human; journal each grant first.
              publish({
                type: 'approval.resolved',
                nativeId: requestId,
                request: {
                  id: requestId,
                  title: 'Allow runner action?',
                  detail: optionalString(params.reason) ?? optionalString(params.command),
                  tool: pendingTools.get(optionalString(params.itemId) ?? ''),
                },
                data: {
                  ...params,
                  method,
                  decision: 'approve',
                  automatic: true,
                  approvalMode: 'bypass',
                },
              });
              process.write({
                id: message.id,
                result:
                  method === 'item/permissions/requestApproval'
                    ? { permissions: params.permissions, scope: 'turn' }
                    : { decision: 'accept' },
              });
              return;
            }
            requests.set(requestId, { id: message.id, method, params });
            publish({
              type:
                message.method === 'item/tool/requestUserInput'
                  ? 'question.requested'
                  : 'approval.requested',
              nativeId: requestId,
              request: {
                id: requestId,
                title:
                  message.method === 'item/tool/requestUserInput'
                    ? 'Answer runner questions'
                    : 'Allow runner action?',
                detail: optionalString(params.reason) ?? optionalString(params.command),
                tool: pendingTools.get(optionalString(params.itemId) ?? ''),
                questions: questions(params.questions),
              },
              data: { ...params, method: message.method },
            });
          } else {
            // Unsupported server requests fail closed instead of silently granting access.
            process.write({
              id: message.id,
              error: { code: -32601, message: `Unsupported native request: ${message.method}` },
            });
            publish({ type: 'error', text: `Unsupported native request: ${message.method}` });
          }
          return;
        }
        switch (method) {
          case 'turn/started':
            turnId = wireString(wireObject(params.turn).id);
            publish({ type: 'turn.started', data: { turn: params.turn } });
            break;
          case 'item/agentMessage/delta':
            publish({
              type: 'text.delta',
              nativeId: wireString(params.itemId),
              text: wireString(params.delta),
            });
            break;
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta': {
            const text = wireString(params.delta);
            if (text)
              publish({
                type: 'thinking.delta',
                nativeId: wireString(params.itemId),
                text,
              });
            break;
          }
          case 'item/commandExecution/outputDelta': {
            const chunk = wireString(params.delta);
            if (chunk)
              publish({
                type: 'tool.output.delta',
                nativeId: wireString(params.itemId),
                chunk,
              });
            break;
          }
          case 'item/started':
          case 'item/completed': {
            const item = wireObject(params.item);
            const itemType = wireString(item.type);
            // outputSchema constrains this final message. Streamed text and other items never qualify.
            if (
              options.resultSchema &&
              method === 'item/completed' &&
              itemType === 'agentMessage' &&
              item.phase === 'final_answer'
            ) {
              try {
                const value: unknown = JSON.parse(wireString(item.text));
                structuredResult = nativeStructuredResult(options.resultSchema, value);
                if (!structuredResult)
                  structuredResultError = 'Native result did not satisfy its bound schema';
              } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
                structuredResultError = 'Native schema-constrained result was not JSON';
              }
            }
            // A plan-mode turn's proposed plan. Its streamed deltas need not match the final text.
            const proposal = itemType === 'plan' && optionalString(item.text);
            if (method === 'item/completed' && proposal)
              publish({
                type: 'plan.updated',
                nativeId: wireString(item.id),
                plan: { kind: 'proposal', text: proposal },
              });
            if (!['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(itemType)) {
              handleCodexNonMessageItem({
                method,
                itemType,
                item,
                itemId: wireString(item.id),
                parentModel: resolvedModel,
                trackedChildren,
                pendingTools,
                tool: codexToolFromItem(itemType, item),
                publish,
              });
            }
            break;
          }
          case 'turn/plan/updated':
            publish({
              type: 'plan.updated',
              plan: nativeChecklist(params.plan, 'step', params.explanation),
            });
            break;
          case 'serverRequest/resolved':
            requests.delete(String(params.requestId));
            publish({ type: 'approval.resolved', nativeId: String(params.requestId) });
            break;
          case 'thread/tokenUsage/updated':
          case 'codex/event/token_count':
            usageTracker.emitNotification(method, params, resolvedModel, publish);
            break;
          case 'turn/completed': {
            publish(
              usageTracker.buildTurnCompletedEvent(
                wireObject(params.turn),
                structuredResult,
                structuredResultError,
                resolvedModel,
              ),
            );
            requests.clear();
            pendingTools.clear();
            turnId = undefined;
            commandId = undefined;
            break;
          }
          case 'error':
            publish({
              type: 'error',
              data: params,
              text: optionalString(wireObject(params.error ?? {}).message),
            });
            break;
        }
      },
      (error, processStopped, evidence) =>
        publish({
          type: 'session.closed',
          ...(error ? { status: 'failed' } : {}),
          data: { processStopped, ...evidence, ...(error ? { error: error.message } : {}) },
        }),
    );
    try {
      await process.request('initialize', {
        clientInfo: { name: 'farmslot', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      process.write({ method: 'initialized', params: {} });
      gitRoot =
        options.safetyTier === 'dangerous' || approvalMode === 'bypass'
          ? undefined
          : await gitWritableRoot(options.cwd, options.env);
      const filesystemPolicy =
        options.filesystemPolicy &&
        validateNativeWorkerFilesystemPolicy({
          ...options.filesystemPolicy,
          readOnlyRoots: [...options.filesystemPolicy.readOnlyRoots, ...(gitRoot ? [gitRoot] : [])],
        });
      const result = wireObject(
        await process.request(options.resumeSessionId ? 'thread/resume' : 'thread/start', {
          ...(options.resumeSessionId ? { threadId: options.resumeSessionId } : {}),
          cwd: options.cwd,
          model: options.model,
          ...(options.filesystemPolicy
            ? {
                approvalPolicy: 'never',
                config: {
                  ...CODEX_PLAN_TOOL,
                  default_permissions: READ_ONLY_PROFILE,
                  [`permissions.${READ_ONLY_PROFILE}`]: {
                    filesystem: Object.fromEntries([
                      ['/', 'read'],
                      ...filesystemPolicy!.writableRoots.map((root) => [root, 'write']),
                    ]),
                  },
                },
              }
            : {
                approvalPolicy:
                  options.approvalPolicy ??
                  (approvalMode === 'bypass' ||
                  (options.safetyTier && options.safetyTier !== 'sandboxed')
                    ? 'never'
                    : 'untrusted'),
                sandbox:
                  options.safetyTier === 'dangerous' || approvalMode === 'bypass'
                    ? 'danger-full-access'
                    : 'workspace-write',
                config: {
                  ...CODEX_PLAN_TOOL,
                  ...(gitRoot ? { 'sandbox_workspace_write.writable_roots': [gitRoot] } : {}),
                },
              }),
        }),
      );
      if (
        options.filesystemPolicy &&
        wireObject(result.activePermissionProfile).id !== READ_ONLY_PROFILE
      )
        throw new Error('Native runner did not confirm the read-only source permissions profile');
      nativeSessionId = wireString(wireObject(result.thread).id);
      resolvedModel = optionalString(result.model) ?? options.model;
      try {
        effort = resolveCodexReasoningEffort(options.effort, resolvedModel) ?? DEFAULT_CODEX_EFFORT;
      } catch (error) {
        if (error instanceof Error) throw new NativeRequestRefused(error.message, { cause: error });
        throw error;
      }
      if (options.mode === 'plan' && !resolvedModel)
        throw new Error('Native planning mode requires the resolved model');
      if (options.resumeSessionId && nativeSessionId !== options.resumeSessionId)
        throw new Error('Codex resumed a different native session');
      publish({
        type: 'session.started',
        nativeId: nativeSessionId,
        ...(resolvedModel ? { data: { model: resolvedModel } } : {}),
      });
    } catch (error) {
      await process.close();
      throw error;
    }
    return {
      nativeSessionId,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      capabilities: { ...codexNativeAdapter.capabilities, questions: options.mode === 'plan' },
      async setApprovalMode(mode) {
        if (turnId) throw new Error('Wait for the current turn before changing approvals');
        if (mode === 'ask' && !gitRoot) gitRoot = await gitWritableRoot(options.cwd, options.env);
        approvalMode = mode;
      },
      async send(text, id, attachments) {
        commandId = id;
        structuredResult = undefined;
        structuredResultError = undefined;
        // A response proves acceptance; turn/started independently proves execution.
        const result = wireObject(
          await (startingTurn = process.request('turn/start', {
            threadId: nativeSessionId,
            input: buildCodexTurnInput(text, attachments),
            ...(options.approvalMode !== undefined
              ? {
                  approvalPolicy: approvalMode === 'bypass' ? 'never' : 'untrusted',
                  sandboxPolicy:
                    approvalMode === 'bypass'
                      ? { type: 'dangerFullAccess' }
                      : {
                          type: 'workspaceWrite',
                          writableRoots: [options.cwd, ...(gitRoot ? [gitRoot] : [])],
                          networkAccess: false,
                          excludeTmpdirEnvVar: false,
                          excludeSlashTmp: false,
                        },
                }
              : {}),
            ...(options.resultSchema
              ? { outputSchema: nativeResultJsonSchema(options.resultSchema) }
              : {}),
            effort,
            ...(options.mode === 'plan'
              ? {
                  collaborationMode: {
                    mode: 'plan',
                    settings: {
                      model: resolvedModel,
                      reasoning_effort: effort,
                      developer_instructions: null,
                    },
                  },
                }
              : {}),
          })),
        );
        if (commandId === id && !turnId) turnId = wireString(wireObject(result.turn).id);
        publish({
          type: 'command.accepted',
          commandId: id,
          turnId: wireString(wireObject(result.turn).id),
          text,
        });
      },
      // Joins the running turn. Its events stay stamped with the turn's own command.
      async steer(text, id, attachments) {
        if (!turnId)
          throw new NativeRequestRefused('Codex has no running turn to add the message to');
        let input: Array<Record<string, unknown>>;
        try {
          input = buildCodexTurnInput(text, attachments);
        } catch (error) {
          throw new NativeRequestRefused(
            error instanceof Error ? error.message : 'Failed to prepare turn attachments',
          );
        }
        const result = wireObject(
          await process.request('turn/steer', {
            threadId: nativeSessionId,
            input,
            expectedTurnId: turnId,
            clientUserMessageId: id,
          }),
        );
        publish({
          type: 'command.accepted',
          commandId: id,
          turnId: wireString(result.turnId),
          text,
        });
      },
      async respond(requestId: string, response: NativeSessionResponse) {
        const request = requests.get(requestId);
        if (!request) throw new Error('Native request is stale or belongs to another session');
        let result: unknown;
        if (request.method === 'item/tool/requestUserInput') {
          if (!response.answers) throw new Error('Question response requires answers');
          result = {
            answers: Object.fromEntries(
              Object.entries(response.answers).map(([id, answers]) => [id, { answers }]),
            ),
          };
        } else {
          if (!response.decision) throw new Error('Approval response requires a decision');
          result =
            request.method === 'item/permissions/requestApproval'
              ? {
                  permissions: response.decision === 'approve' ? request.params.permissions : {},
                  scope: 'turn',
                }
              : { decision: response.decision === 'approve' ? 'accept' : 'decline' };
        }
        process.write({ id: request.id, result });
        requests.delete(requestId);
        publish({
          type: 'approval.resolved',
          nativeId: requestId,
          data: { decision: response.decision },
        });
      },
      async interrupt() {
        if (!turnId && startingTurn) await startingTurn;
        if (!turnId) throw new Error('No active native turn to interrupt');
        await process.request('turn/interrupt', { threadId: nativeSessionId, turnId });
      },
      close: () => process.close(),
      verifyStoppedProcessTree: () => process.verifyStoppedProcessTree(),
    };
  },
};
