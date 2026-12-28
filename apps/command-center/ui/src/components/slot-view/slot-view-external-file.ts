import { html } from 'lit';

import { nativeWorkerViewPin } from '../chat/native-worker-target.js';

import type { SlotView } from './slot-view.js';
import { openSlotViewIndexedFile } from './slot-view-file-navigation-effects.js';
import { slotViewSession } from './slot-view-session-model.js';
import { slotItem } from './slot-view-tabs.js';

/** The line each file was linked at. A reload shows it from its start. */
const lines = new WeakMap<SlotView, Map<string, number>>();

/** A tab names the session that reads its file: another worker's machine or checkout may differ. */
const refOf = (sessionId: string, path: string) => `${sessionId} ${path}`;

/** Opens a file outside the checkout that a chat of the slot links to, read-only in the editor. */
export function openSlotViewExternalFile(
  view: SlotView,
  sessionId: string,
  { path, line }: { path: string; line: number },
  other: boolean,
): void {
  const ref = refOf(sessionId, path);
  lines.set(view, new Map(lines.get(view)).set(ref, line));
  view._workbench.open(slotItem('external-file', ref, true), other);
  // An open tab moves to the line asked for now.
  view.requestUpdate();
}

export function renderSlotViewExternalFile(view: SlotView, ref: string) {
  const at = ref.indexOf(' ');
  const [session, path] = [ref.slice(0, at), ref.slice(at + 1)];
  const worker = slotViewSession(view).chats.find(
    ({ target: { binding } }) => binding.sessionId === session && binding.generation,
  )?.target;
  if (!worker)
    return html`<p class="sv-tab-note" role="status">
      Only the chat that linked ${path} can read it, and it is not in this slot now.
    </p>`;
  void import('../chat/native-workspace/native-external-file.js');
  const openPath = ({ detail }: CustomEvent<{ path: string }>) =>
    /^~?\//.test(detail.path)
      ? openSlotViewExternalFile(view, session, { path: detail.path, line: 0 }, false)
      : void openSlotViewIndexedFile(view, detail.path, 0);
  return html`<div class="sv-editor" data-testid="slot-external-file">
    <div class="sv-editor-header"><span class="sv-editor-filepath">${path}</span></div>
    <native-external-file
      class="sv-tab-fill"
      .target=${{
        sessionId: session,
        executionNodeId: worker.binding.executionNodeId,
        worker: nativeWorkerViewPin(worker),
      }}
      .path=${path}
      .line=${lines.get(view)?.get(ref) ?? 0}
      @external-open-path=${openPath}
    ></native-external-file>
  </div>`;
}
