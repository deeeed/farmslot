import type {
  NativeSessionTargetParams,
  NativeWorkerControlTarget,
  NativeWorkspacePathParams,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';
import { isHtmlArtifactPath } from '@farmslot/review-dispatch';

import {
  isAbsolutePath,
  isMarkdownPreviewFile,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from '../t3/features/files/filePath';
import { resolveMarkdownLinkPresentation } from '../t3/lib/markdownLinks';

/** The session a message belongs to, and the folder its relative file links resolve against. */
export interface NativeWorkspaceTarget extends NativeSessionTargetParams {
  executionNodeId: string;
  cwd: string;
}

/** Route params for `/native-file`, all strings. */
export interface NativeFileRouteParams {
  sessionId: string;
  executionNodeId: string;
  path: string;
  line?: string;
  /** The session folder, so links inside the opened file resolve as message links do. */
  cwd?: string;
  runId?: string;
  contextId?: string;
  generation?: string;
  leaseId?: string;
}

export interface NativeFileLocation {
  /** A workspace-relative path or a POSIX absolute/home-relative external path. */
  path: string;
  line?: number;
}

const isExternalNativeFilePath = (path: string) => path.startsWith('/') || path.startsWith('~/');

/** Workspace links read relative to the cwd. Absolute links can ask the gateway for a preview. */
export function nativeFileLocation(href: string, cwd?: string): NativeFileLocation | null {
  const link = resolveMarkdownLinkPresentation(href);
  if (link.kind !== 'file') return null;
  const path = link.path.startsWith('~/')
    ? link.path
    : (resolveWorkspaceRelativeFilePath(cwd, link.path) ??
      (isExternalNativeFilePath(link.path) ? link.path : undefined));
  return path ? { path, ...(link.line ? { line: link.line } : {}) } : null;
}

/**
 * A file link inside the file at `fromPath`: an absolute or home path resolves against the session
 * folder like a message link. Relative links start at the opened file's containing directory.
 */
export function nativeLinkedFileLocation(
  href: string,
  fromPath: string,
  cwd: string | undefined,
): NativeFileLocation | null {
  const link = resolveMarkdownLinkPresentation(href);
  if (link.kind !== 'file') return null;
  if (isAbsolutePath(link.path) || link.path.startsWith('~')) return nativeFileLocation(href, cwd);
  const prefix = fromPath.startsWith('~/') ? '~/' : fromPath.startsWith('/') ? '/' : '';
  const folder = fromPath.slice(prefix.length, fromPath.lastIndexOf('/') + 1);
  const path = resolveFileLinkPath(null, `${folder}${link.path}`);
  return path ? { path: prefix + path, ...(link.line ? { line: link.line } : {}) } : null;
}

/** Markdown and HTML files share the Rendered / Raw toggle; any other file shows its source. */
export type NativeFilePreviewKind = 'markdown' | 'html' | 'source';

export function nativeFilePreviewKind(path: string): NativeFilePreviewKind {
  if (isMarkdownPreviewFile(path)) return 'markdown';
  return isHtmlArtifactPath(path.split(/[?#]/, 1)[0] ?? '') ? 'html' : 'source';
}

/** A file opened at a line starts in the raw viewer, which can position by line. */
export function nativeMarkdownDefaultView(initialLine?: number): 'rendered' | 'raw' {
  return initialLine === undefined ? 'rendered' : 'raw';
}

export function nativeFileRouteParams(
  target: NativeSessionTargetParams & { executionNodeId: string; cwd?: string },
  location: NativeFileLocation,
): NativeFileRouteParams {
  return {
    sessionId: target.sessionId,
    executionNodeId: target.executionNodeId,
    path: location.path,
    ...(location.line ? { line: String(location.line) } : {}),
    ...(target.cwd ? { cwd: target.cwd } : {}),
    ...(target.worker ? { ...target.worker } : {}),
  };
}

/** The workspace RPC target and file a `/native-file` route names, or null when incomplete. */
export function nativeFileRouteTarget(
  params: Partial<Record<keyof NativeFileRouteParams, string>>,
): {
  target: NativeSessionTargetParams & { executionNodeId: string };
  location: NativeFileLocation;
  cwd?: string;
} | null {
  const { sessionId, executionNodeId, path } = params;
  if (!sessionId || !executionNodeId || !path) return null;
  const line = params.line ? Number(params.line) : undefined;
  const worker: NativeWorkerControlTarget | undefined =
    params.runId && params.contextId && params.leaseId
      ? {
          runId: params.runId,
          contextId: params.contextId,
          generation: params.generation ?? '',
          leaseId: params.leaseId,
        }
      : undefined;
  return {
    target: { sessionId, executionNodeId, ...(worker ? { worker } : {}) },
    ...(params.cwd ? { cwd: params.cwd } : {}),
    location: {
      path,
      ...(line !== undefined && Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    },
  };
}

export function nativeFileReadParams(
  route: NonNullable<ReturnType<typeof nativeFileRouteTarget>>,
): NativeWorkspacePathParams {
  const { path } = route.location;
  return {
    ...route.target,
    path,
    ...(isExternalNativeFilePath(path) ? { allowExternal: true } : {}),
  };
}

/**
 * Why a read failed. A missing file names the session's folder: a path an agent wrote often belongs
 * to another repository, which the gateway's refusal cannot tell.
 */
export function nativeFileReadError(
  error: { code: string; message: string } | undefined,
  path: string,
  cwd?: string,
): string | undefined {
  if (error?.code !== 'NOT_FOUND' || !cwd) return error?.message;
  return isExternalNativeFilePath(path)
    ? `${error.message}. ${path} is outside this session's folder, ${cwd}.`
    : `${error.message}. This session's folder is ${cwd}; the file may be in another repository.`;
}

/** The file a read returned: an external alias resolves to the gateway's real path. */
export function nativeResolvedFilePath(
  path: string,
  read: Pick<NativeWorkspaceReadResult, 'externalSource' | 'path'> | undefined,
): string {
  return read?.externalSource ? read.path : path;
}

/**
 * Why a read has no source to show here: a folder listing or a PDF reads as empty `content`,
 * which the source viewer would render as a blank file.
 */
export function nativeFileUnsupportedPreview(
  result: Pick<NativeWorkspaceReadResult, 'directory' | 'mediaKind'> | undefined,
): string | undefined {
  if (result?.directory) return 'This link is a folder. Open it in Command Center to browse it.';
  if (result?.mediaKind === 'pdf')
    return 'PDF preview is not available here. Open it in Command Center.';
  return undefined;
}
