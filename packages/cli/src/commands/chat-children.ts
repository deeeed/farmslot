import type { Command } from 'commander';

import {
  type ChildLane,
  childLanes,
  describeNativeSessionWatch,
  formatLaneIdle,
  Methods,
  type NativeSessionListResult,
  type NativeSessionWatchListResult,
} from '@farmslot/protocol';

import { bold, dim, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayClient } from '../gateway-client.js';
import { TableRenderer } from '../table.js';

import { listedSession, resolveWatchSession } from './chat-watch.js';

export interface ChatChildren {
  parent: { sessionId: string; executionNodeId: string };
  children: ChildLane[];
  /** Nodes that did not answer, whose children are missing here. */
  unavailableExecutionNodes?: NativeSessionListResult['unavailableExecutionNodes'];
}

/** Every open session below the target: one list and one watch read, whatever their number. */
export async function readChatChildren(
  client: Pick<GatewayClient, 'call'>,
  target: string | undefined,
  node: string | undefined,
): Promise<ChatChildren> {
  const listing = client.call<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {});
  const finding =
    target === undefined
      ? resolveWatchSession(client, target, node)
      : listing.then((listed) => listedSession(listed, target, node));
  const [{ sessions, unavailableExecutionNodes: missing }, parent, { childWatches }] =
    await Promise.all([
      listing,
      finding,
      finding.then((ref) =>
        client.call<NativeSessionWatchListResult>(Methods.NATIVE_SESSION_WATCH_LIST, {
          ...ref,
          includeChildren: true,
        }),
      ),
    ]);
  return {
    parent,
    children: childLanes(sessions, parent.sessionId, Date.now(), childWatches),
    ...(missing?.length ? { unavailableExecutionNodes: missing } : {}),
  };
}

function childCells(lane: ChildLane): string[] {
  const { work, watches } = lane;
  const count = work?.total === undefined ? '-' : `${work.done}/${work.total}`;
  return [
    lane.name,
    lane.sessionId.slice(0, 8),
    lane.needsAnswer ? 'needs answer' : lane.state,
    lane.idleMs === undefined ? '-' : formatLaneIdle(lane.idleMs),
    work?.state ?? '-',
    count,
    work?.step ?? '-',
    watches ? watches.map(describeNativeSessionWatch).join(', ') || '-' : '?',
  ];
}

export function renderChatChildren({
  children,
  unavailableExecutionNodes: missing,
}: ChatChildren): string {
  const lines: string[] = [];
  if (children.length) {
    const table = new TableRenderer();
    for (const name of ['NAME', 'ID', 'STATE', 'IDLE', 'WORK', 'DONE']) table.addColumn(name);
    table.addColumn('STEP', { shrinkable: true, minWidth: 16 });
    table.addColumn('WATCHES', { shrinkable: true, minWidth: 12 });
    for (const lane of children) {
      const plain = childCells(lane);
      const styled = plain.map((cell, index) =>
        index === 0 ? bold(cell) : index === 2 && lane.needsAnswer ? yellow(cell) : cell,
      );
      table.addRow(plain, styled);
    }
    lines.push(table.render());
  } else lines.push(dim('No open child sessions.'));
  if (missing?.length)
    lines.push(
      yellow(`Unavailable nodes: ${missing.map((node) => node.executionNodeId).join(', ')}`),
    );
  return lines.join('\n');
}

export function registerChatChildren(chat: Command): void {
  chat
    .command('children [target]')
    .description(
      'List the open sessions below a session (default: this one) with step, count, idle time, work state and active watches',
    )
    .action(async (target: string | undefined, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const node = cmd.optsWithGlobals().node;
        const scope = typeof node === 'string' && node.trim() ? node.trim() : undefined;
        const result = await readChatChildren(client, target, scope);
        if (emit.machine) emit.ok(result);
        else output.write(`${renderChatChildren(result)}\n`);
      } catch (error) {
        emit.fail(error);
      }
    });
}
