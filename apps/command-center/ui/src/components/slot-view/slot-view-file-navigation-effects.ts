import type { SlotView } from './slot-view.js';
import { resolveSlotViewOpenFilePath } from './slot-view-file-navigation-model.js';
import { parseBranchDiffKey, realPath } from './slot-view-model.js';
import { isSlotViewFileShown, slotItem, slotTool } from './slot-view-tabs.js';

/** The line to show in a file, or 0. */
export function slotViewRevealLine(
  view: Pick<SlotView, '_revealLine' | '_revealPath'>,
  path: string,
): number {
  return view._revealPath === path ? view._revealLine : 0;
}

/** Shows a position once the file is painted, unless the view shows something else by then. */
export function revealSlotViewPosition(
  view: SlotView,
  path: string,
  line: number | null,
  column = 0,
): void {
  if (!line) return;
  const { slotId } = view;
  // Double-RAF: first lets Lit update the DOM, second lets Monaco render.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (view.slotId !== slotId || !isSlotViewFileShown(view, path)) return;
      view._revealPath = path;
      view._revealLine = line;
      view._revealColumn = column;
    }),
  );
}

/** A tab that shows the file's changes shows the file instead, which has the line asked for. */
export function showSlotViewFileText(view: SlotView, path: string): void {
  const tab = view._openFiles.find((file) => file.path === path);
  if (tab?.type === 'diff') view._workbench.open(slotItem('file', path, !tab.pinned));
}

export async function navigateSlotViewComment(
  view: SlotView,
  detail: { path: string; line: number | null },
): Promise<void> {
  // Auto-enable inline comments when navigating from comments panel.
  view._showInlineComments = true;
  view._revealLine = 0;
  showSlotViewFileText(view, detail.path);
  if (await view._handleFileSelect(detail.path))
    revealSlotViewPosition(view, detail.path, detail.line);
}

export async function openSlotViewIndexedFile(
  view: SlotView,
  path: string,
  line: number,
  column = 0,
  other = false,
): Promise<void> {
  const resolvedPath = resolveSlotViewOpenFilePath(view._workspaceFiles.index.paths, path);
  view._revealLine = 0;
  showSlotViewFileText(view, resolvedPath);
  // Another slot or read took over meanwhile.
  if (!(await view._handleFileSelect(resolvedPath, other))) return;
  revealSlotViewPosition(view, resolvedPath, line, column);
}

export function handleSlotViewGlyphClick(view: SlotView, path: string, line: number): void {
  if (!view._prNumber) return;
  const frozenHead = parseBranchDiffKey(path)?.head;
  // Open the comments and signal the panel to start a new one.
  view._workbench.open(slotTool('comments'));
  requestAnimationFrame(() => {
    const panel = view.querySelector('pr-comments-panel');
    if (panel) {
      panel.dispatchEvent(
        new CustomEvent('start-new-comment', {
          detail: {
            path: realPath(path),
            line,
            ...(frozenHead && frozenHead !== 'HEAD' ? { commitId: frozenHead } : {}),
          },
        }),
      );
    }
  });
}
