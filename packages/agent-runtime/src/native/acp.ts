import { randomUUID } from 'node:crypto';

import {
  type NativeSessionAdvertisedCommand,
  type NativeSessionCapabilities,
  type NativeTurnUsage,
} from '@farmslot/protocol';
import { nativeSubagentIdFromToolCallId } from '@farmslot/protocol/client-cache';

import { acpPromptSettledEvents, createAcpPromptChain } from './acp-prompt-chain.js';
import {
  type AcpPendingRequest,
  acpPermission,
  type AcpRequestProvenance,
  type AcpToolPartialState,
  buildAcpAutoApprovalEvent,
  clearAcpParentTools,
  handleAcpToolUpdate,
  resolveAcpRequestProvenance,
  withAcpProvenanceData,
} from './acp-requests.js';
import {
  type AcpAuthMethod,
  acpConfigChoices,
  type AcpObject,
  acpObject,
  AcpRpc,
  acpSessionConfigOptions,
  acpString,
  selectAcpAuthMethod,
  setAcpConfigOption,
} from './acp-rpc.js';
import { acpSelfTurnCompleted, createAcpSelfTurn } from './acp-self-turn.js';
import {
  type AcpToolEventScope,
  createAcpSubagentTracker,
  defaultAllowedTranscriptRoots,
} from './acp-subagents.js';
import {
  type AcpExtensionNotificationHandler,
  acpUsageUpdate,
  applyAcpExtensionUsage,
} from './acp-usage.js';
import { type AcpPromptCapabilities, buildAcpPromptBlocks } from './attachment-delivery.js';
import { extractAcpCommands, optionalCommandsField } from './commands.js';
import { nativeChecklist } from './plan.js';
import { NativeRequestRefused } from './process.js';
import type {
  NativeAdapter,
  NativeAdapterAttachment,
  NativeAdapterOptions,
  NativeEventInput,
} from './types.js';

function isAcpObject(value: unknown): value is AcpObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export interface AcpAdapterConfig {
  args(options: NativeAdapterOptions): string[];
  /** Omit only for an agent that uses its existing provider login at session start. */
  authMethod?: AcpAuthMethod;
  /** Existing bindings may retain their proven legacy model command. */
  modelConfiguration?: 'advertised' | 'legacy';
  /** Apply explicit effort through the advertised thought-level option. */
  effortConfig?: boolean;
  clientCapabilities?: AcpObject;
  /** Agent-specific session policy stays at the registered adapter boundary. */
  sessionMetadata?: (options: NativeAdapterOptions) => AcpObject | undefined;
  configureModel?: (
    sessionId: string,
    session: AcpObject,
    requested: string,
    request: (method: string, params: AcpObject) => Promise<unknown>,
  ) => Promise<string | void>;
  defaultModeId?: string;
  /** Runner settings that have no CLI flag, added to the session's environment. */
  environment?: (options: NativeAdapterOptions) => Record<string, string>;
  modes: Array<'default' | 'plan'>;
  /** The agent works without a prompt at times, and ends each model step with a usage update. */
  startsOwnTurns?: boolean;
  extensionRequest?: (method: string, params: AcpObject) => AcpPendingRequest | undefined;
  extensionNotification?: AcpExtensionNotificationHandler;
  /** Optional override for background subagent transcript poll interval in ms. */
  subagentPollIntervalMs?: number;
  /** Optional override for allowed root directories when reading child transcripts. */
  allowedTranscriptRoots?: readonly string[];
  /**
   * A `session/prompt` sent during a running turn joins that turn without cancelling it or its
   * subagents (see `createAcpPromptChain`). Enables native steer.
   */
  promptSteer?: boolean;
}

function resolveAcpSessionCurrentModel(session: AcpObject): string | undefined {
  const models = isAcpObject(session.models) ? session.models : undefined;
  return typeof models?.currentModelId === 'string' && models.currentModelId.trim()
    ? models.currentModelId
    : undefined;
}

function resolveAcpRpcOptions(
  config: AcpAdapterConfig,
  options: NativeAdapterOptions,
): NativeAdapterOptions {
  return config.environment
    ? { ...options, env: { ...(options.env ?? process.env), ...config.environment(options) } }
    : options;
}

/** A runner may run its tools without asking: inside the host review sandbox, or above the sandboxed tier. */
export function acpRunsToolsUnasked(options: NativeAdapterOptions): boolean {
  return (
    Boolean(options.processSandbox) ||
    Boolean(options.safetyTier && options.safetyTier !== 'sandboxed')
  );
}

