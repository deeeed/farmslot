import type { DiagnosticsRunResult, SearchQueryResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getResourceCache } from '../../resource-cache.js';
import { WorkspaceFiles } from '../workspace-files/workspace-files.js';

import type { SlotView } from './slot-view.js';
import {
  openSlotViewIndexedFile,
  revealSlotViewPosition,
  showSlotViewFileText,
} from './slot-view-file-navigation-effects.js';
import { slotViewWorkspaceReadRunId } from './slot-view-linked-run-model.js';
import { slotTool } from './slot-view-tabs.js';

/** The latest request of each view: an earlier one's answer is not shown. */
const searches = new WeakMap<SlotView, symbol>();
const diagnostics = new WeakMap<SlotView, symbol>();

function claim(requests: WeakMap<SlotView, symbol>, view: SlotView): () => boolean {
  const request = Symbol('request');
  requests.set(view, request);
  return () => requests.get(view) === request;
}

export async function runSlotViewDiagnostics(view: SlotView) {
  if (!view._isLive || view._diagnosticsLoading) return;
  view._diagnosticsLoading = true;
  const latest = claim(diagnostics, view);
  try {
    const result = await gateway.request<DiagnosticsRunResult>(Methods.DIAGNOSTICS_RUN, {
      slotId: view.slotId,
    });
    if (!latest()) return;
    view._diagnostics = result.diagnostics;
    view._diagnosticsTruncated = result.truncated;
  } catch (err) {
    console.warn(
      '[slot-view] diagnostics run failed:',
      err instanceof Error ? err.message : String(err),
    );
    if (latest()) view._diagnostics = [];
  } finally {
    if (latest()) view._diagnosticsLoading = false;
  }
}

/** Results belong to the slot they were asked for. */
export function clearSlotViewSearch(view: SlotView): void {
  searches.delete(view);
  diagnostics.delete(view);
  view._searchResults = [];
  view._searchTruncated = false;
  view._searchLoading = false;
  view._diagnostics = [];
  view._diagnosticsTruncated = false;
  view._diagnosticsLoading = false;
}

export async function handleSlotViewDiagnosticNavigate(
  view: SlotView,
  detail: { path: string; line: number },
) {
  view._revealLine = 0;
  showSlotViewFileText(view, detail.path);
  if (await view._handleFileSelect(detail.path))
    revealSlotViewPosition(view, detail.path, detail.line);
}

export async function executeSlotViewSearch(view: SlotView) {
  if (!view._searchQuery.trim() || !view._isLive) return;
  view._searchLoading = true;
  view._searchResults = [];
  view._searchTruncated = false;
  const latest = claim(searches, view);
  try {
    const result = await gateway.request<SearchQueryResult>(Methods.SEARCH_QUERY, {
      slotId: view.slotId,
      pattern: view._searchQuery,
      maxResults: 200,
    });
    if (!latest()) return;
    view._searchResults = result.matches;
    view._searchTruncated = result.truncated;
  } catch (err) {
    console.warn('[slot-view] search failed:', err instanceof Error ? err.message : String(err));
    if (latest()) view._searchResults = [];
  } finally {
    if (latest()) view._searchLoading = false;
  }
}

export async function openSlotViewSearchResult(
  view: SlotView,
  file: string,
  line: number,
  other = false,
) {
  view._revealLine = 0;
  if (await view._handleFileSelect(file, other)) revealSlotViewPosition(view, file, line);
}

/** The slot's file list, with what Quick Open needs from this view. */
export function createSlotViewFiles(view: SlotView): WorkspaceFiles {
  return new WorkspaceFiles(view, {
    target: () =>
      view.slotId && view._isLive
        ? { kind: 'slot', slotId: view.slotId, runId: slotViewWorkspaceReadRunId(view) }
        : undefined,
    changed: () => [
      ...new Set(
        [
          ...(view._git?.changes ?? []).filter((change) => change.status !== 'D'),
          ...view._branchDiffFiles.filter((file) => file.status !== 'D'),
        ].map((file) => file.path),
      ),
    ],
    open: ({ path, line, column }, other) =>
      void openSlotViewIndexedFile(view, path, line, column, other),
    async holds(path) {
      const { heldRunFileContent } = await import('../../held-run-diff.js');
      return (await heldRunFileContent(getResourceCache(), view._linkedRun, path)) !== undefined;
    },
    listShown: () => view._workbench.isShown(slotTool('search')),
  });
}

/** Reads the file list once, so Quick Open and links find it held. */
export function loadSlotViewFileIndex(view: SlotView) {
  view._workspaceFiles.index.warm();
}
