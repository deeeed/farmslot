import { Methods, type NativeWorkspaceChangesResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../../workspace-files/file-mention-list.js';

import { getResourceCache, getResourceNativeOwnerId } from '../../../resource-cache.js';
import { WorkspaceFiles } from '../../workspace-files/workspace-files.js';
import type { WorkspaceFilesTarget } from '../../workspace-files/workspace-files-target.js';
import { nativeWorkerViewPin } from '../native-worker-target.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import { openInSessionWorkspace } from './native-workspace-open.js';

const files = new WeakMap<NativeSessionViewState, WorkspaceFiles>();

function target(host: NativeSessionViewState): WorkspaceFilesTarget | undefined {
  const { session } = host;
  if (!session || !host.workspaceAllowed) return undefined;
  return {
    kind: 'native',
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    ...(host.worker ? { worker: nativeWorkerViewPin(host.worker) } : {}),
  };
}

function changesQuery(host: NativeSessionViewState) {
  const session = target(host);
  const owner = getResourceNativeOwnerId();
  if (session?.kind !== 'native' || !owner) return undefined;
  const { kind: _kind, ...params } = session;
  return resourceQuery<NativeWorkspaceChangesResult>(
    Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
    params,
    owner,
  );
}

/** Quick Open, mentions and the other pane of one session view. */
export function sessionFiles(host: NativeSessionViewState): WorkspaceFiles {
  const held = files.get(host);
  if (held) return held;
  const created = new WorkspaceFiles(host, {
    target: () => target(host),
    changed() {
      const query = changesQuery(host);
      const changes = query && getResourceCache()?.read(query).data;
      return (changes?.files ?? []).filter((file) => file.status !== 'D').map((file) => file.path);
    },
    async refreshChanged() {
      const query = changesQuery(host);
      if (query) await getResourceCache()?.retry(query);
    },
    // Workspace shows a line; it has no caret to put in a column.
    open: ({ path, line }) => openInSessionWorkspace(host, path, line),
  });
  files.set(host, created);
  return created;
}

/** The composer's `@` list, which reads the text box beside it. */
export function sessionMentionList(host: NativeSessionViewState) {
  return host.renderRoot?.querySelector('file-mention-list');
}
