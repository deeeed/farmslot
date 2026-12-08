import type { SlotStatus } from '@farmslot/protocol';

import { resolveLocalGatewayMachine } from './local-gateway-machine.js';
import {
  EDITOR_PREF_KEY,
  PREFERRED_EDITORS,
  type PreferredEditorId,
  type PreferredEditorOption,
  readPreferredEditor,
  writePreferredEditor,
} from './ui-preferences-storage.js';

export type EditorId = PreferredEditorId;
export type EditorOption = PreferredEditorOption;
export const EDITORS: readonly EditorOption[] = PREFERRED_EDITORS;
export { EDITOR_PREF_KEY, readPreferredEditor, writePreferredEditor };

const LOCAL_HOSTS = new Set(['local', 'localhost', '127.0.0.1', '::1']);
const WINDOWS_DRIVE_RE = /^[A-Za-z]:$/;
const ALLOWED_EDITOR_SCHEME_RE = /^(?:cursor|vscode):\/\//;

export interface EditorLinkTarget {
  editor: EditorId;
  cwd: string;
  relativePath?: string;
  /** Absolute file path outside `cwd` (bypasses workspace joining when set). */
  absolutePath?: string;
  line?: number;
  host?: string;
}

export function getEditorOption(id: EditorId): EditorOption {
  return EDITORS.find((option) => option.id === id) ?? EDITORS[0];
}

export function isLocalEditorHost(host?: string): boolean {
  const trimmed = host?.trim().toLowerCase() ?? '';
  return !trimmed || LOCAL_HOSTS.has(trimmed);
}

/**
 * Resolves the SSH remote host for a native execution node, returning `''` when the node is the
 * local gateway machine. For remote nodes, falls back to the node ID (matching SSH config aliases).
 */
export function resolveNativeEditorHost(
  executionNodeId: string,
  fleetSlots?: readonly Pick<SlotStatus, 'machine' | 'health'>[],
): string {
  const trimmed = executionNodeId.trim();
  if (isLocalEditorHost(trimmed)) return '';
  const localMachine = resolveLocalGatewayMachine(fleetSlots);
  if (localMachine && localMachine.toLowerCase() === trimmed.toLowerCase()) return '';
  return trimmed;
}

/** Joins a workspace root with an optional workspace-relative file path without escaping `cwd`. */
export function joinWorkspaceFilePath(cwd: string, relativePath?: string): string {
  const normalizedCwd = cwd.trim().replace(/\\/g, '/');
  if (!normalizedCwd) return '';
  const base = normalizedCwd.length > 1 ? normalizedCwd.replace(/\/+$/, '') : normalizedCwd;
  const cleanedRel = (relativePath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!cleanedRel || cleanedRel === '.') return base;
  const segments = cleanedRel.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '..')) return base;
  return base === '/' ? `/${segments.join('/')}` : `${base}/${segments.join('/')}`;
}

/** Encodes a POSIX or Windows path for `cursor://` and `vscode://` URIs. */
export function encodeEditorUriPath(absolutePath: string): string {
  const normalized = absolutePath.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  return withLeadingSlash
    .split('/')
    .map((segment, index) => {
      if (!segment) return '';
      if (index === 1 && WINDOWS_DRIVE_RE.test(segment)) return segment;
      return encodeURIComponent(segment);
    })
    .join('/');
}

/** Builds a `cursor://` or `vscode://` deep link for a local or SSH-remote path/file. */
export function buildEditorUrl(target: EditorLinkTarget): string {
  const joinedPath = target.absolutePath?.trim()
    ? target.absolutePath.trim().replace(/\\/g, '/')
    : joinWorkspaceFilePath(target.cwd, target.relativePath);
  if (!joinedPath) return '';
  const encodedPath = encodeEditorUriPath(joinedPath);
  const { scheme } = getEditorOption(target.editor);
  const hasFile = Boolean(
    target.absolutePath?.trim() ||
    (target.relativePath?.trim() && target.relativePath.trim() !== '.'),
  );
  const line =
    hasFile && target.line && Number.isFinite(target.line) && target.line > 0
      ? `:${Math.floor(target.line)}`
      : '';
  const host = target.host?.trim() ?? '';
  if (isLocalEditorHost(host)) {
    return `${scheme}://file${encodedPath}${line}`;
  }
  return `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodedPath}${line}`;
}

/** Opens a validated `cursor://` or `vscode://` URI without navigating away from the SPA. */
export function openEditorUrl(url: string, opener?: (href: string) => void): boolean {
  if (!ALLOWED_EDITOR_SCHEME_RE.test(url)) return false;
  if (opener) {
    opener(url);
    return true;
  }
  if (typeof document === 'undefined') return false;
  const link = document.createElement('a');
  link.href = url;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body?.appendChild(link);
  try {
    link.click();
    return true;
  } finally {
    link.remove();
  }
}
