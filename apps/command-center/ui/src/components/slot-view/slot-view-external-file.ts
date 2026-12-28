import { html } from 'lit';

import '../workspace-files/workspace-file-pane.js';

import { nativeWorkerViewPin } from '../chat/native-worker-target.js';
import type { OpenedFile } from '../workspace-files/workspace-files.js';
import type { WorkspaceFilesTarget } from '../workspace-files/workspace-files-target.js';

import type { SlotView } from './slot-view.js';
import { slotViewSession } from './slot-view-session-model.js';
import { slotItem } from './slot-view-tabs.js';

/** Where each file was linked to. A reload shows it from its start. */
const positions = new WeakMap<SlotView, Map<string, OpenedFile>>();

/** Opens a file outside the checkout that the slot's chat links to, read-only in the editor. */
export function openSlotViewExternalFile(view: SlotView, file: OpenedFile, other: boolean): void {
  positions.set(view, new Map(positions.get(view)).set(file.path, file));
  view._workbench.open(slotItem('external-file', file.path, true), other);
  // An open tab moves to the line asked for now.
  view.requestUpdate();
}

export function renderSlotViewExternalFile(view: SlotView, path: string) {
  const worker = slotViewSession(view).chat;
  if (!worker)
    return html`<p class="sv-tab-note" role="status">
      Only this slot's chat can read ${path}, which is outside the checkout.
    </p>`;
  const { sessionId, executionNodeId } = worker.binding;
  const target: WorkspaceFilesTarget = {
    kind: 'native',
    sessionId,
    executionNodeId,
    worker: nativeWorkerViewPin(worker),
    external: true,
  };
  return html`<div class="sv-editor" data-testid="slot-external-file">
    <div class="sv-editor-header"><span class="sv-editor-filepath">${path}</span></div>
    <workspace-file-pane
      class="sv-tab-fill"
      .target=${target}
      .file=${positions.get(view)?.get(path) ?? { path, line: 0, column: 0 }}
    ></workspace-file-pane>
  </div>`;
}
