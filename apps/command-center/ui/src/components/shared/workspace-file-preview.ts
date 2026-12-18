import {
  AUDIO_EXTS,
  CSV_EXTS,
  HTML_EXTS,
  OPAQUE_BINARY_EXTS,
  PDF_EXTS,
  RASTER_IMAGE_EXTS,
  SVG_EXTS,
  TSV_EXTS,
  VIDEO_EXTS,
  WORKSPACE_MARKDOWN_EXTS,
} from '../../utils/artifact-file-types.js';

export type InlineMediaPreviewKind = 'image' | 'svg' | 'audio' | 'video' | 'pdf' | 'html';

export type WorkspaceFilePreviewKind = InlineMediaPreviewKind | 'markdown' | 'code' | 'binary';

export interface WorkspaceFileDescriptor {
  path: string;
  mimeType?: string;
  encoding?: string;
  mediaKind?: 'image' | 'svg' | 'audio' | 'video' | 'pdf';
  binary?: boolean;
}

export function isRasterImagePath(filePath: string): boolean {
  return RASTER_IMAGE_EXTS.test(filePath);
}

export function isSvgPath(filePath: string): boolean {
  return SVG_EXTS.test(filePath);
}

export function isImagePath(filePath: string): boolean {
  return isRasterImagePath(filePath) || isSvgPath(filePath);
}

export function isAudioPath(filePath: string): boolean {
  return AUDIO_EXTS.test(filePath);
}

export function isVideoPath(filePath: string): boolean {
  return VIDEO_EXTS.test(filePath);
}

export function isPdfPath(filePath: string): boolean {
  return PDF_EXTS.test(filePath);
}

export function isHtmlPath(filePath: string): boolean {
  return HTML_EXTS.test(filePath);
}

export function isMarkdownFilePath(filePath: string): boolean {
  return WORKSPACE_MARKDOWN_EXTS.test(filePath);
}

export function isCsvPath(filePath: string): boolean {
  return CSV_EXTS.test(filePath);
}

export function isTsvPath(filePath: string): boolean {
  return TSV_EXTS.test(filePath);
}

/** True for delimited text tables (`.csv` / `.tsv`) eligible for lazy tabular preview. */
export function isTabularPath(filePath: string): boolean {
  return isCsvPath(filePath) || isTsvPath(filePath);
}

export function isOpaqueBinaryPath(filePath: string): boolean {
  return OPAQUE_BINARY_EXTS.test(filePath);
}

/** Raster images, audio, video, and PDF files served as binary streams rather than UTF-8 source. */
export function isBinaryMediaPath(filePath: string): boolean {
  return (
    isRasterImagePath(filePath) ||
    isAudioPath(filePath) ||
    isVideoPath(filePath) ||
    isPdfPath(filePath)
  );
}

/** Any workspace file that must not be read or edited as UTF-8 source text. */
export function isNonTextWorkspaceFile(filePath: string): boolean {
  return isBinaryMediaPath(filePath) || isOpaqueBinaryPath(filePath);
}

function classifyByMimeType(mimeType: string | undefined): WorkspaceFilePreviewKind | undefined {
  if (!mimeType) return undefined;
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalized === 'image/svg+xml') return 'svg';
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  if (normalized === 'application/pdf') return 'pdf';
  if (normalized === 'text/html' || normalized === 'application/xhtml+xml') return 'html';
  if (normalized === 'text/markdown') return 'markdown';
  return undefined;
}

function classifyByPath(filePath: string): WorkspaceFilePreviewKind | undefined {
  if (isSvgPath(filePath)) return 'svg';
  if (isRasterImagePath(filePath)) return 'image';
  if (isAudioPath(filePath)) return 'audio';
  if (isVideoPath(filePath)) return 'video';
  if (isPdfPath(filePath)) return 'pdf';
  if (isHtmlPath(filePath)) return 'html';
  if (isMarkdownFilePath(filePath)) return 'markdown';
  if (isOpaqueBinaryPath(filePath)) return 'binary';
  return undefined;
}

/**
 * Classifies a workspace or artifact file into a canonical preview kind, sharing
 * extension rules from `utils/artifact-file-types.ts` across all Command Center views.
 */
export function classifyWorkspaceFile(
  file: WorkspaceFileDescriptor | string,
): WorkspaceFilePreviewKind {
  const descriptor: WorkspaceFileDescriptor = typeof file === 'string' ? { path: file } : file;
  if (descriptor.mediaKind) return descriptor.mediaKind;
  const fromMime = classifyByMimeType(descriptor.mimeType);
  if (fromMime) return fromMime;
  const fromPath = classifyByPath(descriptor.path);
  if (fromPath) return fromPath;
  if (descriptor.binary || descriptor.encoding === 'base64') return 'binary';
  return 'code';
}

export function isInlineMediaPreviewKind(
  kind: WorkspaceFilePreviewKind,
): kind is InlineMediaPreviewKind {
  return (
    kind === 'image' ||
    kind === 'svg' ||
    kind === 'audio' ||
    kind === 'video' ||
    kind === 'pdf' ||
    kind === 'html'
  );
}

export function supportsPreviewSourceToggle(kind: WorkspaceFilePreviewKind): boolean {
  return kind === 'svg' || kind === 'html' || kind === 'markdown';
}

export interface WorkspaceFilePreviewDispatchOptions {
  /** Positive 1-based line number forces source/code view for text-backed files. */
  line?: number;
  svgView?: 'preview' | 'source';
  htmlView?: 'preview' | 'source';
  markdownView?: 'rendered' | 'raw';
  /** When true (default), HTML stays in the `media` handler so `renderHtmlPreviewPane` owns Preview | Source. */
  delegateHtmlSourceToPane?: boolean;
}

export interface WorkspaceFilePreviewHandlers<T> {
  media: (kind: InlineMediaPreviewKind) => T;
  markdown: () => T;
  code: (kind: 'svg' | 'html' | 'markdown' | 'code') => T;
  binary: () => T;
}

export function dispatchWorkspaceFilePreview<T>(
  file: WorkspaceFileDescriptor | string,
  options: WorkspaceFilePreviewDispatchOptions,
  handlers: WorkspaceFilePreviewHandlers<T>,
): T {
  const kind = classifyWorkspaceFile(file);
  const jumpToLine = Boolean(options.line && options.line > 0);
  if (kind === 'binary') return handlers.binary();
  if (kind === 'code') return handlers.code('code');
  if (kind === 'markdown') {
    return jumpToLine || options.markdownView === 'raw'
      ? handlers.code('markdown')
      : handlers.markdown();
  }
  if (kind === 'svg') {
    return jumpToLine || options.svgView === 'source'
      ? handlers.code('svg')
      : handlers.media('svg');
  }
  if (kind === 'html') {
    const delegateToPane = options.delegateHtmlSourceToPane ?? true;
    if (jumpToLine) return handlers.code('html');
    if (!delegateToPane && options.htmlView === 'source') return handlers.code('html');
    return handlers.media('html');
  }
  return handlers.media(kind);
}
