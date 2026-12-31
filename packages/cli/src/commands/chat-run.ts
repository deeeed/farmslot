// ADR-088: talk to the worker of a lead-driven run by run ID. The gateway finds and pins the worker.
import { randomUUID } from 'node:crypto';

import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionReadResult,
  type NativeSessionRunSendParams,
  type NativeSessionSendResult,
} from '@farmslot/protocol';

import type { GatewayClient } from '../gateway-client.js';

import { applyNativeSenderAttribution, type ChatSendOptions } from './chat-sender.js';

export const RUN_TARGET_OPTION = 'Address the worker of this lead-driven run, in place of a target';

function refused(message: string, userAction: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_PARAMS', userAction });
}

/** Exactly one address, and with `--run` nothing that picks a session another way. */
export function assertRunTarget(
  target: string | undefined,
  options: { run?: string; parent?: boolean; node?: string; wait?: boolean },
): void {
  if (!options.run) {
    if (target === undefined)
      throw refused('Name the session', 'Pass a session name or ID, or --run <runId>.');
    return;
  }
  const conflict =
    (target !== undefined && 'a target') ||
    (options.parent && '--parent') ||
    (options.node && '--node');
  if (conflict)
    throw refused(
      `--run cannot be combined with ${conflict}`,
      'The gateway finds the worker itself: pass only --run <runId>.',
    );
  if (options.wait)
    throw refused(
      '--run cannot be combined with --wait',
      'The lead gets a message when the turn ends. Read it sooner with: chat read --run <runId>.',
    );
}

export async function readRunWorker(
  client: Pick<GatewayClient, 'call'>,
  runId: string,
): Promise<NativeSessionInfo> {
  const read = await client.call<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, {
    runId,
    lastTurns: 1,
  });
  return read.session;
}

export interface RunSendOutcome {
  runId: string;
  worker: { sessionId: string; executionNodeId: string };
  commandId: string;
  receipt: NativeSessionSendResult;
}

export async function sendToRun(
  client: Pick<GatewayClient, 'call'>,
  runId: string,
  text: string,
  options: Pick<ChatSendOptions, 'delivery' | 'queue' | 'noSenderTag' | 'env'> = {},
): Promise<RunSendOutcome> {
  const [worker, { sessions }] = await Promise.all([
    readRunWorker(client, runId),
    client.call<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}),
  ]);
  // As for any chat: without --queue, a running turn takes the message at its next tool boundary.
  const delivery =
    options.delivery ??
    (!options.queue && worker.state === 'running' && worker.capabilities.steer
      ? 'steer'
      : undefined);
  const params: NativeSessionRunSendParams = {
    runId,
    commandId: randomUUID(),
    ...applyNativeSenderAttribution({
      text,
      sessions,
      delivery,
      noSenderTag: options.noSenderTag,
      env: options.env,
    }),
    ...(delivery ? { delivery } : {}),
  };
  const receipt = await client.call<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
    ...params,
  });
  return {
    runId,
    worker: { sessionId: worker.id, executionNodeId: worker.executionNodeId },
    commandId: params.commandId,
    receipt,
  };
}
