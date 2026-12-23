import {
  panelStateKey,
  panelStateScope,
  readPanelState,
  savePanelState,
} from '../../../utils/panel-state-storage.js';
import { browserViewState } from '../../../utils/view-state.js';
import { workspaceFields } from '../native-workspace/workspace-effects.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

const WORKSPACE_PANEL = 'workspace';

export type WorkspaceOpenHost = Pick<
  NativeSessionViewState,
  | 'workspace'
  | 'compact'
  | 'worker'
  | 'fixedTarget'
  | 'navigationRoute'
  | 'selectedId'
  | 'selectedNodeId'
>;

interface WorkspaceItem {
  file: string;
  line: number;
  drop: string;
}

/** The session, and the storage owner, whose saved Workspace state each view shows. */
const shownFor = new WeakMap<WorkspaceOpenHost, { session: string; scope?: string }>();
/** What Workspace showed when it was closed, for opening it again. */
const closedItems = new WeakMap<WorkspaceOpenHost, WorkspaceItem & { key: string }>();

/** Only the full Session Detail view remembers Workspace; embedded views start closed. */
function workspaceOwner(host: WorkspaceOpenHost) {
  if (host.navigationRoute !== 'native' || host.compact || host.worker || host.fixedTarget)
    return undefined;
  if (!host.selectedId) return undefined;
  return {
    kind: 'native' as const,
    executionNodeId: host.selectedNodeId,
    sessionId: host.selectedId,
  };
}

function urlNamesWorkspaceItem(): boolean {
  return Boolean(
    browserViewState.get(workspaceFields.file) || browserViewState.get(workspaceFields.drop),
  );
}

/** The operator opened or closed Workspace: show it and remember it for this session. */
export function setWorkspaceOpen(host: WorkspaceOpenHost, open: boolean): void {
  // Closing takes the item out of the address, which reports back here.
  if (!open && !host.workspace) return;
  const reopening = open && !host.workspace;
  host.workspace = open;
  const owner = workspaceOwner(host);
  if (!owner) return;
  savePanelState(owner, WORKSPACE_PANEL, open);
  const key = panelStateKey(owner);
  if (!open) {
    // An address that still named the item would open Workspace again on reload.
    closedItems.set(host, {
      key,
      file: browserViewState.get(workspaceFields.file),
      line: browserViewState.get(workspaceFields.line),
      drop: browserViewState.get(workspaceFields.drop),
    });
    writeUrlItem({ file: '', line: 0, drop: '' });
    return;
  }
  const closed = closedItems.get(host);
  if (reopening && closed?.key === key && !urlNamesWorkspaceItem()) writeUrlItem(closed);
}

function writeUrlItem(item: WorkspaceItem): void {
  browserViewState.update((values) => {
    values.set(workspaceFields.file, item.file);
    values.set(workspaceFields.line, item.line);
    values.set(workspaceFields.drop, item.drop);
  }, 'replace');
}

/** Shows Workspace as this session last had it, or open for an item the address names. */
export function restoreWorkspaceOpen(host: WorkspaceOpenHost): void {
  const owner = workspaceOwner(host);
  if (!owner) {
    shownFor.delete(host);
    return;
  }
  const session = `${owner.executionNodeId}:${owner.sessionId}`;
  const scope = panelStateScope();
  const shown = shownFor.get(host);
  // Reconnecting can briefly leave no storage owner; the operator still sees the same session.
  if (shown?.session === session && (!scope || shown.scope === scope)) return;
  shownFor.set(host, { session, scope });
  host.workspace = urlNamesWorkspaceItem() || (readPanelState(owner)[WORKSPACE_PANEL] ?? false);
}
