// chat-hierarchy.ts — ADR-079 parent linking for `farmslot chat new`.
// Precedence: --no-parent > explicit --parent > FARMSLOT_NATIVE_SESSION_ID env inheritance.
import type { Command } from 'commander';

import {
  Methods,
  type NativeSessionHierarchy,
  type NativeSessionInfo,
  type NativeSessionListResult,
} from '@farmslot/protocol';

import { type GatewayClient, GatewayRpcError } from '../gateway-client.js';
import { nativeSessionClaimFromEnv } from '../native-session-attribution.js';

import { resolveChatTarget } from './chat-model.js';

export interface ChatHierarchyOptions {
  /** `--parent <target>`; Commander sets `false` for `--no-parent`. */
  parent?: string | false;
  parentNode?: string;
  laneLabel?: string;
  /** Set by `--no-parent` regardless of flag order. */
  noParent?: boolean;
  /** `false` with `--no-parent-notify`: the gateway stays silent when this session's turn ends. */
  parentNotify?: boolean;
  /** `--observable-work` / `--no-observable-work`; undefined when neither was given. */
  observableWork?: boolean;
}

type ListClient = Pick<GatewayClient, 'call'>;

/** Registers the hierarchy flags on `chat new`. */
export function hierarchyFlags(cmd: Command): Command {
  cmd
    .option('--parent <target>', 'Link under a parent session (UUID, name, or unique prefix)')
    .option('--parent-node <nodeId>', 'Execution node of the --parent session')
    .option('--lane-label <label>', 'Lane label shown for this session in the parent tree')
    .option('--no-parent', 'Do not link to a parent session, even one inherited from the env')
    .option('--no-parent-notify', 'Do not tell the parent session when a turn of this one ends');
  cmd.option(
    '--observable-work',
    'Ask the agent to report progress with `farmslot work` (default for a session with a parent)',
  );
  cmd.option('--no-observable-work', 'Leave the progress rule out, even under a parent session');
  // `--parent` and `--no-parent` share one attribute where the last flag wins; record the
  // opt-out separately so it wins in any order.
  cmd.on('option:no-parent', () => cmd.setOptionValue('noParent', true));
  return cmd;
}

function invalidParent(message: string, userAction: string, cause?: unknown): Error {
  const causeCode = (cause as { code?: unknown } | undefined)?.code;
  return Object.assign(new Error(message), {
    code: 'INVALID_PARAMS',
    userAction,
    ...(typeof causeCode === 'string' ? { details: { cause: causeCode } } : {}),
  });
}

async function resolveExplicitParent(
  client: ListClient,
  target: string,
  parentNode: string | undefined,
): Promise<{ sessionId: string; executionNodeId: string }> {
  // Gateway and transport failures keep their own code and recovery instructions.
  const inventory = await client.call<NativeSessionListResult>(
    Methods.NATIVE_SESSION_LIST,
    parentNode ? { executionNodeId: parentNode } : {},
  );
  try {
    const parent = resolveChatTarget(inventory.sessions, target, {
      executionNodeId: parentNode,
      unavailableExecutionNodes: inventory.unavailableExecutionNodes,
    });
    return { sessionId: parent.id, executionNodeId: parent.executionNodeId };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw invalidParent(
      `Cannot resolve --parent '${target}': ${reason}`,
      'Pass --parent with a session UUID, exact name, or unique prefix from `farmslot chat list` (add --parent-node to scope it).',
      err,
    );
  }
}

/**
 * The env parent is advisory: when this gateway does not list it for the caller (another
 * gateway's session, another principal's, or a node it cannot show), launch unlinked.
 */
async function inheritedParentVisible(
  client: ListClient,
  parent: { sessionId: string; executionNodeId: string },
): Promise<boolean> {
  try {
    const inventory = await client.call<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {
      executionNodeId: parent.executionNodeId,
    });
    return inventory.sessions.some(
      (s) => s.id === parent.sessionId && s.executionNodeId === parent.executionNodeId,
    );
  } catch (err) {
    // A gateway refusal (unknown, offline, or foreign node) means it cannot show this parent;
    // the link is optional. Transport failures and timeouts would fail the launch too.
    if (err instanceof GatewayRpcError) return false;
    throw err;
  }
}

/** Resolves the `hierarchy` launch param, or `{}` when the session launches unlinked. */
export async function chatHierarchy(
  client: ListClient,
  options: ChatHierarchyOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ hierarchy?: NativeSessionHierarchy }> {
  if (options.noParent || options.parent === false) return {};
  const laneLabel = options.laneLabel?.trim();
  const target = options.parent?.trim();
  const parentNode = options.parentNode?.trim() || undefined;
  let parent: { sessionId: string; executionNodeId: string } | undefined;
  if (options.parent !== undefined) {
    if (!target)
      throw invalidParent('--parent needs a session target', 'Pass --parent <uuid|name|prefix>.');
    parent = await resolveExplicitParent(client, target, parentNode);
  } else if (parentNode) {
    throw invalidParent('--parent-node requires --parent', 'Pass --parent <target> with it.');
  } else {
    const claim = nativeSessionClaimFromEnv(env);
    if (claim && (await inheritedParentVisible(client, claim))) parent = claim;
  }
  if (!parent) return {};
  return {
    hierarchy: {
      parentSessionId: parent.sessionId,
      parentExecutionNodeId: parent.executionNodeId,
      spawnedBy: 'cli',
      ...(laneLabel ? { laneLabel } : {}),
      ...(options.parentNotify === false ? { parentNotify: false } : {}),
    },
  };
}

/** The parent link, and the Observable Work rule: a child lane reports progress unless told not to. */
export async function chatLineage(
  client: ListClient,
  options: ChatHierarchyOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ hierarchy?: NativeSessionHierarchy; observableWork?: true }> {
  const link = await chatHierarchy(client, options, env);
  const observed = options.observableWork ?? link.hierarchy !== undefined;
  return { ...link, ...(observed ? { observableWork: true } : {}) };
}

/** What `chat new` says after it created a session, one line each. */
export function createdChatNotes(
  options: Pick<ChatHierarchyOptions, 'observableWork'>,
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'observableWorkGuidance'>,
): string[] {
  // Only an explicit request is worth a word: an older node starts the session without the rule.
  const missed = options.observableWork === true && !session.observableWorkGuidance;
  return [
    `Attach with: farmslot chat ${session.id}`,
    ...(missed
      ? [
          `Node ${session.executionNodeId} runs an older version and left the Observable Work rule out.`,
        ]
      : []),
  ];
}
