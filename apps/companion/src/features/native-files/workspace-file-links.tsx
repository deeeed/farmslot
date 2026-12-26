import { createContext, type ReactNode, useContext } from 'react';

import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import type { InlineFileLinkFilter } from '../../lib/workspace-file-links';

import { useWorkspaceFileLinks } from './use-workspace-file-links';

const InlineFileLinkContext = createContext<InlineFileLinkFilter | undefined>(undefined);

/** Which path-shaped inline code this conversation's messages link; undefined links all of it. */
export const useInlineFileLinkFilter = () => useContext(InlineFileLinkContext);

/** Keeps inline code naming a file outside the session's workspace from becoming a dead link. */
export function WorkspaceFileLinkProvider({
  workspace,
  children,
}: {
  workspace?: NativeWorkspaceTarget;
  children: ReactNode;
}) {
  return (
    <InlineFileLinkContext.Provider value={useWorkspaceFileLinks(workspace)}>
      {children}
    </InlineFileLinkContext.Provider>
  );
}
