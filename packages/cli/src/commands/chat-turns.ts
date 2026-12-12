import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionTool,
  NativeTurnChanges,
  NativeTurnUsage,
} from '@farmslot/protocol';

export interface ChatToolCallSummary {
  nativeId?: string;
  name: string;
  title?: string;
  kind?: NativeSessionTool['kind'];
  command?: string;
  paths?: string[];
  status: string;
  outputPreview?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ChatTurnSummary {
  commandId?: string;
  userText?: string;
  assistantText: string;
  thinkingText?: string;
  tools: ChatToolCallSummary[];
  errors: string[];
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  usage?: NativeTurnUsage;
  changes?: NativeTurnChanges;
  startedAt?: string;
  completedAt?: string;
}

/** A message written into a running turn that the runner never confirmed taking in. */
export interface ChatUnconfirmedMessage {
  commandId: string;
  text: string;
  submittedAt: string;
}

function previewOutput(output: unknown, maxChars = 240): string | undefined {
  if (output === undefined || output === null) return undefined;
  const raw = typeof output === 'string' ? output : JSON.stringify(output);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

function toolSummary(event: NativeSessionEvent, status: string): ChatToolCallSummary {
  const { tool, nativeId } = event;
  return {
    ...(nativeId ? { nativeId } : {}),
    name: tool?.name ?? 'tool',
    ...(tool?.title ? { title: tool.title } : {}),
    ...(tool?.kind ? { kind: tool.kind } : {}),
    ...(tool?.command ? { command: tool.command } : {}),
    ...(tool?.paths ? { paths: tool.paths } : {}),
    status: tool?.status ?? status,
    ...(tool?.output !== undefined ? { outputPreview: previewOutput(tool.output) } : {}),
  };
}

class ChatTurnIndex {
  readonly turns: ChatTurnSummary[] = [];
  readonly byCommandId = new Map<string, ChatTurnSummary>();
  private readonly byTurnId = new Map<string, ChatTurnSummary>();
  private readonly unconsumed = new Map<string, NativeSessionEvent>();
  private readonly toolIndex = new WeakMap<ChatTurnSummary, Map<string, ChatToolCallSummary>>();

  private activeTurn() {
    const last = this.turns.at(-1);
    return last?.status === 'running' ? last : undefined;
  }

  turn(event: NativeSessionEvent): ChatTurnSummary {
    const { turnId, commandId } = event;
    const existingByTurn = turnId ? this.byTurnId.get(turnId) : undefined;
    if (existingByTurn) {
      if (commandId && !this.byCommandId.has(commandId))
        this.byCommandId.set(commandId, existingByTurn);
      return existingByTurn;
    }
    const existing = commandId ? this.byCommandId.get(commandId) : this.activeTurn();
    if (existing) {
      if (turnId) this.byTurnId.set(turnId, existing);
      return existing;
    }
    const created: ChatTurnSummary = {
      ...(commandId ? { commandId } : {}),
      assistantText: '',
      tools: [],
      errors: [],
      status: 'running',
      startedAt: event.at,
    };
    this.turns.push(created);
    if (commandId) this.byCommandId.set(commandId, created);
    if (turnId) this.byTurnId.set(turnId, created);
    return created;
  }

  submit(event: NativeSessionEvent, receipt?: NativeCommandReceipt): void {
    if (
      event.commandId &&
      (event.data?.directSteer === true || (receipt?.steered && this.activeTurn()))
    )
      this.unconsumed.set(event.commandId, event);
    else this.addPrompt(this.turn(event), event.text);
  }

  accept(event: NativeSessionEvent): void {
    const id = event.commandId;
    const submitted = id && this.unconsumed.get(id);
    if (!id || !submitted) {
      this.turn(event);
      return;
    }
    // A steer's submission does not identify its turn. The replay names it, or starts a new one.
    const running = event.turnId
      ? this.byTurnId.get(event.turnId)
      : event.data?.startsOwnTurn === true
        ? undefined
        : this.activeTurn();
    const turn = running ?? this.turn(event);
    this.byCommandId.set(id, turn);
    this.addPrompt(turn, submitted.text);
    this.unconsumed.delete(id);
  }

  reportError(event: NativeSessionEvent): void {
    const turn = this.turn(event);
    if (event.commandId) {
      this.addPrompt(turn, this.unconsumed.get(event.commandId)?.text);
      this.unconsumed.delete(event.commandId);
    }
    if (event.text) turn.errors.push(event.text);
  }

  /**
   * Steers still waiting for the runner's confirmation, or left without one when its process or
   * host stopped. They belong to no turn, and resending one could run it twice.
   */
  unconfirmed(
    receipts: ReadonlyMap<string, NativeCommandReceipt>,
    since = '',
  ): ChatUnconfirmedMessage[] {
    return [...this.unconsumed].flatMap(([commandId, { text = '', at }]) =>
      // A truncated read can hold the receipt's acceptance without its event.
      receipts.get(commandId)?.accepted || at < since ? [] : [{ commandId, text, submittedAt: at }],
    );
  }

  private addPrompt(turn: ChatTurnSummary, text: string | undefined): void {
    if (text !== undefined)
      turn.userText = turn.userText ? `${turn.userText}\n[steer] ${text}` : text;
  }

  applyTool(event: NativeSessionEvent): void {
    const turn = this.turn(event);
    const id = event.nativeId;
    let tools = this.toolIndex.get(turn);
    if (!tools) this.toolIndex.set(turn, (tools = new Map()));
    const existing = id ? tools.get(id) : undefined;
    if (event.type === 'tool.started') {
      const tool = { ...toolSummary(event, 'running'), startedAt: event.at };
      turn.tools.push(tool);
      if (id) tools.set(id, tool);
    } else if (event.type === 'tool.output.delta') {
      const target = id ? existing : turn.tools.at(-1);
      if (target && event.chunk)
        target.outputPreview = previewOutput(`${target.outputPreview ?? ''}${event.chunk}`);
    } else if (existing) {
      existing.status = event.tool?.status ?? 'completed';
      existing.completedAt = event.at;
      if (event.tool?.title && !existing.title) existing.title = event.tool.title;
      const output = previewOutput(event.tool?.output);
      if (output !== undefined) existing.outputPreview = output;
    } else turn.tools.push({ ...toolSummary(event, 'completed'), completedAt: event.at });
  }
}

function applyTurnEvent(turn: ChatTurnSummary, event: NativeSessionEvent): void {
  switch (event.type) {
    case 'text.delta':
      turn.assistantText += event.text ?? '';
      break;
    case 'thinking.delta':
      turn.thinkingText = (turn.thinkingText ?? '') + (event.text ?? '');
      break;
    case 'turn.changes':
      if (event.changes) turn.changes = event.changes;
      break;
    case 'turn.completed':
      turn.status = event.status ?? 'completed';
      turn.completedAt = event.at;
      if (event.usage) turn.usage = event.usage;
      break;
    case 'turn.usage':
      if (event.usage) turn.usage = event.usage;
      break;
  }
}

export function projectChatConversation(
  events: readonly NativeSessionEvent[],
  commands: readonly NativeCommandReceipt[],
) {
  const index = new ChatTurnIndex();
  const receipts = new Map(commands.map((receipt) => [receipt.commandId, receipt]));
  for (const event of events) {
    switch (event.type) {
      case 'command.submitted':
        index.submit(event, event.commandId ? receipts.get(event.commandId) : undefined);
        break;
      case 'command.accepted':
        index.accept(event);
        break;
      case 'tool.started':
      case 'tool.output.delta':
      case 'tool.completed':
        index.applyTool(event);
        break;
      case 'turn.started':
      case 'turn.completed':
      case 'turn.usage':
      case 'turn.changes':
      case 'text.delta':
      case 'thinking.delta':
        applyTurnEvent(index.turn(event), event);
        break;
      case 'error':
        index.reportError(event);
        break;
    }
  }
  for (const turn of index.turns) {
    if (turn.status !== 'running' || !turn.commandId) continue;
    const receipt = receipts.get(turn.commandId);
    if (receipt?.state === 'completed') turn.status = 'completed';
    else if (receipt?.state === 'failed')
      turn.status = receipt.outcome === 'interrupted' ? 'interrupted' : 'failed';
  }
  return index;
}

/** The last turns, and the unconfirmed messages sent since the first of them began. */
export function projectRecentChat(
  events: readonly NativeSessionEvent[],
  commands: readonly NativeCommandReceipt[],
  last: number,
) {
  const index = projectChatConversation(events, commands);
  const turns = index.turns.slice(-last);
  const since = turns.length < index.turns.length ? turns[0]?.startedAt : undefined;
  const receipts = new Map(commands.map((receipt) => [receipt.commandId, receipt]));
  return {
    turns,
    totalTurns: index.turns.length,
    unconfirmedMessages: index.unconfirmed(receipts, since),
  };
}

export function projectChatTurns(
  events: readonly NativeSessionEvent[],
  commands: readonly NativeCommandReceipt[] = [],
): ChatTurnSummary[] {
  return projectChatConversation(events, commands).turns;
}
