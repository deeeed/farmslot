import type { ReactiveControllerHost } from 'lit';

import { WORKBENCH_POSITION_VIEW } from '@farmslot/protocol';

import { panelStateScope } from '../../../utils/panel-state-scope.js';
import type { PanelOwner } from '../../../utils/panel-state-storage.js';
import { takeChatWorkspaceSplit } from '../../../utils/ui-preferences-storage.js';
import { hashParams } from '../../../utils/url-state.js';
import { browserViewState } from '../../../utils/view-state.js';
import {
  clampWorkbenchShare,
  hasWorkbenchPrefs,
  saveWorkbenchPrefs,
} from '../../../utils/workbench-prefs-storage.js';
import { basename } from '../../slot-view/slot-view-model.js';
import type { WorkbenchTab } from '../../workbench/workbench-model.js';
import { namedWorkbenchPosition, WorkbenchPanes } from '../../workbench/workbench-panes.js';
import { workspaceFields } from '../native-workspace/workspace-effects.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

const ROUTE = 'native';

/** The session's files, changes, terminals and Drops, in one tab. */
const WORKSPACE: WorkbenchTab = { kind: 'workspace', ref: '' };
/** A file of the session opened on its own, to read beside another item. */
const fileTab = (path: string): WorkbenchTab => ({ kind: 'file', ref: path, preview: true });
/** Kinds with a tab of their own beside Workspace. */
const ALONE: ReadonlySet<string> = new Set(['file', 'drop']);

export type WorkspaceOpenHost = Pick<
  NativeSessionViewState,
  | 'workbench'
  | 'compact'
  | 'worker'
  | 'fixedTarget'
  | 'navigationRoute'
  | 'selectedId'
  | 'selectedNodeId'
>;

type SessionHost = Omit<WorkspaceOpenHost, 'workbench'>;

interface WorkspaceItem {
  file: string;
  line: number;
  drop: string;
}

/** What Workspace showed when it was closed, for opening it again. */
const closedItems = new WeakMap<SessionHost, WorkspaceItem & { session: string; scope?: string }>();

/** Only the full Session Detail view remembers its workbench; embedded views start closed. */
function workbenchOwner(host: SessionHost): Extract<PanelOwner, { kind: 'native' }> | undefined {
  if (host.navigationRoute !== 'native' || host.compact || host.worker || host.fixedTarget)
    return undefined;
  if (!host.selectedId) return undefined;
  return { kind: 'native', executionNodeId: host.selectedNodeId, sessionId: host.selectedId };
}

function urlNamesWorkspaceItem(): boolean {
  return Boolean(
    browserViewState.get(workspaceFields.file) || browserViewState.get(workspaceFields.drop),
  );
}

/** Whether the address is this session's. Another one's is read once that session is selected. */
function isAddressed(host: SessionHost): boolean {
  const params = hashParams();
  return (
    Boolean(workbenchOwner(host)) &&
    params.get('sessionId') === host.selectedId &&
    (params.get('executionNodeId') || 'local') === host.selectedNodeId
  );
}

/** The divider's place from when it only parted Chat and Workspace, once. */
function importChatWorkspaceSplit(scope: string): void {
  const chat = takeChatWorkspaceSplit(scope);
  if (chat !== undefined && !hasWorkbenchPrefs(ROUTE, scope))
    saveWorkbenchPrefs(ROUTE, { side: clampWorkbenchShare(1 - chat) }, scope);
}

/** The workbench of one session view: Workspace, and files opened beside it. */
export function createSessionWorkbench(
  host: SessionHost &
    ReactiveControllerHost &
    Pick<NativeSessionViewState, 'workspaceAllowed' | 'externalWorkspace' | 'requestUpdate'>,
  parts: Pick<ConstructorParameters<typeof WorkbenchPanes>[1], 'render' | 'cover'>,
): WorkbenchPanes {
  let open = false;
  let scope: string | undefined;
  const workbench: WorkbenchPanes = new WorkbenchPanes(host, {
    ...parts,
    route: ROUTE,
    owner: () => workbenchOwner(host),
    suspended: () => !host.workspaceAllowed || host.externalWorkspace,
    named: () => ({
      tabs: urlNamesWorkspaceItem() ? [WORKSPACE] : [],
      position: namedWorkbenchPosition(hashParams()),
    }),
    nameable: ({ kind }) => kind === WORKSPACE.kind,
    known: ({ kind }) => kind === WORKSPACE.kind || ALONE.has(kind),
    label: ({ kind, ref }) =>
      kind === WORKSPACE.kind ? 'Workspace' : kind === 'drop' ? `Drop ${ref}` : basename(ref),
    title: ({ kind, ref }) => (kind === WORKSPACE.kind ? 'Files, changes and Drops' : ref),
    // Behind another tab it keeps its open files. A closed workbench reads nothing.
    keep: ({ kind }) => kind === WORKSPACE.kind && workbench.isOpen,
    home: () => WORKSPACE,
    seed: (saved) => (saved.workspace ? [WORKSPACE] : []),
    changed(byOperator) {
      const known = panelStateScope();
      if (known && known !== scope) importChatWorkspaceSplit(known);
      // Reconnecting can briefly leave no storage owner; the operator is still the same.
      scope = known ?? scope;
      const wasOpen = open;
      open = workbench.isOpen && workbench.has(WORKSPACE);
      if (byOperator && wasOpen !== open) keepWorkspaceItem(host, workbench, open, scope);
      const closed = closedItems.get(host);
      // Closed before anyone was known: it belongs to the first owner to appear.
      if (closed && !closed.scope) closed.scope = scope;
      if (isAddressed(host)) writePosition(workbench);
      if (wasOpen !== open) host.requestUpdate('workspace', wasOpen);
    },
  });
  return workbench;
}

