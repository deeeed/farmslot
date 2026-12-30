import { randomUUID } from 'node:crypto';

import {
  Methods,
  type NativeSessionAttributionClaim,
  type NativeSessionInfo,
  type NativeSessionParentTarget,
  type NativeSessionSendParams,
  type NativeSessionSendResult,
  type NativeSessionSendToParentParams,
} from '@farmslot/protocol';

import type { GatewayClient } from '../gateway-client.js';
import { nativeSessionClaimFromEnv } from '../native-session-attribution.js';

const EXISTING_FROM_PREFIX_RE = /^\s*\[from:/iu;
const LEADING_SLASH_RE = /^\s*\//u;

export interface ChatSendOptions {
  delivery?: 'steer';
  queue?: boolean;
  noSenderTag?: boolean;
  env?: NodeJS.ProcessEnv;
  wait?: boolean;
  timeoutSec?: number;
  node?: string;
  start?: boolean;
  signal?: AbortSignal;
}

export function applyNativeSenderAttribution(input: {
  text: string;
  sessions: readonly Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'name'>[];
  delivery?: 'steer';
  noSenderTag?: boolean;
  env?: NodeJS.ProcessEnv;
}): { text: string; nativeSession?: NativeSessionAttributionClaim } {
  const claim = nativeSessionClaimFromEnv(input.env);
  if (!claim || input.noSenderTag) return { text: input.text };
  // A steer keeps its text, and still names its sender: the gateway notes that a child reported.
  if (
    input.delivery === 'steer' ||
    LEADING_SLASH_RE.test(input.text) ||
    EXISTING_FROM_PREFIX_RE.test(input.text)
  ) {
    return { text: input.text, nativeSession: claim };
  }
  const sender =
    input.sessions.find(
      (s) => s.id === claim.sessionId && s.executionNodeId === claim.executionNodeId,
    ) ?? input.sessions.find((s) => s.id === claim.sessionId);
  const label = sender?.name?.trim() || claim.sessionId.slice(0, 8);
  return { text: `[from: ${label}] ${input.text}`, nativeSession: claim };
}

export function buildNativeSendPayload(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  commandId: string,
  text: string,
  delivery: 'steer' | undefined,
  sessions: readonly Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'name'>[],
  options: Pick<ChatSendOptions, 'noSenderTag' | 'env'> = {},
): NativeSessionSendParams {
  const attributed = applyNativeSenderAttribution({
    text,
    sessions,
    delivery,
    noSenderTag: options.noSenderTag,
    env: options.env,
  });
  return {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    commandId,
    text: attributed.text,
    ...(delivery ? { delivery } : {}),
    ...(attributed.nativeSession ? { nativeSession: attributed.nativeSession } : {}),
  };
}

function refused(message: string, userAction: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_PARAMS', userAction });
}

/** Exactly one of a target and `--parent`, and with `--parent` nothing the gateway cannot honour. */
export function assertSendTarget(
  target: string | undefined,
  options: { parent?: boolean; node?: string; wait?: boolean; senderTag?: boolean },
): void {
  if (!options.parent) {
    if (target === undefined)
      throw refused(
        'Name the session to message',
        'Run `farmslot chat send <target>`, or `farmslot chat send --parent` in a child session.',
      );
    return;
  }
  const conflict =
    (target !== undefined && 'a target') ||
    (options.node && '--node') ||
    (options.wait && '--wait') ||
    (options.senderTag === false && '--no-sender-tag');
  if (conflict)
    throw refused(
      `--parent cannot be combined with ${conflict}`,
      'The gateway finds the parent session itself: run `farmslot chat send --parent --message <text>`.',
    );
}

export interface ParentSendOutcome {
  target: NativeSessionParentTarget['target'];
  commandId: string;
  receipt: NativeSessionSendResult;
}

/** Queues a message to the parent the gateway recorded for the session this process runs in. */
export async function sendToParent(
  client: Pick<GatewayClient, 'call'>,
  text: string,
  env?: NodeJS.ProcessEnv,
): Promise<ParentSendOutcome> {
  const nativeSession = nativeSessionClaimFromEnv(env);
  if (!nativeSession)
    throw refused(
      '--parent works only inside a Farmslot Chat session',
      'Name the session instead: farmslot chat send <target>.',
    );
  const params: NativeSessionSendToParentParams = {
    toParent: true,
    commandId: randomUUID(),
    text,
    nativeSession,
  };
  const { target, ...receipt } = await client.call<
    NativeSessionSendResult & NativeSessionParentTarget
  >(Methods.NATIVE_SESSION_SEND, { ...params });
  return { target, commandId: params.commandId, receipt };
}
