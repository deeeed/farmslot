import {
  NodeLinkFailure,
  type NodeLinkSettleParams,
  type NodeLinkUnsettledCommand,
  type Run,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/index.js';
import { unsettledCommandSlots } from '../core/native-worker-exclusion.js';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { execThroughNodeLink } from './node-link-process.js';
import { isNodeTransportUnavailableError, sendNodeRequest } from './node-rpc.js';

/** A release lets the run's last commands end by themselves for this long, then cancels them. */
const RELEASE_CANCEL_AFTER_MS = 10_000;
const RELEASE_WAIT_MS = 30_000;
/** How long a claim waits before the slot is skipped and watched instead. */
const CLAIM_WAIT_MS = 15_000;
const WATCH_WAIT_MS = 60_000;
/** A command nothing will finish settles only when its node reconciles: ask again, without spinning. */
const WATCH_RETRY_MS = 15_000;
const REPLY_GRACE_MS = 10_000;

export interface SlotOnNode {
  slotId: string;
  machine: string;
}

export interface CloseoutDeps {
  node?: (machine: string) => ConnectedNode | undefined;
  send?: typeof sendNodeRequest;
  probe?: (slot: SlotOnNode) => Promise<unknown>;
  sleep?: (ms: number) => Promise<unknown>;
}

const RETRY_SLEEP = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

function describe(slotId: string, commands: readonly NodeLinkUnsettledCommand[]): string {
  const named = commands
    .slice(0, 3)
    .map(
      ({ commandId, operation, runId, state }) =>
        `${operation ?? 'command'} ${commandId} (${state}, ${runId ? `run ${runId.slice(0, 8)}` : 'no run'})`,
    );
  const more = commands.length - named.length;
  const lost = commands.some(({ state }) => state === 'unknown')
    ? ' Restart the node agent to reconcile a command whose outcome is unknown.'
    : '';
  return `Node commands on ${slotId} have not closed out: ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}.${lost}`;
}

function isUnsettledList(value: unknown): value is { unsettled: NodeLinkUnsettledCommand[] } {
  return (
    !!value &&
    typeof value === 'object' &&
    'unsettled' in value &&
    Array.isArray(value.unsettled) &&
    value.unsettled.every(
      (command: unknown) =>
        !!command &&
        typeof command === 'object' &&
        'commandId' in command &&
        typeof command.commandId === 'string' &&
        'state' in command &&
        typeof command.state === 'string',
    )
  );
}

/** A command with no effect: a node admits it only when no other owner's command is open. */
async function runNothing({ slotId }: SlotOnNode): Promise<unknown> {
  const options = { cwd: '/', timeout: 10_000 };
  return execThroughNodeLink(await loadSlotVars(slotId), ['true'], options, 'service');
}

/**
 * Asks a node that cannot list its open commands the way the next owner would find out: by
 * running one. Such a node cannot wait or cancel either, so only a claim asks it.
 */
async function probeOlderNode(slot: SlotOnNode, { probe = runNothing }: CloseoutDeps) {
  try {
    await probe(slot);
    return null;
  } catch (error) {
    const refused = error instanceof NodeLinkFailure && error.details?.admitted === false;
    if (!refused && !isNodeTransportUnavailableError(error)) throw error;
    return `Node ${slot.machine} refuses a new owner for ${slot.slotId}: ${error.message} Update its node agent to see and close out the open command.`;
  }
}

/**
 * Waits on the slot's node for commands that would refuse its next owner (`RESOURCE_BUSY`), and
 * names what is left. Null also when there is no node link to ask. A node that did not answer, or
 * left while it was asked, has confirmed nothing.
 */
async function settleSlotCommands(
  slot: SlotOnNode,
  params: Omit<NodeLinkSettleParams, 'resourceId'>,
  deps: CloseoutDeps,
): Promise<string | null> {
  const { slotId, machine } = slot;
  const { node: nodeOf = getNode, send = sendNodeRequest } = deps;
  const node = nodeOf(machine);
  if (node?.nodeLink?.commands !== 1) return null;
  if (node.nodeLink.resourceSettle !== 1) return params.runId ? null : probeOlderNode(slot, deps);
  let reply: unknown;
  try {
    reply = await send(
      node,
      'node.link.resource.settle',
      { resourceId: slotId, ...params },
      { timeout: params.waitMs + REPLY_GRACE_MS, requireSameConnection: true },
    );
  } catch (error) {
    if (!isNodeTransportUnavailableError(error)) throw error;
    return `Node ${machine} did not confirm that earlier commands on ${slotId} closed out: ${error.message}`;
  }
  if (!isUnsettledList(reply)) throw new Error(`Node ${machine} returned an invalid settle result`);
  return reply.unsettled.length ? describe(slotId, reply.unsettled) : null;
}

/**
 * Closes out what a finished or aborted run left running on its slot's node: a caller that timed
 * out or was cancelled stops waiting, but its command keeps the slot from the next owner until it
 * ends. Returns what still has not, for the release to hold the slot with. Other owners' commands
 * are left to the next claim.
 */
export function closeoutRunCommands(
  slot: SlotOnNode,
  runId: string | null | undefined,
  deps: CloseoutDeps = {},
): Promise<string | null> {
  if (!runId) return Promise.resolve(null);
  return settleSlotCommands(
    slot,
    { runId, waitMs: RELEASE_WAIT_MS, cancelAfterMs: RELEASE_CANCEL_AFTER_MS },
    deps,
  );
}

/** The same closeout for a run whose own release frees its slot. */
export async function closeoutReleasedRun(run: Pick<Run, 'id' | 'slotId'>): Promise<string | null> {
  return run.slotId ? closeoutRunCommands(await loadSlotVars(run.slotId), run.id) : null;
}

/** Keeps the slot out of selection until its node closed everything out. */
async function watchUntilSettled(slot: SlotOnNode, deps: CloseoutDeps): Promise<void> {
  try {
    for (;;) {
      const asked = Date.now();
      if (!(await settleSlotCommands(slot, { waitMs: WATCH_WAIT_MS }, deps))) return;
      if (Date.now() - asked < WATCH_RETRY_MS) await (deps.sleep ?? RETRY_SLEEP)(WATCH_RETRY_MS);
    }
  } catch (error) {
    // Nothing is lost by offering the slot again: its next claim asks the node itself.
    console.warn(
      `[slot-closeout] stopped watching ${slot.slotId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    unsettledCommandSlots.delete(slot.slotId);
  }
}

/**
 * Why the slot cannot take a new owner yet, or null. A slot that reads ready can still have an
 * earlier owner's command open on its node, which refuses the new owner's first write. A refused
 * slot is skipped by selection until the node reports it settled.
 */
export async function slotCloseoutBlocker(
  slot: SlotOnNode,
  deps: CloseoutDeps = {},
): Promise<string | null> {
  const reason = await settleSlotCommands(slot, { waitMs: CLAIM_WAIT_MS }, deps);
  if (reason && !unsettledCommandSlots.has(slot.slotId)) {
    unsettledCommandSlots.add(slot.slotId);
    void watchUntilSettled(slot, deps);
  }
  return reason;
}
