import { panelStateScope } from '../../../utils/panel-state-scope.js';
import { readPanelState, savePanelState } from '../../../utils/panel-state-storage.js';
import { hashParams } from '../../../utils/url-state.js';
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
const closedItems = new WeakMap<
  WorkspaceOpenHost,
  WorkspaceItem & { session: string; scope?: string }
>();

/** Views whose Workspace is open for what the address names, not by the operator's choice. */
const visiting = new WeakSet<WorkspaceOpenHost>();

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

function sessionId(owner: NonNullable<ReturnType<typeof workspaceOwner>>): string {
  return `${owner.executionNodeId}:${owner.sessionId}`;
}

/** The operator opened or closed Workspace: show it and remember it for this session. */
export function setWorkspaceOpen(
  host: WorkspaceOpenHost,
  open: boolean,
  scope = panelStateScope(),
): void {
  const reopening = open && !host.workspace;
  host.workspace = open;
  visiting.delete(host);
  const owner = workspaceOwner(host);
  if (!owner) return;
  savePanelState(owner, WORKSPACE_PANEL, open, scope);
  const session = sessionId(owner);
  if (!open) {
    // An address that still named the item would open Workspace again on reload.
    closedItems.set(host, {
      session,
      scope: scope ?? shownFor.get(host)?.scope,
      file: browserViewState.get(workspaceFields.file),
      line: browserViewState.get(workspaceFields.line),
      drop: browserViewState.get(workspaceFields.drop),
    });
    writeUrlItem({ file: '', line: 0, drop: '' });
    return;
  }
  const closed = closedItems.get(host);
  if (reopening && closed?.session === session && !urlNamesWorkspaceItem()) {
    // Another owner of the same session must not be shown it, also while reconnecting.
    const reopenedBy = scope ?? shownFor.get(host)?.scope;
    if (!closed.scope || closed.scope === reopenedBy) writeUrlItem(closed);
  }
}

function writeUrlItem(item: WorkspaceItem): void {
  browserViewState.update((values) => {
    values.set(workspaceFields.file, item.file);
    values.set(workspaceFields.line, item.line);
    values.set(workspaceFields.drop, item.drop);
  }, 'replace');
}

/** Opens a workspace-relative path in Workspace, beside the chat. */
export function openInSessionWorkspace(
  host: NativeSessionViewState,
  path: string,
  line: number,
): void {
  setWorkspaceOpen(host, true);
  void host.updateComplete.then(() =>
    host.renderRoot.querySelector('native-workspace')?.openPath(path, line),
  );
}

/** Workspace came up only to show a Drop, and goes back to its saved state after it. */
export function visitWorkspaceForDrop(host: WorkspaceOpenHost): void {
  visiting.add(host);
}

/** The Drop that brought Workspace up is gone. */
export function endWorkspaceDropVisit(host: WorkspaceOpenHost, scope = panelStateScope()): void {
  const owner = workspaceOwner(host);
  // The address moved on to a file: the visit goes on until the address names nothing.
  if (owner && urlNamesWorkspaceItem()) return;
  visiting.delete(host);
  host.workspace = owner ? savedOpen(owner, scope) : false;
}

function savedOpen(owner: NonNullable<ReturnType<typeof workspaceOwner>>, scope?: string) {
  return readPanelState(owner, scope)[WORKSPACE_PANEL] ?? false;
}

/** Shows Workspace as this session last had it, or open for an item the address names. */
export function restoreWorkspaceOpen(host: WorkspaceOpenHost, scope = panelStateScope()): void {
  const owner = workspaceOwner(host);
  if (!owner) {
    shownFor.delete(host);
    return;
  }
  const session = sessionId(owner);
  const shown = shownFor.get(host);
  // Reconnecting can briefly leave no storage owner; the operator still sees the same session.
  if (shown?.session === session && (!scope || shown.scope === scope)) return;
  shownFor.set(host, { session, scope });
  const closed = closedItems.get(host);
  // Closed before anyone was known: it belongs to the first owner to appear.
  if (closed && !closed.scope) closed.scope = scope;
  const saved = savedOpen(owner, scope);
  const named = urlNamesWorkspaceItem();
  if (named && !saved) visiting.add(host);
  else visiting.delete(host);
  host.workspace = named || saved;
}

/** Back, Forward or a link moved within the session, to or from an item Workspace shows. */
export function syncWorkspaceWithUrl(host: WorkspaceOpenHost, scope = panelStateScope()): void {
  const owner = workspaceOwner(host);
  if (!owner) return;
  const params = hashParams();
  const addressed = `${params.get('executionNodeId') || 'local'}:${params.get('sessionId') ?? ''}`;
  // Another session's address is read once that session is selected.
  if (addressed !== sessionId(owner)) return;
  if (urlNamesWorkspaceItem()) {
    if (!host.workspace) visiting.add(host);
    host.workspace = true;
  } else if (visiting.delete(host)) {
    host.workspace = savedOpen(owner, scope);
  }
}
