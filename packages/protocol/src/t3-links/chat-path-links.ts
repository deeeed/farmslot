import { NATIVE_WORKSPACE_RESOLVE_BASE_LIMIT } from '../rpc/native-workspace-resolve.js';

import { type FilePathPosition, splitFilePathPosition } from './file-links.js';
import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  inlineCodeFilePathCandidate,
  parseMarkdownFileLink,
} from './markdown-links.js';
import { isAbsolutePath } from './path.js';

// An absolute POSIX path in prose: it starts the text or follows a space, quote or bracket.
const ABSOLUTE_PATH_PATTERN = /(?:^|[\s"'`(<[])(\/[^\s"'`()<>[\]]+)/g;
const TRAILING_PUNCTUATION_PATTERN = /[.,;:!?]+$/;
const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
// A reference link definition: `[label]: destination`, with the destination optionally in `<>`
// and, as CommonMark allows, on the line after the label, whatever the line ending.
const REFERENCE_DEFINITION_PATTERN =
  /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:\r\n?|\n)?[ \t]*(?:<([^>\n]+)>|(\S+))/gm;

/**
 * True for a chat path that links only once the session's node finds it: relative, not
 * home-relative and without `..`. Absolute, `~/` and `..` paths open as written.
 */
export function needsChatPathResolution(path: string): boolean {
  if (isAbsolutePath(path) || path.startsWith('~')) return false;
  return !path.split(/[\\/]/).includes('..');
}

/** Relative paths a chat message would show as file links, before any is resolved. */
export function chatRelativePathCandidates(markdown: string): string[] {
  const found = new Set<string>();
  const add = (target: FilePathPosition | null) => {
    if (target && needsChatPathResolution(target.path)) found.add(target.path);
  };
  for (const span of extractInlineCodeSpans(markdown)) {
    const candidate = inlineCodeFilePathCandidate(span);
    if (candidate !== null) add(parseMarkdownFileLink(candidate));
  }
  for (const href of extractMarkdownLinkHrefs(markdown)) add(parseMarkdownFileLink(href));
  for (const match of markdown.matchAll(REFERENCE_DEFINITION_PATTERN))
    add(parseMarkdownFileLink(match[1] ?? match[2] ?? ''));
  return [...found];
}

/**
 * Absolute directories `text` names: each absolute path, and the parent of one whose last
 * segment looks like a file name.
 */
export function chatAbsoluteDirectories(text: string): string[] {
  const directories: string[] = [];
  const add = (directory: string) => {
    if (directory.length > 1 && !directories.includes(directory)) directories.push(directory);
  };
  for (const match of text.matchAll(ABSOLUTE_PATH_PATTERN)) {
    const raw = (match[1] ?? '').replace(TRAILING_PUNCTUATION_PATTERN, '');
    const path = splitFilePathPosition(raw).path.replace(/\/+$/, '');
    if (path.split('/').includes('..')) continue;
    add(path);
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (FILE_EXTENSION_PATTERN.test(path.slice(parent.length + 1))) add(parent);
  }
  return directories;
}

/**
 * Base directories for the paths in the last message: `directoriesByMessage` holds what each
 * message names (`chatAbsoluteDirectories`), oldest first; the nearest message comes first.
 */
export function chatPathBaseDirectories(
  directoriesByMessage: readonly (readonly string[])[],
  limit = NATIVE_WORKSPACE_RESOLVE_BASE_LIMIT,
): string[] {
  const bases: string[] = [];
  for (let index = directoriesByMessage.length - 1; index >= 0; index -= 1) {
    for (const directory of directoriesByMessage[index] ?? []) {
      if (bases.length === limit) return bases;
      if (!bases.includes(directory)) bases.push(directory);
    }
  }
  return bases;
}
