import type { GitDiffResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { isExpectedReadAbsence } from '../../utils/resource-read-status.js';
import { tabId, type WorkbenchTab } from '../workbench/workbench-model.js';
import {
  WorkspaceReadCancelledError,
  WorkspaceReadUnavailableError,
} from '../workspace/workspace-reads.js';

import type { SlotView } from './slot-view.js';
import { committedReviewFileDiffRequest } from './slot-view-branch-model.js';
import {
  loadSlotViewDiffContent,
  loadSlotViewFileContent,
  loadSlotViewGitFileContent,
} from './slot-view-live-effects.js';
import {
  branchDiffKey,
  type OpenFile,
  parseBranchDiffKey,
  slotViewPendingReviewSnapshot,
} from './slot-view-model.js';
import { forgetSlotViewTabReads, slotViewTabReads } from './slot-view-tab-reads.js';

type FileTab = Pick<OpenFile, 'path' | 'type'>;

/** The state of the read behind a tab that shows nothing yet. */
export function slotViewTabRead(view: SlotView, tab: FileTab): { error: string } {
  const branch = parseBranchDiffKey(tab.path);
  const state = branch
    ? undefined
    : view._workspaceReads.stateOf(tab.type === 'diff' ? Methods.GIT_DIFF : Methods.FS_READ, {
        slotId: view.slotId,
        path: tab.path,
      });
  return { error: state?.error && !isExpectedReadAbsence(state) ? state.error.message : '' };
}

/**
 * Reads what the tabs on screen show and this view does not hold: tabs an address named, or that
 * were restored. Tabs the operator opens are read before they open.
 */
export async function loadShownSlotViewTabs(view: SlotView): Promise<void> {
  if (!view._isLive) return;
  const known = slotViewTabReads(view);
  const reads = view._workbench.shown.flatMap((tab) => {
    if (tab.kind !== 'file' && tab.kind !== 'diff') return [];
    const held = tab.kind === 'diff' ? view._liveDiffContents : view._liveFileContents;
    const key = `${tab.kind}\0${tab.ref}`;
    if (held.has(tab.ref) || known.has(key)) return [];
    known.add(key);
    return [readTab(view, { path: tab.ref, type: tab.kind })];
  });
  await Promise.all(reads);
}

/**
 * The review is about other commits now, and what was read of the last ones was dropped: open
 * branch files show the new range. Without a range they keep the commits they name.
 */
export function rekeySlotViewBranchTabs(
  view: SlotView,
  snapshot: ReturnType<typeof slotViewPendingReviewSnapshot>,
): void {
  forgetSlotViewTabReads(view);
  if (snapshot?.baseSha && snapshot.headSha)
    for (const tab of view._workbench.tabs) {
      const branch = parseBranchDiffKey(tab.ref);
      if (!branch) continue;
      const ref = branchDiffKey(snapshot.baseSha, snapshot.headSha, branch.path);
      if (ref !== tab.ref) view._workbench.replace(tab, { ...tab, ref });
    }
  void loadShownSlotViewTabs(view);
}

async function readTab(view: SlotView, tab: FileTab): Promise<void> {
  const branch = parseBranchDiffKey(tab.path);
  if (branch && tab.type === 'diff') {
    await readBranchDiff(view, tab.path);
  } else if (branch) {
    await loadSlotViewGitFileContent(view, tab.path, branch.path, branch.head ?? 'HEAD');
  } else if (tab.type === 'diff') {
    await loadSlotViewDiffContent(view, tab.path, { errorFallback: 'Failed to load diff' });
  } else {
    await loadSlotViewFileContent(view, tab.path, {
      errorFallback: 'Failed to read file',
      skipMedia: true,
    });
  }
}

/** A frozen committed diff. One without changes to show opens the file as it was committed. */
async function readBranchDiff(view: SlotView, key: string): Promise<void> {
  const parsed = parseBranchDiffKey(key);
  if (!parsed) return;
  const { path } = parsed;
  const snapshot = slotViewPendingReviewSnapshot(view._linkedRun);
  const base = parsed.head ? parsed.base : (snapshot?.baseSha ?? parsed.base);
  const head = parsed.head ?? snapshot?.headSha ?? 'HEAD';
  view._branchDiffBase = base;
  const showSource = async () => {
    const loaded = await loadSlotViewGitFileContent(view, key, path, head);
    const state = view._workspaceReads.stateOf(Methods.GIT_SHOW, {
      slotId: view.slotId,
      ref: head,
      path,
    });
    if (!loaded && !(state && isExpectedReadAbsence(state))) return;
    const shown: WorkbenchTab = { kind: 'diff', ref: key };
    const held = view._workbench.tabs.find((tab) => tabId(tab) === tabId(shown));
    if (held?.kind === 'diff') view._workbench.replace(held, { ...held, kind: 'file' });
  };
  const hold = (diff: string) => {
    view._liveDiffContents = new Map(view._liveDiffContents).set(key, diff);
  };
  const { version } = view._workspaceReads;
  const current = () => version === view._workspaceReads.version;
  let settled = false;
  try {
    const result = await view._workspaceReads.read<GitDiffResult>(
      Methods.GIT_DIFF,
      parsed.head
        ? { slotId: view.slotId, path, base, head, target: 'head' }
        : committedReviewFileDiffRequest(view.slotId, path, base, snapshot),
      (next) => {
        if (!current()) return;
        if (next.diff.trim()) hold(next.diff);
        else if (settled) void showSource();
      },
    );
    settled = true;
    if (!current()) return;
    if (result.diff.trim()) hold(result.diff);
    else await showSource();
  } catch (error) {
    settled = true;
    // An absent workspace is no failed read: the open query fills the tab once it can.
    if (error instanceof WorkspaceReadCancelledError || !current()) return;
    if (error instanceof WorkspaceReadUnavailableError) return;
    hold(`Error: ${error instanceof Error ? error.message : 'Failed to load diff'}`);
  }
}
