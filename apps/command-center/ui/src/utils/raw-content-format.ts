// What a raw text view needs to know about its content: the language to highlight it as, and a
// readable layout when it has one. Pure string work, bounded so a large log costs nothing.
import { indentMarkup } from './markup-indent.js';

/** Above this many characters raw text shows without highlighting. */
export const RAW_HIGHLIGHT_MAX_CHARS = 200 * 1024;
/** Above this many characters raw text is not offered Prettify. */
export const RAW_PRETTIFY_MAX_CHARS = 500 * 1024;
/** Indentation can multiply deeply nested text; a layout larger than this is not offered. */
const PRETTIFIED_MAX_CHARS = 4 * 1024 * 1024;
/** Sniffing reads only the start of the text, except to confirm JSON. */
const SNIFF_CHARS = 8 * 1024;

export const PLAIN_LANGUAGE = 'text';

export interface RawContentSource {
  content: string;
  /** A file name or path; only its extension is read. */
  fileName?: string;
  mimeType?: string;
}

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  webmanifest: 'json',
  jsonl: 'jsonl',
  ndjson: 'jsonl',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  plist: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  css: 'css',
  scss: 'scss',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  py: 'python',
  sql: 'sql',
  diff: 'diff',
  patch: 'diff',
  rb: 'ruby',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  graphql: 'graphql',
};

const LANGUAGE_BY_MIME: readonly (readonly [RegExp, string])[] = [
  [/^application\/(?:x-)?(?:ndjson|jsonl|json-lines|jsonlines)$/, 'jsonl'],
  [/^(?:application|text)\/(?:.+\+)?json$/, 'json'],
  [/^text\/(?:x-)?markdown$/, 'markdown'],
  [/^(?:text\/html|application\/xhtml\+xml)$/, 'html'],
  [/^(?:application|text|image)\/(?:.+\+)?xml$/, 'xml'],
  [/^(?:application|text)\/(?:x-)?yaml$/, 'yaml'],
  [/^(?:application|text)\/(?:x-)?toml$/, 'toml'],
  [/^text\/css$/, 'css'],
  [/^(?:application|text)\/(?:x-)?(?:javascript|ecmascript)$/, 'javascript'],
  [/^(?:application|text)\/(?:x-)?typescript$/, 'typescript'],
  [/^(?:application|text)\/(?:x-)?(?:sh|shellscript|bash)$/, 'bash'],
  [/^(?:application|text)\/(?:x-)?python$/, 'python'],
  [/^(?:application|text)\/(?:x-)?sql$/, 'sql'],
  [/^text\/(?:x-)?(?:diff|patch)$/, 'diff'],
];

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    // Not JSON is an answer here, not a failure: the caller tries the next format.
    return false;
  }
}

