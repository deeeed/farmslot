export const HTML_EXTS = /\.html?$/i;
export const MARKDOWN_EXTS = /\.(md|markdown)$/i;
export const WORKSPACE_MARKDOWN_EXTS = /\.(?:md|mdx|markdown|mdown|mkd)$/i;
export const JSON_EXTS = /\.json$/i;
export const CSV_EXTS = /\.csv$/i;
export const TSV_EXTS = /\.tsv$/i;
export const RASTER_IMAGE_EXTS = /\.(?:png|jpe?g|webp|gif|ico|avif|bmp)$/i;
export const SVG_EXTS = /\.svg$/i;
export const AUDIO_EXTS = /\.(?:wav|mp3|m4a|ogg|flac|aac|opus)$/i;
export const VIDEO_EXTS = /\.(?:mp4|m4v|webm|mov)$/i;
export const PDF_EXTS = /\.pdf$/i;
export const OPAQUE_BINARY_EXTS =
  /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar|wasm|exe|dll|so|dylib|bin|dmg|pkg|ipa|apk|aab|jar|war|class|pyc|o|a|sqlite|db|ttf|otf|woff2?|eot|psd|ai|sketch|fig|doc|docx|xls|xlsx|ppt|pptx)$/i;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  opus: 'audio/opus',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  mdx: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
};

export function inferMimeTypeFromPath(filePath: string): string | undefined {
  const base = filePath.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return MIME_BY_EXT[base.slice(dot + 1).toLowerCase()];
}