/** An address that still named the item of a closed Workspace would open it again on reload. */
function keepWorkspaceItem(
  host: SessionHost,
  workbench: WorkbenchPanes,
  open: boolean,
  scope?: string,
): void {
  const owner = workbenchOwner(host);
  if (!owner) return;
  const session = `${owner.executionNodeId}:${owner.sessionId}`;
  if (!open) {
    closedItems.set(host, {
      session,
      scope,
      file: browserViewState.get(workspaceFields.file),
      line: browserViewState.get(workspaceFields.line),
      drop: browserViewState.get(workspaceFields.drop),
    });
    writeUrlItem({ file: '', line: 0, drop: '' });
    return;
  }
  const closed = closedItems.get(host);
  // Another owner of the same session must not be shown it.
  if (closed?.session !== session || (closed.scope && closed.scope !== scope)) return;
  if (urlNamesWorkspaceItem()) return;
  // What has a tab of its own by now is not shown twice.
  const file = workbench.has(fileTab(closed.file)) ? '' : closed.file;
  const drop = workbench.has({ kind: 'drop', ref: closed.drop }) ? '' : closed.drop;
  writeUrlItem({ file, line: file ? closed.line : 0, drop });
}

function writeUrlItem(item: WorkspaceItem): void {
  browserViewState.update((values) => {
    values.set(workspaceFields.file, item.file);
    values.set(workspaceFields.line, item.line);
    values.set(workspaceFields.drop, item.drop);
  }, 'replace');
}

function writePosition(workbench: WorkbenchPanes): void {
  const position = workbench.addressPosition;
  if (browserViewState.get(WORKBENCH_POSITION_VIEW) !== position)
    browserViewState.set(WORKBENCH_POSITION_VIEW, position, 'replace');
}

export function isWorkspaceShown(host: Pick<WorkspaceOpenHost, 'workbench'>): boolean {
  return host.workbench.isShown(WORKSPACE);
}

/** The operator opened Workspace, or closed the workbench it is in. */
export function setWorkspaceOpen(host: WorkspaceOpenHost, open: boolean): void {
  if (open) host.workbench.open(WORKSPACE);
  else host.workbench.setPosition('closed');
}

/** Shows Workspace for an item, without making it what this session has open. */
export function visitWorkspace(host: Pick<WorkspaceOpenHost, 'workbench'>, open: boolean): void {
  if (open) host.workbench.visit(WORKSPACE);
  else host.workbench.endVisit();
}

/**
 * Opens an item in a tab of its own: in the other pane, or in this one when it shows such a tab.
 * False when Workspace shows it instead, because it has it open or is what the pane shows.
 */
function openAlone(
  host: Pick<WorkspaceOpenHost, 'workbench' | 'compact'>,
  tab: WorkbenchTab,
  other: boolean,
  inWorkspace: boolean,
): boolean {
  const { workbench } = host;
  // A compact view has no room for panes.
  if (host.compact) return false;
  if (!workbench.has(tab)) {
    if (inWorkspace) return false;
    const here = workbench.isOpen && ALONE.has(workbench.current?.kind ?? '');
    if (!other && !here) return false;
  }
  workbench.open(tab, other);
  return true;
}

/** Whether Workspace has the item open, or shows it once its closed workbench opens again. */
function workspaceHolds(
  host: SessionHost & Pick<WorkspaceOpenHost, 'workbench'>,
  item: 'file' | 'drop',
  value: string,
): boolean {
  if (!host.workbench.has(WORKSPACE)) return false;
  if (host.workbench.isOpen) return browserViewState.get(workspaceFields[item]) === value;
  const closed = closedItems.get(host);
  return (
    closed?.session === `${host.selectedNodeId}:${host.selectedId}` &&
    (!closed.scope || closed.scope === panelStateScope()) &&
    closed[item] === value
  );
}

/** Opens a linked Drop in a tab of its own, where a tab like it belongs. */
export function openDropAlone(host: WorkspaceOpenHost, key: string, other: boolean): boolean {
  return openAlone(host, { kind: 'drop', ref: key }, other, workspaceHolds(host, 'drop', key));
}

/** Opens a workspace-relative path in Workspace, or alone where a file alone belongs. */
export function openInSessionWorkspace(
  host: WorkspaceOpenHost &
    Pick<NativeSessionViewState, 'fileLines' | 'updateComplete'> & {
      renderRoot: Pick<ParentNode, 'querySelector'>;
    },
  path: string,
  line: number,
  other = false,
): void {
  host.fileLines.set(path, line);
  if (openAlone(host, fileTab(path), other, workspaceHolds(host, 'file', path))) return;
  setWorkspaceOpen(host, true);
  void host.updateComplete.then(() =>
    host.renderRoot.querySelector('native-workspace')?.openPath(path, line),
  );
}

/** The Drop that brought Workspace up is gone. */
export function endWorkspaceDropVisit(host: WorkspaceOpenHost): void {
  // The address moved on to a file: the visit goes on until the address names nothing.
  if (workbenchOwner(host) && urlNamesWorkspaceItem()) return;
  visitWorkspace(host, false);
}

/** Back, Forward or a link moved within the session, to or from an item Workspace shows. */
export function syncWorkspaceWithUrl(host: WorkspaceOpenHost): void {
  if (isAddressed(host)) host.workbench.applyAddress();
}
