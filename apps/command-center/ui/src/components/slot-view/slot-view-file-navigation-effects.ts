import type { SlotView } from './slot-view.js';
import { resolveSlotViewOpenFilePath } from './slot-view-file-navigation-model.js';
import { parseBranchDiffKey, realPath } from './slot-view-model.js';
import { chooseSlotViewFileWhileLoading } from './slot-view-url-effects.js';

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
      if (view.slotId !== slotId || view._activeFile !== path) return;
      view._revealLine = line;
      view._revealColumn = column;
    }),
  );
}

export async function navigateSlotViewComment(
  view: SlotView,
  detail: { path: string; line: number | null },
): Promise<void> {
  // Auto-enable inline comments when navigating from comments panel.
  view._showInlineComments = true;
  view._revealLine = 0;
  if (await view._handleFileSelect(detail.path))
    revealSlotViewPosition(view, detail.path, detail.line);
}

export async function openSlotViewIndexedFile(
  view: SlotView,
  path: string,
  line: number,
  column = 0,
): Promise<void> {
  const resolvedPath = resolveSlotViewOpenFilePath(view._workspaceFiles.index.paths, path);
  view._revealLine = 0;
  chooseSlotViewFileWhileLoading(view, resolvedPath);
  // Another slot or read took over meanwhile.
  if (!(await view._handleFileSelect(resolvedPath))) return;
  // A tab that shows the file's changes shows the file instead.
  if (view._openFiles.some((tab) => tab.path === resolvedPath && tab.type === 'diff'))
    view._openFiles = view._openFiles.map((tab) =>
      tab.path === resolvedPath ? { ...tab, type: 'file' } : tab,
    );
  revealSlotViewPosition(view, resolvedPath, line, column);
}

export function handleSlotViewGlyphClick(view: SlotView, line: number): void {
  if (!view._prNumber || !view._activeFile) return;
  const frozenHead = parseBranchDiffKey(view._activeFile)?.head;
  // Switch to comments tab and signal the panel to start a new comment.
  view._bottomTab = 'comments';
  view._terminalOpen = true;
  requestAnimationFrame(() => {
    const panel = view.querySelector('pr-comments-panel');
    if (panel) {
      panel.dispatchEvent(
        new CustomEvent('start-new-comment', {
          detail: {
            path: realPath(view._activeFile),
            line,
            ...(frozenHead && frozenHead !== 'HEAD' ? { commitId: frozenHead } : {}),
          },
        }),
      );
    }
  });
}
