import {
  type NativeWorkspaceReadResult,
  viewChoiceField,
  viewIntegerField,
  viewTextField,
} from '@farmslot/protocol';

import { buildEditorUrl, type EditorId } from '../../../utils/editor-links.js';
import {
  clampNativeWorkspaceNavWidth,
  writeNativeWorkspaceNavWidth,
} from '../../../utils/ui-preferences-storage.js';
import { browserViewState, viewBinding, type ViewStateBinding } from '../../../utils/view-state.js';

import { HOVER_PREFETCH_DELAY_MS } from './workspace-cache.js';

export const workspaceFields = {
  tab: viewChoiceField<'files' | 'changes'>('nativeFilesTab', 'changes', ['files', 'changes']),
  directory: viewTextField('nativeDirectory', '.'),
  file: viewTextField('nativeFile'),
  line: viewIntegerField('nativeFileLine'),
  fileView: viewChoiceField<'source' | 'diff'>('nativeFileView', 'diff', ['source', 'diff']),
  markdownView: viewChoiceField<'rendered' | 'raw'>('nativeMarkdownView', 'rendered', [
    'rendered',
    'raw',
  ]),
};

export interface WorkspaceBindingAccessors {
  isDisabled: () => boolean;
  getTab: () => 'files' | 'changes';
  setTab: (value: 'files' | 'changes') => void;
  getDirectory: () => string;
  setDirectory: (value: string) => void;
  getFile: () => string;
  setFile: (value: string) => void;
  getLine: () => number;
  setLine: (value: number) => void;
  getDisplay: () => 'source' | 'diff';
  setDisplay: (value: 'source' | 'diff') => void;
  getMarkdownView: () => 'rendered' | 'raw';
  setMarkdownView: (value: 'rendered' | 'raw') => void;
}

export function createWorkspaceBindings(access: WorkspaceBindingAccessors): ViewStateBinding[] {
  return [
    viewBinding(
      workspaceFields.tab,
      () => (access.isDisabled() ? browserViewState.get(workspaceFields.tab) : access.getTab()),
      (value) => {
        if (!access.isDisabled()) access.setTab(value);
      },
    ),
    viewBinding(
      workspaceFields.directory,
      () =>
        access.isDisabled()
          ? browserViewState.get(workspaceFields.directory)
          : access.getDirectory(),
      (value) => {
        if (!access.isDisabled()) access.setDirectory(value);
      },
    ),
    viewBinding(
      workspaceFields.file,
      () => (access.isDisabled() ? browserViewState.get(workspaceFields.file) : access.getFile()),
      (value) => {
        if (!access.isDisabled()) access.setFile(value);
      },
    ),
    viewBinding(
      workspaceFields.line,
      () => (access.isDisabled() ? browserViewState.get(workspaceFields.line) : access.getLine()),
      (value) => {
        if (!access.isDisabled()) access.setLine(value);
      },
    ),
    viewBinding(
      workspaceFields.fileView,
      () =>
        access.isDisabled() ? browserViewState.get(workspaceFields.fileView) : access.getDisplay(),
      (value) => {
        if (!access.isDisabled()) access.setDisplay(value);
      },
    ),
    viewBinding(
      workspaceFields.markdownView,
      () =>
        access.isDisabled()
          ? browserViewState.get(workspaceFields.markdownView)
          : access.getMarkdownView(),
      (value) => {
        if (!access.isDisabled()) access.setMarkdownView(value);
      },
    ),
  ];
}

export interface SplitResizeSession {
  cancel(): void;
}

/** Attaches mousemove/mouseup listeners for resizing the workspace tree pane smoothly. */
export function startSplitResize(
  event: MouseEvent,
  startWidth: number,
  onWidth: (width: number) => void,
  onEnd: (finalWidth: number) => void,
): SplitResizeSession {
  event.preventDefault();
  const startX = event.clientX;
  let latestWidth = clampNativeWorkspaceNavWidth(startWidth);

  const onMove = (moveEvent: MouseEvent) => {
    latestWidth = clampNativeWorkspaceNavWidth(startWidth + (moveEvent.clientX - startX));
    onWidth(latestWidth);
  };
  const cleanup = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  const onUp = () => {
    cleanup();
    writeNativeWorkspaceNavWidth(latestWidth);
    onEnd(latestWidth);
  };

  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';

  return { cancel: cleanup };
}

export function nextNavWidthForKey(event: KeyboardEvent, currentWidth: number): number | null {
  const step = event.shiftKey ? 40 : 16;
  if (event.key === 'ArrowLeft') return clampNativeWorkspaceNavWidth(currentWidth - step);
  if (event.key === 'ArrowRight') return clampNativeWorkspaceNavWidth(currentWidth + step);
  if (event.key === 'Home') return 150;
  if (event.key === 'End') return 460;
  return null;
}

/** Debounced hover prefetch scheduler; cancels immediately on pointer leave or disconnect. */
export class HoverPrefetchScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private pendingKey = '';

  constructor(private readonly delayMs = HOVER_PREFETCH_DELAY_MS) {}

  schedule(key: string, run: () => void): void {
    this.cancel();
    this.pendingKey = key;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pendingKey = '';
      run();
    }, this.delayMs);
  }

  cancel(key?: string): void {
    if (key && this.pendingKey && this.pendingKey !== key) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingKey = '';
  }
}

/** Resolves the editor URL for the current workspace selection, or null when no valid target exists. */
export function resolveWorkspaceEditorUrl(params: {
  editor?: EditorId;
  cwd?: string;
  host?: string;
  externalPath?: string;
  selected?: string;
  source?: Pick<NativeWorkspaceReadResult, 'path' | 'externalSource'>;
  line?: number;
}): string | null {
  const activeExternal = params.externalPath?.trim() || '';
  const confinedPath = activeExternal && !params.source?.externalSource && params.source?.path;
  const absolutePath = !confinedPath && activeExternal.startsWith('/') ? activeExternal : undefined;
  if (activeExternal && !confinedPath && !absolutePath) return null;
  return buildEditorUrl({
    editor: params.editor ?? 'cursor',
    cwd: params.cwd ?? '',
    absolutePath,
    relativePath: confinedPath || params.selected || undefined,
    line: params.line && params.line > 0 ? params.line : undefined,
    host: params.host || undefined,
  });
}