function acpSkillHint(text?: string) {
  return text ? { type: 'text', text, annotations: { audience: ['assistant'] } } : undefined;
}

interface AcpTurn {
  /** None for a turn the runner started itself. */
  id?: string;
  turnId: string;
  text: string;
  accepted: boolean;
  started: boolean;
  usage: NativeTurnUsage;
}

function acpCapabilities(config: AcpAdapterConfig): NativeSessionCapabilities {
  return {
    contextCompaction: false,
    modes: config.modes,
    approvalModes: ['ask', 'bypass'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: false,
    interrupt: true,
    resume: true,
    ...(config.promptSteer ? { steer: true } : {}),
  };
}

/** Common ACP v1 flow, confirmed against the installed Cursor and Grok servers. */
export function createAcpAdapter(config: AcpAdapterConfig): NativeAdapter {
  const capabilities = acpCapabilities(config);
  return {
    capabilities,
    async start(options, emit) {
      if (!config.modes.includes(options.mode ?? 'default'))
        throw new Error('Unsupported ACP mode');
      let approvalMode = options.approvalMode ?? 'ask';
      let nativeSessionId = '';
      let command: AcpTurn | undefined;
      let skillHint = acpSkillHint(options.skillInstructions);
      let closed = false;
      let closing = false;
      let initialized = false;
      let protocolFailure: string | undefined;
      const requests = new Map<
        string,
        { id: string | number; request: AcpPendingRequest } & AcpRequestProvenance
      >();
      const tools = new Map<string, NonNullable<NativeEventInput['tool']>>();
      const toolPartialState = new Map<string, AcpToolPartialState>();
      const toolScopes = new Map<string, AcpToolEventScope>();
      let availableCommands: NativeSessionAdvertisedCommand[] = [];
      let confirmedModel: string | undefined;
      const publish = (event: NativeEventInput) =>
        emit({ commandId: command?.id, turnId: command?.turnId, ...event });
      const rpcOptions = resolveAcpRpcOptions(config, options);
      const subagents = createAcpSubagentTracker({
        publish,
        getParentModel: () => confirmedModel ?? options.model,
        pollIntervalMs: config.subagentPollIntervalMs,
        allowedTranscriptRoots:
          config.allowedTranscriptRoots ?? defaultAllowedTranscriptRoots({ env: rpcOptions.env }),
      });
      const accept = (started = true) => {
        if (!command) return;
        if (!command.accepted) {
          command.accepted = true;
          publish({ type: 'command.accepted', text: command.text });
        }
        if (started && !command.started) {
          command.started = true;
          publish({ type: 'turn.started' });
        }
      };
      const endTurn = () => {
        command = undefined;
        requests.clear();
        clearAcpParentTools(tools, toolPartialState, toolScopes, nativeSessionId);
        void subagents.pollNow();
      };
      /** Nobody can answer these once their turn is over, and the runner waits for them. */
      const cancelRequests = () => {
        for (const { id } of requests.values())
          rpc.write({ id, result: { outcome: { outcome: 'cancelled' } } });
        requests.clear();
      };
      const selfTurn = config.startsOwnTurns
        ? createAcpSelfTurn({
            free: () => initialized && !command && !closed && !closing,
            waiting: () => requests.size > 0,
            begin() {
              command = {
                turnId: randomUUID(),
                text: '',
                accepted: true,
                started: true,
                usage: {},
              };
              publish({ type: 'turn.started' });
            },
            end(outcome) {
              if (closed || closing) return;
              publish(acpSelfTurnCompleted(outcome, command?.usage));
              endTurn();
            },
          })
        : undefined;
      const rpc = new AcpRpc(
        rpcOptions,
        config.args(options),
        (message) => {
          const method = typeof message.method === 'string' ? message.method : undefined;
          if (!method) return;
          const params = acpObject(message.params ?? {});
          if (
            params.sessionId !== undefined &&
            nativeSessionId &&
            params.sessionId !== nativeSessionId
          ) {
            if (message.id !== undefined)
              rpc.write({ id: message.id, error: { code: -32602, message: 'Wrong ACP session' } });
            return;
          }
          if (message.id !== undefined) {
            if (typeof message.id !== 'string' && typeof message.id !== 'number')
              throw new Error('Invalid ACP request ID');
            const provenance = resolveAcpRequestProvenance(method, params, nativeSessionId);
            const request =
              method === 'session/request_permission'
                ? acpPermission(
                    params,
                    provenance.toolCallId ? tools.get(provenance.toolCallId) : undefined,
                  )
                : config.extensionRequest?.(method, params);
            if (request) selfTurn?.asked(!!provenance.subagentId);
            if (!request || !initialized || !command) {
              rpc.write({
                id: message.id,
                error: { code: -32601, message: 'Unsupported or inactive ACP client request' },
              });
              return;
            }
            accept();
            // ACP has no portable live tool-policy setter. Keep the runner asking and grant
            // each tool request here, so returning to ask works without replacing its process.
            // Questions and plan decisions still require their own human response.
            const workerApproval =
              options.approvalMode === undefined && options.approvalPolicy === 'never';
            if (
              (approvalMode === 'bypass' || workerApproval) &&
              method === 'session/request_permission'
            ) {
              const result = request.response({ decision: 'approve' });
              // The host journals this decision before the grant. No pending request reaches
              // either client, so a bypass tool cannot flash an approval prompt.
              publish(buildAcpAutoApprovalEvent(message.id, request, workerApproval, provenance));
              rpc.write({ id: message.id, result });
              return;
            }
            const key = `${typeof message.id}:${message.id}`;
            if (requests.has(key)) throw new Error('Duplicate ACP request ID');
            requests.set(key, { id: message.id, request, ...provenance });
            publish({
              ...request.event,
              nativeId: key,
              request: { ...request.event.request!, id: key },
              data: withAcpProvenanceData(request.event.data, provenance),
            });
            return;
          }
          if (method !== 'session/update') {
            applyAcpExtensionUsage(config, method, params, nativeSessionId, command);
            return;
          }
          const update = acpObject(params.update);
          const kind = update.sessionUpdate;
          if (kind === 'available_commands_update') {
            if (nativeSessionId && params.sessionId !== nativeSessionId) return;
            availableCommands = extractAcpCommands(update);
            options.onCommands?.(availableCommands);
            return;
          }
          if (params.sessionId !== nativeSessionId) return;
          selfTurn?.update(update, nativeSessionId);
          if (kind === 'tool_call' || kind === 'tool_call_update') {
            const id = acpString(update.toolCallId);
            const subagentId = nativeSubagentIdFromToolCallId(id, nativeSessionId);
            if (!command && !subagentId && !subagents.hasPendingSpawn(id)) return;
            if (command) accept();
            handleAcpToolUpdate({
              update,
              kind,
              id,
              subagentId,
              currentScope: { commandId: command?.id, turnId: command?.turnId },
              tools,
              toolPartialState,
              toolScopes,
              publish,
              subagents,
            });
            return;
          }
          if (!command) return;
          if (kind === 'usage_update') {
            // A context reading is not native acceptance: Antigravity sends one on receipt.
            const nextUsage = acpUsageUpdate(command.usage, update);
            command.usage = nextUsage;
            if (nextUsage.cost) {
              publish({
                type: 'turn.usage',
                usage: {
                  cost: nextUsage.cost,
                  ...(nextUsage.context ? { context: nextUsage.context } : {}),
                },
                ...(confirmedModel ? { data: { model: confirmedModel } } : {}),
              });
            }
            return;
          }
          if (kind === 'user_message_chunk') {
            accept(false);
            return;
          }
          if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
            accept();
            const content = acpObject(update.content);
            if (kind === 'agent_message_chunk' && content.type === 'text')
              publish({ type: 'text.delta', text: acpString(content.text) });
            else if (kind === 'agent_thought_chunk' && content.type === 'text') {
              const text = acpString(content.text);
              if (text) publish({ type: 'thinking.delta', text });
            }
          }
          if (kind === 'plan') {
            accept();
            // Each update is the agent's whole plan; entry priority is not carried.
            publish({ type: 'plan.updated', plan: nativeChecklist(update.entries, 'content') });
          }
        },
        (error, processStopped, evidence) => {
          closed = true;
          selfTurn?.stop();
          requests.clear();
          void subagents.close();
          publish({
            type: 'session.closed',
            ...(error || protocolFailure ? { status: 'failed' as const } : {}),
            data: { processStopped, ...evidence, ...(error ? { error: error.message } : {}) },
          });
        },
      );
      const prompts = createAcpPromptChain({
        prompt: (prompt) =>
          rpc.request('session/prompt', { sessionId: nativeSessionId, prompt }, null),
        closed: () => closed || closing,
        taken: (commandId) => publish({ type: 'command.accepted', commandId }),
        refused: (commandId, error) =>
          publish({
            type: 'error',
            commandId,
            text: `The runner did not add the message to its turn: ${error instanceof Error ? error.message : String(error)}`,
            data: { steerReplayMissing: true },
          }),
        finish(outcome, tokens) {
          if ('result' in outcome) {
            skillHint = undefined;
            accept();
          }
          const usage = { ...command?.usage, ...(tokens ? { tokens } : {}) };
          for (const event of acpPromptSettledEvents(outcome, usage)) publish(event);
          endTurn();
        },
        protocolFailure(error) {
          // A malformed terminal response invalidates the process, not just this turn.
          protocolFailure = error instanceof Error ? error.message : String(error);
          publish({ type: 'error', status: 'failed', text: protocolFailure });
          closing = true;
          return rpc.close().catch((cleanupError) => {
            publish({
              type: 'session.closed',
              status: 'failed',
              data: {
                processStopped: false,
                error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
              },
            });
          });
        },
      });
      let sessionCapabilities = { ...capabilities };
      let promptCapabilities: AcpPromptCapabilities | undefined;
      try {
        const result = acpObject(
          await rpc.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: config.clientCapabilities ?? {},
            clientInfo: { name: 'farmslot', version: '1' },
          }),
        );
        if (result.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version');
        const supported = acpObject(result.agentCapabilities);
        const rawPromptCaps = isAcpObject(supported.promptCapabilities)
          ? supported.promptCapabilities
          : undefined;
        if (rawPromptCaps) {
          promptCapabilities = {
            ...(typeof rawPromptCaps.image === 'boolean' ? { image: rawPromptCaps.image } : {}),
            ...(typeof rawPromptCaps.audio === 'boolean' ? { audio: rawPromptCaps.audio } : {}),
            ...(typeof rawPromptCaps.embeddedContext === 'boolean'
              ? { embeddedContext: rawPromptCaps.embeddedContext }
              : {}),
          };
        }
        if (config.authMethod !== undefined) {
          const authMethod = selectAcpAuthMethod(result.authMethods, config.authMethod);
          if (!authMethod)
            throw new Error('Runner did not advertise the required native login method');
          await rpc.request('authenticate', { methodId: authMethod, _meta: { headless: true } });
        }
        sessionCapabilities = {
          ...capabilities,
          resume: supported.loadSession === true,
          // ACP promptCapabilities booleans are opt-in: omitted/undefined means unsupported.
          // Staged documents can still be delivered via file path references.
          attachments: [
            ...(promptCapabilities?.image === true ? (['image'] as const) : []),
            ...(promptCapabilities?.audio === true ? (['audio'] as const) : []),
            'document' as const,
          ],
        };
        if (options.resumeSessionId && !sessionCapabilities.resume)
          throw new Error('Runner does not support saved-session loading');
        const sessionMetadata = config.sessionMetadata?.(options);
        const session = acpObject(
          await rpc.request(options.resumeSessionId ? 'session/load' : 'session/new', {
            cwd: options.cwd,
            mcpServers: [],
            ...(sessionMetadata ? { _meta: sessionMetadata } : {}),
            ...(options.resumeSessionId ? { sessionId: options.resumeSessionId } : {}),
          }),
        );
        // ACP load success binds the requested ID. Load responses need not repeat it.
        nativeSessionId = options.resumeSessionId ?? acpString(session.sessionId);
        if (session.sessionId !== undefined && session.sessionId !== nativeSessionId)
          throw new Error('Runner loaded a different native session');
        const modes = session.modes === undefined ? undefined : acpObject(session.modes);
        const availableModes = Array.isArray(modes?.availableModes)
          ? modes.availableModes.map(acpObject)
          : [];
        sessionCapabilities.modes = [
          'default',
          ...(config.modes.includes('plan') && availableModes.some((mode) => mode.id === 'plan')
            ? ['plan' as const]
            : []),
        ];
        const modeId = options.mode === 'plan' ? 'plan' : config.defaultModeId;
        if (modeId) {
          if (!availableModes.some((mode) => mode.id === modeId))
            throw new Error('Runner did not advertise the requested execution mode');
          await rpc.request('session/set_mode', { sessionId: nativeSessionId, modeId });
        }
        // Apply advertised configuration and confirm it before admitting the first prompt.
        let configuration = session;
        const configure = async (option: AcpObject, value: string) => {
          const id = acpString(option.id);
          if (!acpConfigChoices(configuration, id)?.includes(value))
            throw new Error(`ACP agent did not advertise ${id} ${JSON.stringify(value)}`);
          const configOptions = await setAcpConfigOption(
            (method, params) => rpc.request(method, params),
            nativeSessionId,
            id,
            value,
            'ACP agent',
          );
          if (configOptions.find((entry) => entry.id === id)?.currentValue !== value)
            throw new Error(`ACP agent did not confirm ${id} ${JSON.stringify(value)}`);
          configuration = { ...configuration, configOptions };
        };
        if (options.model) {
          if (config.configureModel) {
            const configured = await config.configureModel(
              nativeSessionId,
              session,
              options.model,
              (method, params) => rpc.request(method, params),
            );
            confirmedModel = configured ?? options.model;
          } else {
            const model =
              config.modelConfiguration === 'legacy'
                ? undefined
                : acpSessionConfigOptions(configuration).find(
                    (option) => option.category === 'model' || option.id === 'model',
                  );
            if (model) await configure(model, options.model);
            else
              await rpc.request('session/set_model', {
                sessionId: nativeSessionId,
                modelId: options.model,
              });
            confirmedModel = options.model;
          }
        } else {
          confirmedModel = resolveAcpSessionCurrentModel(session);
        }
        if (config.effortConfig && options.effort && options.effort !== 'auto') {
          const effort = acpSessionConfigOptions(configuration).find(
            (option) => option.category === 'thought_level',
          );
          if (!effort) throw new Error('ACP agent did not advertise an effort setting');
          await configure(effort, options.effort);
        }
        initialized = true;
        publish({
          type: 'session.started',
          nativeId: nativeSessionId,
          ...optionalCommandsField(availableCommands),
          data: {
            identityConfirmed: true,
            ...(confirmedModel ? { model: confirmedModel } : {}),
          },
        });
      } catch (error) {
        closing = true;
        await rpc.close();
        throw error;
      }
      return {
        nativeSessionId,
        ...(confirmedModel ? { model: confirmedModel } : {}),
        get availableCommands() {
          return availableCommands;
        },
        capabilities: sessionCapabilities,
        async setApprovalMode(mode) {
          if (command) throw new Error('Wait for the current turn before changing approvals');
          approvalMode = mode;
        },
        async send(text, id, attachments) {
          if (closed || closing) throw new Error('ACP session is closed');
          if (command && !selfTurn?.active()) throw new Error('ACP turn is still active');
          if (!text && !attachments?.length) throw new Error('ACP prompt must not be empty');
          const promptBlocks = buildAcpPromptBlocks(text, attachments, promptCapabilities);
          const deliver = () => {
            if (closed || closing) return;
            if (skillHint) promptBlocks.push(skillHint);
            command = {
              id,
              turnId: randomUUID(),
              text,
              accepted: false,
              started: false,
              usage: {},
            };
            // ACP has no separate prompt acknowledgement. Only native activity or its final
            // response proves acceptance; writing stdin does not. Keep send non-blocking.
            prompts.start(promptBlocks);
          };
          // It started one while this prompt was prepared: the prompt follows it, like a queued one.
          if (selfTurn) selfTurn.afterwards(deliver);
          else deliver();
        },
        ...(config.promptSteer && {
          steerAcceptance: 'consumption' as const,
          /** Joins the running prompt turn; `command.accepted` follows once the agent takes it. */
          async steer(text: string, id: string, attachments?: NativeAdapterAttachment[]) {
            if (closed || closing) throw new NativeRequestRefused('ACP session is closed');
            if (!prompts.active())
              throw new NativeRequestRefused(
                'ACP agent has no running prompt to add the message to',
              );
            if (!text && !attachments?.length)
              throw new NativeRequestRefused('ACP prompt must not be empty');
            prompts.steer(id, buildAcpPromptBlocks(text, attachments, promptCapabilities));
          },
        }),
        hasRunningSubagents: () => subagents.hasRunningChildren(),
        async respond(requestId, response) {
          if (closed || closing) throw new Error('ACP session is closed');
          const pending = requests.get(requestId);
          if (!pending) throw new Error('Native request is stale or belongs to another session');
          rpc.write({ id: pending.id, result: pending.request.response(response) });
          requests.delete(requestId);
          publish({
            type: 'approval.resolved',
            nativeId: requestId,
            data: withAcpProvenanceData(
              { decision: response.decision, answers: response.answers },
              pending,
            ),
          });
        },
        async interrupt() {
          if (closed || closing) throw new Error('ACP session is closed');
          if (!command) throw new Error('No active native turn to interrupt');
          rpc.write({ method: 'session/cancel', params: { sessionId: nativeSessionId } });
          if (selfTurn?.active()) {
            cancelRequests();
            selfTurn.cancelled();
          }
        },
        async close() {
          closing = true;
          try {
            await subagents.close();
          } finally {
            await rpc.close();
          }
        },
      };
    },
  };
}
