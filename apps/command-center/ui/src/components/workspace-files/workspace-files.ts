import { html, type LitElement, nothing, type ReactiveController } from 'lit';

import './file-quick-open.js';

import { gateway } from '../../gateway-client.js';
import { getResourceCache, getResourceWorkspaceKey } from '../../resource-cache.js';
import { deepActiveElement, isModalShown } from '../../utils/keyboard-focus.js';
import { panelStateScope } from '../../utils/panel-state-scope.js';
import { noteRecentFile, readRecentFiles } from '../../utils/recent-files-storage.js';

import { FilePicker, type FileRows } from './file-picker.js';
import { WorkspaceFileIndex } from './workspace-file-index.js';
import {
  workspaceFileQuery,
  workspaceFilesOwner,
  type WorkspaceFilesTarget,
} from './workspace-files-target.js';

export interface OpenedFile {
  path: string;
  /** 1-based; 0 when none was asked for. */
  line: number;
  column: number;
}

export interface WorkspaceFilesOptions {
  /** Undefined while the screen shows no workspace. */
  target(): WorkspaceFilesTarget | undefined;
  /** Paths Git reports as changed, except deleted ones. */
  changed(): readonly string[];
  /** Reads the changed files again, for a screen that does not hold them current. */
  refreshChanged?(): Promise<void>;
  /** Opens a file in the screen's own viewer. */
  open(file: OpenedFile): void;
  /** Whether the screen can show a file from data other than its last read. */
  holds?(path: string): Promise<boolean>;
  /** Whether the screen shows the list itself, which keeps it current. */
  listShown?(): boolean;
}

/** Quick Open, mentions and the other pane of one screen, over one file list. */
export class WorkspaceFiles implements ReactiveController {
  readonly index: WorkspaceFileIndex;
  /** The file in the other pane. */
  beside?: OpenedFile;
  private targetKey?: string;
  private stopList?: () => void;
  private listPicker?: FilePicker;

  constructor(
    private readonly host: LitElement,
    private readonly options: WorkspaceFilesOptions,
  ) {
    this.index = new WorkspaceFileIndex(() => options.target());
    host.addController(this);
  }

  get available(): boolean {
    return this.options.target() !== undefined;
  }

  hostUpdate(): void {
    // The next run of a slot has the same files.
    const target = { ...this.options.target(), runId: undefined };
    const key = JSON.stringify([getResourceWorkspaceKey(), target]);
    if (key !== this.targetKey) {
      this.targetKey = key;
      // What they show, and may be about to open, belongs to the workspace left behind.
      this.host.renderRoot?.querySelector('file-quick-open')?.close();
      this.host.renderRoot?.querySelector('file-mention-list')?.end();
      this.beside = undefined;
      this.listPicker = undefined;
      this.index.sync();
    }
  }

  hostUpdated(): void {
    const shown = this.available && Boolean(this.options.listShown?.());
    if (shown === Boolean(this.stopList)) return;
    this.stopList?.();
    this.stopList = shown ? this.index.observe(() => this.host.requestUpdate()) : undefined;
  }

  hostDisconnected(): void {
    this.stopList = undefined;
    this.index.dispose();
  }

  /** `updated` runs when the changed files arrive after the picker opened. */
  picker(updated?: () => void): FilePicker {
    const target = this.options.target();
    const recent = target ? readRecentFiles(workspaceFilesOwner(target), panelStateScope()) : [];
    const picker = new FilePicker(this.index, recent, this.options.changed());
    if (updated)
      void this.options.refreshChanged?.().then(() => {
        picker.setChanged(this.options.changed());
        updated();
      });
    return picker;
  }

  /** The rows of the list the screen shows itself. A new search takes the recent files again. */
  listRows(query: string): FileRows {
    if (!query.trim()) this.listPicker = undefined;
    return (this.listPicker ??= this.picker()).rows(query);
  }

  noteOpened(path: string): void {
    const target = this.options.target();
    if (target) noteRecentFile(workspaceFilesOwner(target), path, panelStateScope());
  }

  /** Why a pane cannot show the file now: offline, only files this browser saved can be shown. */
  async refusal(path: string, beside: boolean): Promise<string | undefined> {
    const target = this.options.target();
    const cache = getResourceCache();
    if (gateway.connectionState === 'connected' || !target) return undefined;
    const saved = await cache?.readStored?.(workspaceFileQuery(target, path), false);
    if (saved?.data !== undefined) return undefined;
    if (!beside && (await this.options.holds?.(path))) return undefined;
    return `Offline, and ${path} is not saved in this browser. Reconnect to open it.`;
  }

  open(file: OpenedFile, beside: boolean): void {
    this.noteOpened(file.path);
    if (!beside) {
      this.options.open(file);
      return;
    }
    void import('./workspace-file-pane.js');
    this.beside = file;
    this.host.requestUpdate();
  }

  /** The shortcut was pressed: open Quick Open, unless another dialog covers the screen. */
  showQuickOpen(): void {
    const quickOpen = this.host.renderRoot.querySelector('file-quick-open');
    if (!quickOpen || !this.available) return;
    if (!quickOpen.isOpen && isModalShown()) return;
    const pane = this.host.renderRoot.querySelector('workspace-file-pane');
    const active = deepActiveElement();
    quickOpen.show(
      Boolean(
        pane && active && (pane.contains(active) || pane.shadowRoot?.contains(active) === true),
      ),
    );
  }

  renderQuickOpen() {
    return html`<file-quick-open .files=${this}></file-quick-open>`;
  }

  renderOtherPane() {
    if (!this.beside) return nothing;
    return html`<workspace-file-pane
      .target=${this.options.target()}
      .file=${this.beside}
      @pane-close=${() => {
        this.beside = undefined;
        this.host.requestUpdate();
      }}
    ></workspace-file-pane>`;
  }
}
