import type { NativeSessionInfo, NativeSessionSendParams } from '@farmslot/protocol';

const EXISTING_FROM_PREFIX_RE = /^\s*\[from:/iu;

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
  noSenderTag?: boolean;
  env?: NodeJS.ProcessEnv;
}): { text: string; senderSessionId?: string; senderExecutionNodeId?: string } {
  const env = input.env ?? process.env;
  const senderSessionId = env.FARMSLOT_NATIVE_SESSION_ID?.trim();
  if (!senderSessionId || input.noSenderTag) return { text: input.text };
  const senderExecutionNodeId = env.FARMSLOT_NATIVE_EXECUTION_NODE_ID?.trim() || undefined;
  const sender =
    input.sessions.find(
      (s) =>
        s.id === senderSessionId &&
        (!senderExecutionNodeId || s.executionNodeId === senderExecutionNodeId),
    ) ?? input.sessions.find((s) => s.id === senderSessionId);
  const label = sender?.name?.trim() || senderSessionId.slice(0, 8);
  const text = EXISTING_FROM_PREFIX_RE.test(input.text)
    ? input.text
    : `[from: ${label}] ${input.text}`;
  return {
    text,
    senderSessionId,
    ...(senderExecutionNodeId ? { senderExecutionNodeId } : {}),
  };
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
    noSenderTag: options.noSenderTag,
    env: options.env,
  });
  return {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    commandId,
    text: attributed.text,
    ...(delivery ? { delivery } : {}),
    ...(attributed.senderSessionId ? { senderSessionId: attributed.senderSessionId } : {}),
    ...(attributed.senderExecutionNodeId
      ? { senderExecutionNodeId: attributed.senderExecutionNodeId }
      : {}),
  };
}
