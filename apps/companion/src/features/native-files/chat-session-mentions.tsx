import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';

import { chatSessionMentionIndex, type NativeSessionInfo } from '@farmslot/protocol';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { getResourceNativeOwnerId } from '../../lib/resource-cache';
import { createStandaloneNativeListQuery } from '../../lib/sessions-screen';
import { sessionMentionInlineCodeLink } from '../../t3/lib/markdownLinks';

type InlineCodeLink = (code: string) => string | undefined;

const ChatSessionMentionContext = createContext<InlineCodeLink | undefined>(undefined);
const NO_SESSIONS: readonly NativeSessionInfo[] = [];

/** The session link inline code in this conversation's messages stands for, if any. */
export const useChatSessionMentionLink = () => useContext(ChatSessionMentionContext);

/**
 * Lets messages link inline code naming another session (by unique name or ID) from the cached
 * `native.session.list`. The link only changes when what a mention resolves to may change, so a
 * session's state flipping does not re-scan every message.
 */
export function ChatSessionMentionProvider({
  sessionId,
  executionNodeId,
  children,
}: {
  sessionId?: string;
  executionNodeId?: string;
  children: ReactNode;
}) {
  const sessions =
    useResourceQuery(createStandaloneNativeListQuery(getResourceNativeOwnerId())).data?.sessions ??
    NO_SESSIONS;
  const index = chatSessionMentionIndex(sessions);
  const [stable, setStable] = useState(index);
  if (stable.key !== index.key) setStable(index);
  const link = useMemo(
    () =>
      stable.key
        ? sessionMentionInlineCodeLink(
            stable,
            sessionId && executionNodeId ? { id: sessionId, executionNodeId } : undefined,
          )
        : undefined,
    [stable, sessionId, executionNodeId],
  );
  return (
    <ChatSessionMentionContext.Provider value={link}>{children}</ChatSessionMentionContext.Provider>
  );
}
