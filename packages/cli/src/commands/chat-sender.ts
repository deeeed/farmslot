import type {
  NativeSessionAttributionClaim,
  NativeSessionInfo,
  NativeSessionSendParams,
} from '@farmslot/protocol';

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
  if (!claim || input.noSenderTag || input.delivery === 'steer') {
    return { text: input.text };
  }
  if (LEADING_SLASH_RE.test(input.text) || EXISTING_FROM_PREFIX_RE.test(input.text)) {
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
