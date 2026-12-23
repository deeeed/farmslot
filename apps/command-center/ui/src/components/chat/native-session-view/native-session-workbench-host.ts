import { LitElement } from 'lit';

import type { WorkbenchPanes } from '../../workbench/workbench-panes.js';

import { isWorkspaceShown, visitWorkspace } from './native-workspace-open.js';

/** The workbench of a session view, and what the view's other parts ask about it. */
export abstract class NativeSessionWorkbenchHost extends LitElement {
  /** Workspace, and files beside it, in panes beside or above the conversation. */
  abstract readonly workbench: WorkbenchPanes;
  /** The line to show in each file opened alone. */
  readonly fileLines = new Map<string, number>();
  /** Whether Workspace is on screen. Set, it shows or leaves Workspace for one item only. */
  get workspace(): boolean {
    return isWorkspaceShown(this);
  }
  set workspace(open: boolean) {
    visitWorkspace(this, open);
  }
  get workspaceExpanded(): boolean {
    return this.workbench.expanded;
  }
  set workspaceExpanded(expanded: boolean) {
    this.workbench.expanded = expanded;
    this.requestUpdate();
  }
}
