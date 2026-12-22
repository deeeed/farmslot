import {
  isNodeLinkTerminal,
  type NodeLinkCommand,
  NodeLinkFailure,
  type NodeLinkReceipt,
} from '@farmslot/protocol';

import { assertNodeLinkDigest, type NodeLinkCommandExecutor, nodeLinkDigest } from './commands.js';

/** Settled receipts kept for late stream acknowledgments until the gateway releases them. */
const MAX_SETTLED = 128;

interface HeldCommand {
  receipt: NodeLinkReceipt;
  controller: AbortController;
  result: Promise<NodeLinkReceipt>;
}

/**
 * Receipts in memory only, for commands that leave nothing to reconcile after a crash
 * (`isEphemeralNodeLinkRequest`). They live and end with this connection.
 */
export class NodeLinkEphemeralCommands {
  private readonly held = new Map<string, HeldCommand>();

  constructor(private readonly executor: Required<Omit<NodeLinkCommandExecutor, 'isReadOnly'>>) {}

  has(commandId: string): boolean {
    return this.held.has(commandId);
  }

  async execute(command: NodeLinkCommand): Promise<NodeLinkReceipt> {
    await this.executor.authorize(command);
    const digest = nodeLinkDigest(command);
    const previous = this.held.get(command.commandId);
    if (previous) {
      assertNodeLinkDigest(previous.receipt.digest, digest);
      return previous.result;
    }
    if (command.expiresAt <= Date.now())
      throw new NodeLinkFailure('COMMAND_EXPIRED', 'Command expired before admission.', {
        admitted: false,
      });
    const controller = new AbortController();
    const held: HeldCommand = {
      receipt: this.admit(command, digest),
      controller,
      result: Promise.resolve().then(async () => {
        held.receipt = { ...held.receipt, ...(await this.run(command, controller.signal)) };
        return held.receipt;
      }),
    };
    this.held.set(command.commandId, held);
    const receipt = await held.result;
    this.evictSettled();
    return receipt;
  }

  /** The command was cancelled while it still waited in the queue. */
  async cancelBeforeAdmission(command: NodeLinkCommand): Promise<NodeLinkReceipt> {
    await this.executor.authorizeCloseout(command);
    const receipt: NodeLinkReceipt = {
      ...this.admit(command, nodeLinkDigest(command)),
      state: 'cancelled',
      closeoutConfirmed: true,
      settledAt: Date.now(),
    };
    this.held.set(command.commandId, {
      receipt,
      controller: new AbortController(),
      result: Promise.resolve(receipt),
    });
    return receipt;
  }

  async receipt(command: NodeLinkCommand): Promise<NodeLinkReceipt> {
    return (await this.find(command)).receipt;
  }

  async cancel(command: NodeLinkCommand): Promise<NodeLinkReceipt> {
    const held = await this.find(command);
    if (isNodeLinkTerminal(held.receipt.state)) return held.receipt;
    held.receipt = { ...held.receipt, state: 'cancel-requested' };
    held.controller.abort();
    return held.receipt;
  }

  release(commandId: string): void {
    this.held.delete(commandId);
  }

  async retire(): Promise<void> {
    const active = [...this.held.values()];
    for (const { controller } of active) controller.abort();
    await Promise.all(active.map(({ result }) => result));
    this.held.clear();
  }

  private async find(command: NodeLinkCommand): Promise<HeldCommand> {
    await this.executor.authorizeCloseout(command);
    const held = this.held.get(command.commandId);
    if (!held) throw new NodeLinkFailure('RECEIPT_UNKNOWN', 'No retained ephemeral outcome.');
    assertNodeLinkDigest(held.receipt.digest, nodeLinkDigest(command));
    return held;
  }

  private admit(command: NodeLinkCommand, digest: string): NodeLinkReceipt {
    const { commandId, operation, target, authority, expiresAt } = command;
    return {
      ...{ commandId, digest, operation, target, authority, expiresAt },
      admittedAt: Date.now(),
      state: 'running',
      closeoutConfirmed: false,
    };
  }

  private async run(
    command: NodeLinkCommand,
    signal: AbortSignal,
  ): Promise<
    Pick<NodeLinkReceipt, 'state' | 'closeoutConfirmed' | 'settledAt' | 'result' | 'error'>
  > {
    try {
      const result = await this.executor.execute(command, signal);
      return {
        state: signal.aborted ? 'cancelled' : 'completed',
        closeoutConfirmed: true,
        settledAt: Date.now(),
        result,
      };
    } catch (error) {
      return {
        state: signal.aborted ? 'cancelled' : 'failed',
        // Nothing to reconcile: whatever is left of a probe or an attachment has no effect.
        closeoutConfirmed: true,
        settledAt: Date.now(),
        error: {
          code: error instanceof NodeLinkFailure ? error.code : 'EXECUTION_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private evictSettled(): void {
    const settled = [...this.held].filter(([, { receipt }]) => isNodeLinkTerminal(receipt.state));
    for (const [id] of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED)))
      this.held.delete(id);
  }
}
