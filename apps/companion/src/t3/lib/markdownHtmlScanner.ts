// Strict O(N) CommonMark inline HTML tag, comment, declaration, PI, CDATA, and autolink scanner.

import { isAsciiAlphaNum, isAsciiLetter } from './markdownBlockScanner';

export interface HtmlScanMemo {
  noCommentClose: boolean;
  noPiClose: boolean;
  noCdataClose: boolean;
  noDeclClose: boolean;
  noTagCloseBefore: number;
}

const AUTOLINK_URI_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/;
const AUTOLINK_EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/;

function isAttrNameStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95 /* _ */ || code === 58 /* : */;
}

function isAttrNameChar(code: number): boolean {
  return (
    isAsciiAlphaNum(code) ||
    code === 95 /* _ */ ||
    code === 46 /* . */ ||
    code === 58 /* : */ ||
    code === 45 /* - */
  );
}

function isHtmlSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Returns the index right after a valid CommonMark inline HTML tag, comment, declaration,
 * processing instruction, CDATA, or autolink, or -1 if `markdown[start]` is plain `<`.
 * Uses `state` failure memos so repeated unclosed prefixes stay strictly O(N).
 */
export function findHtmlOrAutolinkEnd(
  markdown: string,
  start: number,
  limit: number,
  state: HtmlScanMemo,
): number {
  if (start + 2 >= limit || markdown[start] !== '<') return -1;

  if (markdown.startsWith('<!--', start)) {
    if (state.noCommentClose) return -1;
    const end = markdown.indexOf('-->', start + 4);
    if (end !== -1 && end + 3 <= limit) return end + 3;
    state.noCommentClose = true;
    return -1;
  }
  if (markdown.startsWith('<?', start)) {
    if (state.noPiClose) return -1;
    const end = markdown.indexOf('?>', start + 2);
    if (end !== -1 && end + 2 <= limit) return end + 2;
    state.noPiClose = true;
    return -1;
  }
  if (markdown.startsWith('<![CDATA[', start)) {
    if (state.noCdataClose) return -1;
    const end = markdown.indexOf(']]>', start + 9);
    if (end !== -1 && end + 3 <= limit) return end + 3;
    state.noCdataClose = true;
    return -1;
  }

  const second = markdown.charCodeAt(start + 1);
  // Declaration: <!DOCTYPE ...>
  if (second === 33 /* ! */ && start + 2 < limit && isAsciiLetter(markdown.charCodeAt(start + 2))) {
    if (state.noDeclClose) return -1;
    const end = markdown.indexOf('>', start + 3);
    if (end !== -1 && end < limit) return end + 1;
    state.noDeclClose = true;
    return -1;
  }

  // Closing tag: </tagname>
  if (second === 47 /* / */) {
    let i = start + 2;
    if (i >= limit || !isAsciiLetter(markdown.charCodeAt(i))) return -1;
    while (i < limit && (isAsciiAlphaNum(markdown.charCodeAt(i)) || markdown[i] === '-')) i++;
    while (i < limit && isHtmlSpace(markdown[i]!)) i++;
    return i < limit && markdown[i] === '>' ? i + 1 : -1;
  }

  if (!isAsciiLetter(second)) return -1;
  if (start < state.noTagCloseBefore) return -1;

  // Check autolink (<scheme:...> or <email@host>) quickly without scanning past whitespace.
  let wsOrGt = start + 1;
  while (
    wsOrGt < limit &&
    !isHtmlSpace(markdown[wsOrGt]!) &&
    markdown[wsOrGt] !== '>' &&
    markdown[wsOrGt] !== '<'
  ) {
    wsOrGt++;
  }
  if (wsOrGt < limit && markdown[wsOrGt] === '>') {
    const inside = markdown.slice(start + 1, wsOrGt + 1);
    if (AUTOLINK_URI_RE.test(inside) || AUTOLINK_EMAIL_RE.test(inside)) {
      return wsOrGt + 1;
    }
  }

  // Strict CommonMark open tag: <tagname (ws attrName (ws? = ws? value)?)* ws? /?>
  let i = start + 1;
  while (i < limit && (isAsciiAlphaNum(markdown.charCodeAt(i)) || markdown[i] === '-')) i++;
  while (i < limit) {
    const wsStart = i;
    while (i < limit && isHtmlSpace(markdown[i]!)) i++;
    if (i >= limit) {
      state.noTagCloseBefore = limit;
      return -1;
    }
    if (markdown[i] === '>') return i + 1;
    if (markdown[i] === '/' && i + 1 < limit && markdown[i + 1] === '>') return i + 2;
    if (i === wsStart || !isAttrNameStart(markdown.charCodeAt(i))) return -1;
    while (i < limit && isAttrNameChar(markdown.charCodeAt(i))) i++;

    const afterName = i;
    while (i < limit && isHtmlSpace(markdown[i]!)) i++;
    if (i < limit && markdown[i] === '=') {
      i++;
      while (i < limit && isHtmlSpace(markdown[i]!)) i++;
      if (i >= limit) {
        state.noTagCloseBefore = limit;
        return -1;
      }
      const quote = markdown[i]!;
      if (quote === '"' || quote === "'") {
        const closeQuote = markdown.indexOf(quote, i + 1);
        if (closeQuote === -1 || closeQuote >= limit) {
          state.noTagCloseBefore = limit;
          return -1;
        }
        i = closeQuote + 1;
      } else {
        const valStart = i;
        while (i < limit) {
          const ch = markdown[i]!;
          if (
            isHtmlSpace(ch) ||
            ch === '"' ||
            ch === "'" ||
            ch === '=' ||
            ch === '<' ||
            ch === '>' ||
            ch === '`'
          ) {
            break;
          }
          i++;
        }
        if (i === valStart) return -1;
      }
    } else {
      i = afterName;
    }
  }
  state.noTagCloseBefore = limit;
  return -1;
}
