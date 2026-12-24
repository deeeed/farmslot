import type { FsWriteResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import type { SlotView } from './slot-view.js';
import { refuseSlotViewConditionalWrites, slotViewWritable } from './slot-view-edit-effects.js';
import { slotViewSaveRefusal } from './slot-view-edit-model.js';
import { loadSlotViewFileContent, slotViewWriteTarget } from './slot-view-live-effects.js';
import { slotViewTabReads } from './slot-view-tab-reads.js';

/** Creates the file the prompt names and opens it, or says beside the prompt why it cannot. */
export async function createSlotViewFile(view: SlotView) {
  const filePath = view._newFilePath.trim();
  if (!filePath || !view._isLive) return;
  if (view._isRecoveryBlocked || !view._workspaceReads.ready) {
    view._newFileError =
      'Files are not read yet, or one of them could not be. Try again after that.';
    return;
  }
  if (!slotViewWritable(view)) {
    view._newFileError = 'This slot is read-only here, so files cannot be created.';
    return;
  }
  const target = slotViewWriteTarget(view);
  try {
    // `expectedHash: null`: the file must not exist yet.
    await gateway.request<FsWriteResult>(Methods.FS_WRITE, {
      slotId: target.slotId,
      path: filePath,
      content: '',
      expectedHash: null,
      runId: target.runId,
    });
    if (!target.shown()) return;
    view._loadFileIndex();
    view._newFilePrompt = false;
    view._newFilePath = '';
    // The new file opens through its own read, like every other file: that read makes it editable.
    slotViewTabReads(view).add(`file\0${filePath}`);
    view._openFile(filePath, 'file', true);
    await loadSlotViewFileContent(view, filePath, { errorFallback: 'Failed to read file' });
  } catch (err) {
    if (!target.shown()) return;
    const refused = slotViewSaveRefusal(err)?.kind;
    if (refused === 'unsupported') refuseSlotViewConditionalWrites(view);
    const reason = refused === 'hash' ? 'it already exists.' : (err as Error).message;
    view._newFileError = `Could not create ${filePath}: ${reason}`;
  }
}
