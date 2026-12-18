import {
  type NativeWorkspaceDiffScope,
  type NativeWorkspaceReadResult,
  viewChoiceField,
  viewIntegerField,
  viewListField,
  viewTextField,
} from '@farmslot/protocol';

import {
  buildEditorUrl,
  type EditorId,
  getEditorOption,
  isLocalEditorHost,
} from '../../../utils/editor-links.js';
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
  changesView: viewChoiceField<'tree' | 'flat'>('changesView', 'tree', ['tree', 'flat']),
  changesClosed: viewListField('changesClosed'),
  diffMode: viewChoiceField<'unified' | 'split'>('diffMode', 'unified', ['unified', 'split']),
  diffFilter: viewChoiceField<'all' | 'modified' | 'untracked'>('diffFilter', 'all', [
    'all',
    'modified',
    'untracked',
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
  getChangesView: () => 'tree' | 'flat';
  setChangesView: (value: 'tree' | 'flat') => void;
  getCollapsedChangeDirs: () => readonly string[];
  setCollapsedChangeDirs: (value: readonly string[]) => void;
  getDiffLayout: () => 'unified' | 'split';
  setDiffLayout: (value: 'unified' | 'split') => void;
  getStatusFilter: () => 'all' | 'modified' | 'untracked';
  setStatusFilter: (value: 'all' | 'modified' | 'untracked') => void;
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
    viewBinding(
      workspaceFields.changesView,
      () =>
        access.isDisabled()
          ? browserViewState.get(workspaceFields.changesView)
          : access.getChangesView(),
      (value) => {
        if (!access.isDisabled()) access.setChangesView(value);
      },
    ),
    viewBinding(
      workspaceFields.changesClosed,
      () =>
        access.isDisabled()
          ? browserViewState.get(workspaceFields.changesClosed)
          : access.getCollapsedChangeDirs(),
      (value) => {
        if (!access.isDisabled()) access.setCollapsedChangeDirs(value);
      },
    ),
    viewBinding(
      workspaceFields.diffMode,
      () =>
        access.isDisabled()
          ? browserViewState.get(workspaceFields.diffMode)
          : access.getDiffLayout(),
      (value) => {
        if (!access.isDisabled()) access.setDiffLayout(value);
      },
    ),
    viewBinding(
      workspaceFields.diffFilter,
      () =>
        access.isDisabled()
          ? browserViewState.get(workspaceFields.diffFilter)
          : access.getStatusFilter(),
      (value) => {
        if (!access.isDisabled()) access.setStatusFilter(value);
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

export function computeEditorTargetMeta(params: {
  sessionHost: string;
  sessionCwd: string;
  externalPath?: string;
  selected: string;
  source?: Pick<NativeWorkspaceReadResult, 'externalSource'>;
  line: number;
  editor?: EditorId;
  canOpenEditor: boolean;
}) {
  const isRemoteHost = !isLocalEditorHost(params.sessionHost);
  const activeExternal = params.externalPath?.trim() || '';
  const activePath = activeExternal || params.selected;
  const isExternal = Boolean(activeExternal || params.source?.externalSource);
  const activeEditor = getEditorOption(params.editor ?? 'cursor');
  const target = activePath
    ? `${activePath}${params.line > 0 ? `:${params.line}` : ''}`
    : params.sessionCwd || 'workspace';
  return {
    isRemoteHost,
    activePath,
    isExternal,
    canOpenEditor: params.canOpenEditor,
    editorLabel: activeEditor.label,
    editorTargetTitle: isRemoteHost
      ? `Open ${target} via SSH remote (${params.sessionHost})`
      : `Open ${target} in editor`,
  };
}

export function computeNextChangedFilePath(
  selected: string,
  delta: -1 | 1,
  rows: ReadonlyArray<{ path: string }>,
): string | undefined {
  if (rows.length === 0) return undefined;
  const currentIndex = rows.findIndex((row) => row.path === selected);
  const nextIndex = currentIndex < 0 ? (delta > 0 ? 0 : rows.length - 1) : currentIndex + delta;
  return rows[nextIndex]?.path;
}

const DIFF_SCOPE_STORAGE_PREFIX = 'farmslot:ws:diff-scope:';
const memoryDiffScopeStore = new Map<
  string,
  { scope: NativeWorkspaceDiffScope; baseRef: string }
>();

export function readSavedDiffScope(scopeKey: string): {
  scope: NativeWorkspaceDiffScope;
  baseRef: string;
} {
  if (!scopeKey) return { scope: 'working-tree', baseRef: '' };
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(`${DIFF_SCOPE_STORAGE_PREFIX}${scopeKey}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { scope?: unknown; baseRef?: unknown };
        const scope: NativeWorkspaceDiffScope =
          parsed.scope === 'branch' ? 'branch' : 'working-tree';
        const baseRef = typeof parsed.baseRef === 'string' ? parsed.baseRef : '';
        return { scope, baseRef };
      }
    }
  } catch (error) {
    console.debug(
      '[native-workspace] sessionStorage scope read unavailable:',
      (error as Error).message,
    );
    return memoryDiffScopeStore.get(scopeKey) ?? { scope: 'working-tree', baseRef: '' };
  }
  return memoryDiffScopeStore.get(scopeKey) ?? { scope: 'working-tree', baseRef: '' };
}

export function writeSavedDiffScope(
  scopeKey: string,
  scope: NativeWorkspaceDiffScope,
  baseRef: string,
): void {
  if (!scopeKey) return;
  const value = { scope, baseRef: scope === 'branch' ? baseRef : '' };
  memoryDiffScopeStore.set(scopeKey, value);
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (scope === 'working-tree') {
        sessionStorage.removeItem(`${DIFF_SCOPE_STORAGE_PREFIX}${scopeKey}`);
      } else {
        sessionStorage.setItem(`${DIFF_SCOPE_STORAGE_PREFIX}${scopeKey}`, JSON.stringify(value));
      }
    }
  } catch (error) {
    console.debug(
      '[native-workspace] sessionStorage scope write unavailable:',
      (error as Error).message,
    );
  }
}
