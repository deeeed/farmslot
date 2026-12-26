import { createContext, type ReactNode, useContext } from 'react';

import type { NativeSessionInfo } from '@farmslot/protocol';

import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import type { InlineFileLinkFilter } from '../../lib/workspace-file-links';

import { ChatSessionMentionProvider } from './chat-session-mentions';
import { useWorkspaceFileLinks } from './use-workspace-file-links';

const InlineFileLinkContext = createContext<InlineFileLinkFilter | undefined>(undefined);

/** Which path-shaped inline code this conversation's messages link; undefined links all of it. */
export const useInlineFileLinkFilter = () => useContext(InlineFileLinkContext);

/**
 * What inline code links to in this conversation's messages: another session it names, or a file
 * the session's workspace holds.
 */
export function ChatMessageLinkProvider({
  session,
  workspace,
  children,
}: {
  session?: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>;
  workspace?: NativeWorkspaceTarget;
  children: ReactNode;
}) {
  return (
    <ChatSessionMentionProvider sessionId={session?.id} executionNodeId={session?.executionNodeId}>
      <InlineFileLinkContext.Provider value={useWorkspaceFileLinks(workspace)}>
        {children}
      </InlineFileLinkContext.Provider>
    </ChatSessionMentionProvider>
  );
}
