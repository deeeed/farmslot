import { html, nothing, type TemplateResult } from 'lit';

import './workspace-drop-preview.js';

import { browserViewState, viewBinding, type ViewStateBinding } from '../../../utils/view-state.js';

import { workspaceFields } from './workspace-effects.js';

export interface WorkspaceDropHost {
  readonly hasUpdated: boolean;
  readonly updateComplete: Promise<boolean>;
  readonly selected: string;
  readonly externalPath: string;
  readonly disableUrlSync: boolean;
  readonly expandable: boolean;
  readonly expanded: boolean;
  /** The chat this workspace belongs to; review notes on a drop go there by default. */
  readonly sessionId?: string;
  readonly executionNodeId?: string;
  requestUpdate(): void;
  dispatchEvent(event: Event): boolean;
}

/** The drop previewed over the workspace, whose tree, tabs and open file stay as they were. */
export class WorkspaceDropState {
  /** Slug or id of the previewed drop; empty shows the workspace. */
  key = '';
  /** The drawer is open only for the drop, so closing the drop closes the drawer too. */
  private openedDrawer = false;

  constructor(private readonly host: WorkspaceDropHost) {}

  /** Keeps the drop in the page address, so Back and a copied link reopen it. Follows `file`. */
  readonly binding: ViewStateBinding = viewBinding(
    workspaceFields.drop,
    () => (this.host.disableUrlSync ? browserViewState.get(workspaceFields.drop) : this.key),
    (value) => {
      if (this.host.disableUrlSync) return;
      // Restored with the drawer: without a file, the drop is why the drawer is open.
      if (!this.host.hasUpdated) this.openedDrawer = !this.host.selected && !this.host.externalPath;
      this.show(value);
      // Browser Back past the drop also takes back the drawer it brought in.
      if (!value) this.releaseDrawer();
    },
  );

  async open(key: string, opensDrawer: boolean): Promise<void> {
    // The first update restores the page's view state, which would replace this choice.
    await this.host.updateComplete;
    this.openedDrawer = opensDrawer || (Boolean(this.key) && this.openedDrawer);
    this.show(key);
  }

  /** Uncovers the workspace, e.g. for a file opened from the chat. */
  clear(): void {
    if (this.key) this.show('');
  }

  async close(): Promise<void> {
    this.show('');
    // Record the closed preview in the page address before the drawer goes away.
    await this.host.updateComplete;
    this.releaseDrawer();
  }

  private releaseDrawer(): void {
    if (!this.openedDrawer) return;
    this.openedDrawer = false;
    this.host.dispatchEvent(new CustomEvent('workspace-close'));
  }

  /** Hides the workspace instead of removing it, so its scroll and expanded folders survive. */
  renderOver(workspace: unknown): TemplateResult {
    return html`<div class="ws-shell" ?hidden=${Boolean(this.key)}>${workspace}</div>
      ${this.key
        ? html`<workspace-drop-preview
            data-testid="workspace-drop-preview"
            .dropKey=${this.key}
            .expandable=${this.host.expandable}
            .expanded=${this.host.expanded}
            .sessionTarget=${this.host.sessionId
              ? {
                  sessionId: this.host.sessionId,
                  executionNodeId: this.host.executionNodeId ?? 'local',
                }
              : undefined}
            @drop-preview-close=${() => void this.close()}
          ></workspace-drop-preview>`
        : nothing}`;
  }

  private show(key: string): void {
    this.key = key;
    this.host.requestUpdate();
  }
}
