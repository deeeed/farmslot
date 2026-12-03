/**
 * Minimal structural types matching `@earendil-works/pi-coding-agent` v1.7.0
 * (`dist/core/extensions/types.d.ts`).
 *
 * Kept dependency-free so `@farmslot/pi-extension` needs zero runtime imports
 * from host-provided `pi` packages and remains trivially unit-testable.
 */

export interface PiTextContent {
  type: 'text';
  text: string;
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

export interface PiExtensionUIContext {
  notify?(message: string, type?: 'info' | 'warning' | 'error'): void;
  setStatus?(key: string, text: string | undefined): void;
}

export interface PiExtensionContext {
  cwd: string;
  hasUI?: boolean;
  mode?: 'tui' | 'rpc' | 'json' | 'print';
  ui?: PiExtensionUIContext;
  model?: {
    provider?: string;
    id?: string;
  };
  signal?: AbortSignal;
  isProjectTrusted?(): boolean;
  abort?(): void;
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

export interface PiAgentMessage {
  role: string;
  content?: unknown;
  customType?: string;
  display?: boolean;
  details?: unknown;
  timestamp?: number;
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

export interface PiTurnEndEvent {
  type: 'turn_end';
  turnIndex: number;
  continue?: boolean;
}

export interface PiTurnEndEventResult {
  continue?: boolean;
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

export interface PiExtensionAPI {
  on(
    event: 'session_start',
    handler: (event: PiSessionStartEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): (() => void) | void;
  on(
    event: 'before_agent_start',
    handler: (
      event: PiBeforeAgentStartEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiBeforeAgentStartResult | void> | PiBeforeAgentStartResult | void,
  ): (() => void) | void;
  on(
    event: 'context',
    handler: (
      event: PiContextEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiContextEventResult | void> | PiContextEventResult | void,
  ): (() => void) | void;
  on(
    event: 'session_compact',
    handler: (event: PiSessionCompactEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): (() => void) | void;
  on(
    event: 'session_tree',
    handler: (event: PiSessionTreeEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): (() => void) | void;
  on(
    event: 'tool_call',
    handler: (
      event: PiToolCallEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiToolCallEventResult | void> | PiToolCallEventResult | void,
  ): (() => void) | void;
  on(
    event: 'turn_end',
    handler: (
      event: PiTurnEndEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiTurnEndEventResult | void> | PiTurnEndEventResult | void,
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
