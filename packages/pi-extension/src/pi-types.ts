/**
 * Minimal structural types matching `@earendil-works/pi-coding-agent` v1.7.0+
 * (`dist/core/extensions/types.d.ts`, `footer-data-provider.d.ts`,
 * `session-manager.d.ts`, and `@earendil-works/pi-ai` `types.d.ts`).
 *
 * Kept dependency-free so `@farmslot/pi-extension` needs zero runtime imports
 * from host-provided `pi` packages and remains trivially unit-testable.
 */

export interface PiTextContent {
  type: 'text';
  text: string;
}

export interface PiImageContent {
  type: 'image';
  data?: string | Uint8Array;
  mimeType?: string;
  source?: {
    type?: string;
    media_type?: string;
    data?: string;
  };
}

export interface PiToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface PiJsonSchemaObject {
  type: 'object';
  properties?: Record<string, Record<string, unknown>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface PiToolResult<TDetails = unknown> {
  content: PiTextContent[];
  details: TDetails;
  isError?: boolean;
}

export interface PiUsageCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total: number;
  totalFromProvider?: boolean;
}

export interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: PiUsageCost;
}

export interface PiContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface PiTui {
  requestRender?(force?: boolean): void;
}

export interface PiTheme {
  fg?(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold?(text: string): string;
  italic?(text: string): string;
}

export interface PiComponent {
  render(width: number): readonly string[];
  invalidate(): void;
  dispose?(): void;
}

export interface PiReadonlyFooterDataProvider {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
  getAvailableProviderCount?(): number;
  onBranchChange?(callback: () => void): () => void;
}

export type PiWidgetPlacement = 'aboveEditor' | 'belowEditor';

export interface PiWidgetOptions {
  placement?: PiWidgetPlacement;
}

export type PiWidgetFactory = (tui: PiTui, theme: PiTheme) => PiComponent;

export type PiFooterFactory = (
  tui: PiTui,
  theme: PiTheme,
  footerData: PiReadonlyFooterDataProvider,
) => PiComponent;

export interface PiExtensionUIContext {
  notify?(message: string, type?: 'info' | 'warning' | 'error'): void;
  setStatus?(key: string, text: string | undefined): void;
  setWidget?(
    key: string,
    content: string[] | PiWidgetFactory | undefined,
    options?: PiWidgetOptions,
  ): void;
  setFooter?(factory: PiFooterFactory | undefined): void;
  readonly theme?: PiTheme;
}

export interface PiSessionEntry {
  type: string;
  message?: PiAgentMessage;
  usage?: PiUsage;
}

export interface PiReadonlySessionManager {
  getCwd?(): string;
  getSessionName?(): string | undefined;
  getEntries?(): readonly PiSessionEntry[];
}

export interface PiModelInfo {
  provider?: string;
  id?: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export interface PiExtensionContext {
  cwd: string;
  hasUI?: boolean;
  mode?: 'tui' | 'rpc' | 'json' | 'print';
  ui?: PiExtensionUIContext;
  model?: PiModelInfo;
  thinkingLevel?: string;
  signal?: AbortSignal;
  sessionManager?: PiReadonlySessionManager;
  isIdle?(): boolean;
  isProjectTrusted?(): boolean;
  abort?(): void;
  getContextUsage?(): PiContextUsage | undefined;
}

export interface PiToolDefinition<
  TParams extends Record<string, unknown> = Record<string, unknown>,
  TDetails = unknown,
> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: PiJsonSchemaObject;
  prepareArguments?: (args: unknown) => TParams;
  annotations?: PiToolAnnotations;
  defaultActive?: boolean;
  execute(
    toolCallId: string,
    params: TParams,
    signal: AbortSignal | undefined,
    onUpdate: ((partialResult: PiToolResult<TDetails>) => void) | undefined,
    ctx: PiExtensionContext,
  ): Promise<PiToolResult<TDetails>>;
}

export interface PiSessionStartEvent {
  type: 'session_start';
  reason: 'startup' | 'reload' | 'new' | 'resume' | 'fork';
  previousSessionFile?: string;
}

export interface PiSessionCompactEvent {
  type: 'session_compact';
  fromExtension: boolean;
  reason: 'manual' | 'threshold' | 'overflow';
  willRetry: boolean;
}

export interface PiSessionTreeEvent {
  type: 'session_tree';
  newLeafId: string | null;
  oldLeafId: string | null;
  fromExtension?: boolean;
}

export interface PiSessionShutdownEvent {
  type: 'session_shutdown';
  reason?: 'quit' | 'reload' | 'new' | 'resume' | 'fork';
  targetSessionFile?: string;
}

export interface PiNormalizedSystemPromptOptions {
  sections: Record<string, string>;
  selectedTools?: string[];
  promptGuidelines?: string[];
  cwd?: string;
}

export interface PiBeforeAgentStartEvent {
  type: 'before_agent_start';
  messageType: 'user' | 'custom';
  readonly systemPrompt: string;
  systemPromptOptions: PiNormalizedSystemPromptOptions;
}

export interface PiBeforeAgentStartResult {
  message?: {
    customType: string;
    content: string;
    display: boolean;
    details?: unknown;
  };
  systemPrompt?: string;
}

export interface PiAgentStartEvent {
  type: 'agent_start';
}

export interface PiAgentEndEvent {
  type: 'agent_end';
  messages?: PiAgentMessage[];
}

export interface PiAgentMessage {
  role: string;
  content?: unknown;
  customType?: string;
  display?: boolean;
  details?: unknown;
  timestamp?: number;
  usage?: PiUsage;
  model?: string;
  provider?: string;
  stopReason?: string;
  durationMs?: number;
}

export type PiAssistantMessageEvent =
  | { type: 'start'; partial?: PiAgentMessage }
  | { type: 'text_start'; contentIndex?: number; partial?: PiAgentMessage }
  | { type: 'text_delta'; contentIndex?: number; delta: string; partial?: PiAgentMessage }
  | { type: 'text_end'; contentIndex?: number; content?: string; partial?: PiAgentMessage }
  | { type: 'thinking_start'; contentIndex?: number; partial?: PiAgentMessage }
  | { type: 'thinking_delta'; contentIndex?: number; delta: string; partial?: PiAgentMessage }
  | { type: 'thinking_end'; contentIndex?: number; content?: string; partial?: PiAgentMessage }
  | { type: 'toolcall_start'; contentIndex?: number; partial?: PiAgentMessage }
  | { type: 'toolcall_delta'; contentIndex?: number; delta: string; partial?: PiAgentMessage }
  | { type: 'toolcall_end'; contentIndex?: number; toolCall?: unknown; partial?: PiAgentMessage }
  | { type: 'done'; reason?: string; message?: PiAgentMessage }
  | { type: 'error'; reason?: string; error?: PiAgentMessage };

export interface PiMessageUpdateEvent {
  type: 'message_update';
  message: PiAgentMessage;
  assistantMessageEvent: PiAssistantMessageEvent;
}

export interface PiContextEvent {
  type: 'context';
  messages: PiAgentMessage[];
}

export interface PiContextEventResult {
  messages?: PiAgentMessage[];
}

export interface PiToolCallEvent {
  type: 'tool_call';
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface PiToolCallEventResult {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
}

export interface PiToolResultEvent {
  type: 'tool_result';
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  content: Array<PiTextContent | PiImageContent>;
  /** Machine-readable result of tools that declare an output schema; pi drops it when a handler replaces `content` without returning it. */
  structuredContent?: unknown;
  isError: boolean;
}

export interface PiToolResultEventResult {
  content?: Array<PiTextContent | PiImageContent>;
  structuredContent?: unknown;
}

export interface PiToolExecutionStartEvent {
  type: 'tool_execution_start';
  toolCallId: string;
  toolName: string;
  args?: unknown;
  parentToolCallId?: string;
}

export interface PiToolExecutionUpdateEvent {
  type: 'tool_execution_update';
  toolCallId: string;
  toolName: string;
  args?: unknown;
  partialResult?: unknown;
  parentToolCallId?: string;
}

export interface PiToolExecutionEndEvent {
  type: 'tool_execution_end';
  toolCallId: string;
  toolName: string;
  result?: unknown;
  isError?: boolean;
  durationMs?: number;
  parentToolCallId?: string;
}

export interface PiTurnStartEvent {
  type: 'turn_start';
  turnIndex: number;
  timestamp: number;
}

export interface PiTurnEndEvent {
  type: 'turn_end';
  turnIndex: number;
  message?: PiAgentMessage;
  toolResults?: unknown[];
  continue?: boolean;
}

export interface PiTurnEndEventResult {
  continue?: boolean;
}

export interface PiModelSelectEvent {
  type: 'model_select';
  model: PiModelInfo;
  previousModel?: PiModelInfo;
  source?: 'set' | 'cycle' | 'restore';
}

export interface PiThinkingLevelSelectEvent {
  type: 'thinking_level_select';
  level: string;
  previousLevel?: string;
}

export interface PiCustomMessageInput {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}

export interface PiSendMessageOptions {
  triggerTurn?: boolean;
  deliverAs?: 'steer' | 'followUp' | 'nextTurn';
}

export type PiFlagDefinition =
  | {
      description?: string;
      type: 'boolean';
      default?: boolean;
    }
  | {
      description?: string;
      type: 'string';
      default?: string;
    };

export interface PiCommandOptions {
  description?: string;
  handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
}

export interface PiExtensionEventMap {
  session_start: { event: PiSessionStartEvent; result: void };
  session_shutdown: { event: PiSessionShutdownEvent; result: void };
  before_agent_start: { event: PiBeforeAgentStartEvent; result: PiBeforeAgentStartResult | void };
  agent_start: { event: PiAgentStartEvent; result: void };
  agent_end: { event: PiAgentEndEvent; result: void };
  context: { event: PiContextEvent; result: PiContextEventResult | void };
  session_compact: { event: PiSessionCompactEvent; result: void };
  session_tree: { event: PiSessionTreeEvent; result: void };
  tool_call: { event: PiToolCallEvent; result: PiToolCallEventResult | void };
  tool_result: { event: PiToolResultEvent; result: PiToolResultEventResult | void };
  tool_execution_start: { event: PiToolExecutionStartEvent; result: void };
  tool_execution_update: { event: PiToolExecutionUpdateEvent; result: void };
  tool_execution_end: { event: PiToolExecutionEndEvent; result: void };
  turn_start: { event: PiTurnStartEvent; result: void };
  turn_end: { event: PiTurnEndEvent; result: PiTurnEndEventResult | void };
  message_update: { event: PiMessageUpdateEvent; result: void };
  model_select: { event: PiModelSelectEvent; result: void };
  thinking_level_select: { event: PiThinkingLevelSelectEvent; result: void };
}

export interface PiExtensionAPI {
  on<K extends keyof PiExtensionEventMap>(
    event: K,
    handler: (
      event: PiExtensionEventMap[K]['event'],
      ctx: PiExtensionContext,
    ) => Promise<PiExtensionEventMap[K]['result']> | PiExtensionEventMap[K]['result'],
  ): (() => void) | void;
  registerTool<
    TParams extends Record<string, unknown> = Record<string, unknown>,
    TDetails = unknown,
  >(
    tool: PiToolDefinition<TParams, TDetails>,
  ): void;
  registerCommand?(name: string, options: PiCommandOptions): void;
  registerFlag?(name: string, options: PiFlagDefinition): void;
  getFlag?(name: string): boolean | string | undefined;
  sendMessage?(message: PiCustomMessageInput, options?: PiSendMessageOptions): void;
}
