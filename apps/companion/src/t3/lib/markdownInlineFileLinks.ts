// Fast O(N) linear scanner that turns inline code naming a file (such as `src/app.ts:12`)
// into a markdown link the native renderer draws as a file chip, while skipping fenced code
// blocks, indented code blocks, CommonMark HTML blocks, markdown links, and inline HTML tags.

import { bareDropViewLink } from '@farmslot/protocol';

import { collectProseRanges } from './markdownBlockScanner';
import { findHtmlOrAutolinkEnd, type HtmlScanMemo } from './markdownHtmlScanner';

interface MarkdownEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

interface InlineScanState extends HtmlScanMemo {
  readonly unmatchedTicks: Set<number>;
  readonly matchingBracket: Map<number, number>;
  noInlineDestBefore: number;
}

function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
  if (edits.length === 0) return markdown;
  const parts: string[] = [];
  let offset = 0;
  for (const edit of edits) {
    parts.push(markdown.slice(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(markdown.slice(offset));
  return parts.join('');
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function collectLinkRefDefinitions(markdown: string): Set<string> | null {
  if (!markdown.includes(']:')) return null;
  const defs = new Set<string>();
  // The destination may start on the next line.
  const re = /^[ \t]{0,3}\[([^\]\r\n]+)\]:[ \t]*(?:\r?\n[ \t]*)?\S/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    defs.add(normalizeRefLabel(match[1]!));
  }
  return defs.size > 0 ? defs : null;
}

function findCodeSpanEnd(
  markdown: string,
  start: number,
  tickLen: number,
  limit: number,
  unmatchedTicks: Set<number>,
): number {
  if (unmatchedTicks.has(tickLen)) return -1;
  let i = start + tickLen;
  while (i < limit) {
    if (markdown[i] === '`') {
      let j = i;
      while (j < limit && markdown[j] === '`') j++;
      if (j - i === tickLen) return j;
      i = j;
      continue;
    }
    i++;
  }
  unmatchedTicks.add(tickLen);
  return -1;
}

function normalizeCodeSpanValue(raw: string): string {
  const normalized = raw.replace(/\r\n?|\n/g, ' ');
  if (
    normalized.length >= 2 &&
    normalized[0] === ' ' &&
    normalized[normalized.length - 1] === ' ' &&
    /[^ ]/.test(normalized)
  ) {
    return normalized.slice(1, -1);
  }
  return normalized;
}

/**
 * Precomputes matching `[` -> `]` indices across a prose range in one linear pass, skipping
 * backslash escapes, inline code spans, and inline HTML tags so link scanning stays O(N)
 * even on deeply nested `[[[...]]]` inputs.
 */
function buildMatchingBracketMap(
  markdown: string,
  start: number,
  limit: number,
  state: InlineScanState,
): void {
  let hasOpen = false;
  let hasClose = false;
  for (let k = start; k < limit; k++) {
    const ch = markdown[k];
    if (ch === '[') hasOpen = true;
    else if (ch === ']') hasClose = true;
    if (hasOpen && hasClose) break;
  }
  if (!hasOpen || !hasClose) return;

  const stack: number[] = [];
  let i = start;
  while (i < limit) {
    const ch = markdown[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (j < limit && markdown[j] === '`') j++;
      const codeEnd = findCodeSpanEnd(markdown, i, j - i, limit, state.unmatchedTicks);
      i = codeEnd !== -1 ? codeEnd : j;
      continue;
    }
    if (ch === '<') {
      const htmlEnd = findHtmlOrAutolinkEnd(markdown, i, limit, state);
      if (htmlEnd !== -1) {
        i = htmlEnd;
        continue;
      }
    }
    if (ch === '[') {
      stack.push(i);
    } else if (ch === ']' && stack.length > 0) {
      const openIdx = stack.pop()!;
      state.matchingBracket.set(openIdx, i);
    }
    i++;
  }
}

function findInlineLinkDestEnd(
  markdown: string,
  openParen: number,
  limit: number,
  state: InlineScanState,
): number {
  if (openParen < state.noInlineDestBefore) return -1;
  let i = openParen + 1;
  while (i < limit && (markdown[i] === ' ' || markdown[i] === '\t' || markdown[i] === '\n')) i++;
  if (i >= limit) {
    state.noInlineDestBefore = limit;
    return -1;
  }
  if (markdown[i] === ')') return i + 1;

  // Destination: either <...> or balanced non-whitespace parens.
  if (markdown[i] === '<') {
    i++;
    while (i < limit) {
      const ch = markdown[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '<') return -1;
      if (ch === '>') {
        i++;
        break;
      }
      i++;
    }
  } else {
    let parenDepth = 0;
    while (i < limit) {
      const ch = markdown[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        if (parenDepth === 0) return i + 1;
        parenDepth--;
      }
      i++;
    }
  }

  while (i < limit && (markdown[i] === ' ' || markdown[i] === '\t' || markdown[i] === '\n')) i++;
  if (i >= limit) {
    state.noInlineDestBefore = limit;
    return -1;
  }
  if (markdown[i] === ')') return i + 1;

  // Optional title: "...", '...', or (...)
  const openTitle = markdown[i];
  if (openTitle === '"' || openTitle === "'" || openTitle === '(') {
    const closeTitle = openTitle === '(' ? ')' : openTitle;
    i++;
    let foundCloseTitle = false;
    while (i < limit) {
      const ch = markdown[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === closeTitle) {
        foundCloseTitle = true;
        i++;
        break;
      }
      i++;
    }
    if (!foundCloseTitle) {
      state.noInlineDestBefore = limit;
      return -1;
    }
    while (i < limit && (markdown[i] === ' ' || markdown[i] === '\t' || markdown[i] === '\n')) i++;
    if (i < limit && markdown[i] === ')') return i + 1;
  }
  return -1;
}

/**
 * If `markdown[start]` opens a markdown link (`[...](...)` or a defined reference link),
 * returns the index immediately after the link. Otherwise returns -1.
 */
function findMarkdownLinkEnd(
  markdown: string,
  start: number,
  limit: number,
  refDefs: Set<string> | null,
  state: InlineScanState,
): number {
  const closeBracket = state.matchingBracket.get(start);
  if (closeBracket === undefined) return -1;

  // Inline link: [label](destination)
  if (closeBracket + 1 < limit && markdown[closeBracket + 1] === '(') {
    const destEnd = findInlineLinkDestEnd(markdown, closeBracket + 1, limit, state);
    if (destEnd !== -1) return destEnd;
  }

  if (refDefs) {
    // Full or collapsed reference link: [label][ref] or [label][]
    if (closeBracket + 1 < limit && markdown[closeBracket + 1] === '[') {
      const refClose = state.matchingBracket.get(closeBracket + 1);
      if (refClose !== undefined) {
        const refRaw =
          refClose === closeBracket + 2
            ? markdown.slice(start + 1, closeBracket)
            : markdown.slice(closeBracket + 2, refClose);
        if (refDefs.has(normalizeRefLabel(refRaw))) return refClose + 1;
      }
    }
    // Shortcut reference link: [label]
    if (refDefs.has(normalizeRefLabel(markdown.slice(start + 1, closeBracket)))) {
      return closeBracket + 1;
    }
  }

  return -1;
}

/** The markdown link an inline code span becomes: a drop, a file chip or an in-app link. */
function codeSpanLink(
  value: string,
  fileLink: RegExp,
  inlineCodeLink: ((code: string) => string | undefined) | undefined,
  linksFile: ((code: string) => boolean) | undefined,
): string | undefined {
  if (/[<>]/.test(value)) return undefined;
  const escaped = value.replace(/[\\[\]&]/g, '\\$&');
  if (bareDropViewLink(value) === value) return `[\`${escaped}\`](<${value}>)`;
  if (fileLink.test(value) && (!linksFile || linksFile(value))) return `[${escaped}](<${escaped}>)`;
  const link = inlineCodeLink?.(value);
  // Session names and IDs hold no markdown syntax; the link holds no `<`, `>` or space.
  return link && !/[<>\s]/.test(link) ? `[\`${value}\`](<${link}>)` : undefined;
}

/**
 * `inlineCodeLink` names the in-app link single-token inline code stands for (a session mention),
 * checked after drop and file links so those keep priority. `linksFile` refuses a file link to a
 * path the reader cannot open; without it every path-shaped span links.
 */
export function markdownWithInlineFileLinks(
  markdown: string,
  fileLink: RegExp,
  inlineCodeLink?: (code: string) => string | undefined,
  linksFile?: (code: string) => boolean,
): string {
  if (!markdown.includes('`') && !markdown.includes('farmslot://view/#drops?')) return markdown;

  const refDefs = collectLinkRefDefinitions(markdown);
  const proseRanges = collectProseRanges(markdown);
  if (proseRanges.length === 0) return markdown;

  const edits: MarkdownEdit[] = [];

  for (const range of proseRanges) {
    const state: InlineScanState = {
      unmatchedTicks: new Set<number>(),
      matchingBracket: new Map<number, number>(),
      noCommentClose: false,
      noPiClose: false,
      noCdataClose: false,
      noDeclClose: false,
      noTagCloseBefore: -1,
      noInlineDestBefore: -1,
    };
    buildMatchingBracketMap(markdown, range.start, range.end, state);

    let i = range.start;
    const limit = range.end;

    while (i < limit) {
      const ch = markdown[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '<') {
        const htmlEnd = findHtmlOrAutolinkEnd(markdown, i, limit, state);
        if (htmlEnd !== -1) {
          i = htmlEnd;
          continue;
        }
        i++;
        continue;
      }
      if (ch === '[') {
        const linkEnd = findMarkdownLinkEnd(markdown, i, limit, refDefs, state);
        if (linkEnd !== -1) {
          i = linkEnd;
          continue;
        }
        i++;
        continue;
      }
      if (
        ch === 'f' &&
        (i === 0 || /[\s([{"'“‘]/u.test(markdown[i - 1]!)) &&
        markdown.startsWith('farmslot://view/#drops?drop=', i)
      ) {
        const url = bareDropViewLink(markdown.slice(i, i + 100));
        if (url) {
          edits.push({ start: i, end: i + url.length, content: `<${url}>` });
          i += url.length;
          continue;
        }
      }
      if (ch === '`') {
        let j = i;
        while (j < limit && markdown[j] === '`') j++;
        const tickLen = j - i;
        const codeEnd = findCodeSpanEnd(markdown, i, tickLen, limit, state.unmatchedTicks);
        if (codeEnd === -1) {
          i = j;
          continue;
        }
        const value = normalizeCodeSpanValue(markdown.slice(i + tickLen, codeEnd - tickLen));
        // After `!` a link would become an image.
        const content =
          markdown[i - 1] === '!'
            ? undefined
            : codeSpanLink(value, fileLink, inlineCodeLink, linksFile);
        if (content) edits.push({ start: i, end: codeEnd, content });
        i = codeEnd;
        continue;
      }
      i++;
    }
  }

  return applyMarkdownEdits(markdown, edits);
}