const isJsonDocument = (text: string) => /^\s*[[{]/.test(text) && parsesAsJson(text);

function jsonLines(text: string): string[] | undefined {
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (!parsesAsJson(line)) return undefined;
    lines.push(line);
  }
  return lines.length ? lines : undefined;
}

/** Two or more objects or arrays, one a line. */
function isJsonLines(text: string): boolean {
  // The first line decides for nearly every other text, before the rest is split and parsed.
  const first = /\S.*/.exec(text)?.[0] ?? '';
  if (!isJsonDocument(first)) return false;
  const lines = jsonLines(text);
  return Boolean(lines && lines.length > 1 && lines.every((line) => /^\s*[[{]/.test(line)));
}

const HTML_START =
  /^<(?:!doctype\s+html|(?:html|head|body|main|section|article|header|footer|nav|div|span|p|a|img|table|ul|ol|form|button|h[1-6]|script|style|meta|link)(?=[\s/>]))/i;
const XML_START = /^(?:<\?xml\s|<!DOCTYPE\s|<[A-Za-z_][\w.:-]*(?:\s[^<>]*)?>)/;
const DIFF_START = /^\s*(?:diff --git |Index: \S|--- \S[^\n]*\n\+\+\+ \S|commit [0-9a-f]{40}\n)/;
const SHEBANG = /^#!\s*\S*?(?:\/env\s+(?:-S\s+)?)?([\w.-]+)(?:\s|$)/;
const TYPESCRIPT =
  /^(?:export\s+)?(?:declare\s+)?(?:interface\s+\w+[^\n]*\{|type\s+\w+[^\n=]*=|enum\s+\w+\s*\{)|^import\s+type\s|\)\s*:\s*[\w<>[\]| ]{1,80}(?:\{|=>)|\b(?:const|let)\s+\w+\s*:\s*\w/m;
const JAVASCRIPT =
  /^(?:import\s[^\n]*\sfrom\s+['"]|import\s+['"]|export\s+(?:const|let|function|class|default|async|\{|\*)|(?:const|let|var)\s+[\w${},\s[\]]+=|(?:async\s+)?function\s*\*?\s*\w+\s*\()/m;
const PYTHON =
  /^(?:(?:async\s+)?def\s+\w+\([^\n]*:\s*$|class\s+\w+[^\n{]*:\s*$|from\s+[\w.]+\s+import\s|if\s+__name__\s*==)/m;
const SQL =
  /^\s*(?:--[^\n]*\n\s*)*(?:SELECT\s[^]*?\sFROM\s|INSERT\s+INTO\s|CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP\s+)?(?:TABLE|INDEX|VIEW)\s|UPDATE\s+\S+\s+SET\s|DELETE\s+FROM\s|ALTER\s+TABLE\s|WITH\s+\w+\s+AS\s*\()/;
const CSS =
  /^(?:@(?:media|import|font-face|keyframes|charset|layer)\b|[.#:*\w[][^{};\n]*\{\s*(?:--)?[\w-]+\s*:[^{}]*[;}])/;

/** `head` past its leading blanks and comments: a loop, since one regex for it backtracks badly. */
function afterComments(head: string, open: string, close: string): string {
  let rest = head.trimStart();
  while (rest.startsWith(open)) {
    const end = rest.indexOf(close, open.length);
    if (end < 0) return rest;
    rest = rest.slice(end + close.length).trimStart();
  }
  return rest;
}

function shebangLanguage(head: string): string | undefined {
  const command = SHEBANG.exec(head)?.[1];
  if (!command) return undefined;
  if (/^(?:ba|z|da|k)?sh$/.test(command)) return 'bash';
  if (/^python[\d.]*$/.test(command)) return 'python';
  if (/^(?:node|bun|deno)$/.test(command)) return 'javascript';
  if (/^(?:tsx|ts-node)$/.test(command)) return 'typescript';
  return undefined;
}

/** YAML or TOML, when every line of `head` could be one and enough of them must be. */
function configLanguage(head: string): string | undefined {
  const lines = head.split('\n').filter((line) => line.trim() && !/^\s*#/.test(line));
  const count = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
  const yamlKeys = count(/^\s*(?:- )?["']?[\w./-]+["']?:(?:\s|$)/);
  const yamlLines = count(/^(?:---|\.\.\.)\s*$|^\s*- |^\s+\S|^["']?[\w./-]+["']?:(?:\s|$)/);
  if (yamlKeys > 1 && yamlLines === lines.length) return 'yaml';
  const tomlKeys = count(/^\s*[\w."-]+\s*=\s*\S/);
  const tomlLines = count(/^\s*[\w."-]+\s*=\s*\S|^\s*\[\[?[^\]]+\]\]?\s*$|^\s+\S|^[\]}]/);
  if (tomlKeys && tomlLines === lines.length && (tomlKeys > 1 || /^\s*\[/m.test(head)))
    return 'toml';
  return undefined;
}

function looksLikeMarkdown(head: string): boolean {
  if (/^(?:```|~~~)/m.test(head)) return true;
  const signs = [
    /^#{1,6} \S/m,
    /^\s*(?:[-*+]|\d+\.) \S/m,
    /\[[^\]\n]+\]\([^)\s]+\)/,
    /\*\*[^*\n]+\*\*/,
    /^\|.*\|\s*$/m,
    /^> \S/m,
  ];
  return signs.filter((sign) => sign.test(head)).length > 1;
}

function sniffLanguage(content: string): string {
  if (content.length <= RAW_PRETTIFY_MAX_CHARS) {
    if (isJsonDocument(content)) return 'json';
    if (isJsonLines(content)) return 'jsonl';
  }
  // Cut at a line end, so the last line is not judged on half of itself.
  const cut = content.length > SNIFF_CHARS ? content.lastIndexOf('\n', SNIFF_CHARS) : -1;
  const head = content.slice(0, cut > 0 ? cut : SNIFF_CHARS).replaceAll('\r\n', '\n');
  const shebang = shebangLanguage(head);
  if (shebang) return shebang;
  if (DIFF_START.test(head)) return 'diff';
  const markup = afterComments(head, '<!--', '-->');
  if (HTML_START.test(markup)) return 'html';
  if (XML_START.test(markup)) return 'xml';
  if (SQL.test(head)) return 'sql';
  if (/^(?:```|~~~)/m.test(head)) return 'markdown';
  const config = configLanguage(head);
  if (config) return config;
  if (PYTHON.test(head)) return 'python';
  if (TYPESCRIPT.test(head)) return 'typescript';
  if (JAVASCRIPT.test(head)) return 'javascript';
  if (CSS.test(afterComments(head, '/*', '*/'))) return 'css';
  return looksLikeMarkdown(head) ? 'markdown' : PLAIN_LANGUAGE;
}

/** The language to highlight as: the file's extension, else its MIME type, else its content. */
export function detectRawLanguage({ content, fileName, mimeType }: RawContentSource): string {
  const extension = /\.([a-z0-9]+)$/i.exec(fileName?.trim() ?? '')?.[1]?.toLowerCase();
  if (extension && Object.hasOwn(LANGUAGE_BY_EXTENSION, extension))
    return LANGUAGE_BY_EXTENSION[extension]!;
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase();
  const byMime = mime && LANGUAGE_BY_MIME.find(([pattern]) => pattern.test(mime))?.[1];
  return byMime || sniffLanguage(content);
}

const JSON_TOKEN = /"[^"\\]*(?:\\[^][^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/**
 * Lays out valid JSON as `JSON.stringify(JSON.parse(text), null, 2)` does, from its own tokens:
 * long numbers, escapes, repeated keys and key order stay as written, which a reparse would change.
 */
function indentJson(text: string): string | undefined {
  const parts: string[] = [];
  let size = 0;
  let depth = 0;
  let opened = false;
  const add = (part: string) => {
    parts.push(part);
    size += part.length;
  };
  for (const [token] of text.matchAll(JSON_TOKEN)) {
    const closes = token === '}' || token === ']';
    if (closes) depth--;
    // An empty container stays on one line.
    if (opened !== closes) add(`\n${'  '.repeat(depth)}`);
    opened = token === '{' || token === '[';
    if (opened) depth++;
    if (token === ',') add(`,\n${'  '.repeat(depth)}`);
    else add(token === ':' ? ': ' : token);
    if (size > PRETTIFIED_MAX_CHARS) return undefined;
  }
  return parts.join('');
}

function indentJsonLines(text: string): string | undefined {
  const lines = jsonLines(text);
  if (!lines) return undefined;
  const records: string[] = [];
  let size = 0;
  for (const line of lines) {
    const record = indentJson(line);
    size += record?.length ?? Infinity;
    if (record === undefined || size > PRETTIFIED_MAX_CHARS) return undefined;
    records.push(record);
  }
  return records.join('\n');
}

function layOut(content: string, language: string): string | undefined {
  if (language === 'json' && parsesAsJson(content)) return indentJson(content);
  if (language === 'json' || language === 'jsonl') return indentJsonLines(content);
  if (language === 'html' || language === 'xml')
    return indentMarkup(content, language, PRETTIFIED_MAX_CHARS);
  return undefined;
}

/**
 * `content` laid out for reading, or undefined when it has no such layout, is too large, or already
 * reads that way.
 */
export function prettifyRawContent(content: string, language: string): string | undefined {
  if (content.length > RAW_PRETTIFY_MAX_CHARS) return undefined;
  const source = content.replaceAll('\r\n', '\n');
  const laidOut = layOut(source, language);
  if (laidOut === undefined) return undefined;
  const pretty = source.endsWith('\n') ? `${laidOut}\n` : laidOut;
  return pretty === source ? undefined : pretty;
}
