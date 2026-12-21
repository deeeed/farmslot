// Block-level O(N) markdown scanner that extracts prose ranges while skipping fenced code
// blocks (including inside blockquotes and list items), indented code blocks, CommonMark HTML
// blocks (types 1-6), and link reference definition lines.

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

const HTML_BLOCK_TYPE1_START = /^<(?:pre|script|style|textarea)(?:[\s>]|$)/i;
const HTML_BLOCK_TYPE1_END = /<\/(?:pre|script|style|textarea)>/i;
const HTML_BLOCK_TYPE6_START =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s>]|\/\>|$)/i;

type HtmlBlockType = 1 | 2 | 3 | 4 | 5 | 6;

export function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function isAsciiAlphaNum(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57);
}

function stripBlockquotePrefix(
  markdown: string,
  start: number,
  end: number,
): { depth: number; index: number } {
  let i = start;
  let depth = 0;
  while (i < end) {
    let spaces = 0;
    let j = i;
    while (j < end && markdown[j] === ' ' && spaces < 3) {
      spaces++;
      j++;
    }
    if (j < end && markdown[j] === '>') {
      depth++;
      i = j + 1;
      if (i < end && markdown[i] === ' ') i++;
      continue;
    }
    break;
  }
  return { depth, index: i };
}

function stripExactBlockquoteDepth(
  markdown: string,
  start: number,
  end: number,
  targetDepth: number,
): { matched: boolean; index: number } {
  let i = start;
  for (let d = 0; d < targetDepth; d++) {
    let spaces = 0;
    while (i < end && markdown[i] === ' ' && spaces < 3) {
      spaces++;
      i++;
    }
    if (i >= end || markdown[i] !== '>') return { matched: false, index: i };
    i++;
    if (i < end && markdown[i] === ' ') i++;
  }
  return { matched: true, index: i };
}

function leadingIndent(
  markdown: string,
  start: number,
  end: number,
): { cols: number; index: number } {
  let cols = 0;
  let i = start;
  while (i < end) {
    const ch = markdown[i];
    if (ch === ' ') {
      cols += 1;
      i++;
    } else if (ch === '\t') {
      cols += 4 - (cols % 4);
      i++;
    } else {
      break;
    }
  }
  return { cols, index: i };
}

function matchOpeningFence(
  markdown: string,
  start: number,
  end: number,
  maxIndent: number,
): { char: '`' | '~'; length: number } | null {
  const { cols, index } = leadingIndent(markdown, start, end);
  if (cols > maxIndent || index >= end) return null;
  const ch = markdown[index];
  if (ch !== '`' && ch !== '~') return null;
  let j = index;
  while (j < end && markdown[j] === ch) j++;
  const length = j - index;
  if (length < 3) return null;
  if (ch === '`') {
    for (let k = j; k < end; k++) {
      if (markdown[k] === '`') return null;
    }
  }
  return { char: ch, length };
}

function isClosingFence(
  markdown: string,
  start: number,
  end: number,
  char: '`' | '~',
  minLength: number,
  maxIndent: number,
): boolean {
  const { cols, index } = leadingIndent(markdown, start, end);
  if (cols > maxIndent || index >= end || markdown[index] !== char) return false;
  let j = index;
  while (j < end && markdown[j] === char) j++;
  if (j - index < minLength) return false;
  while (j < end) {
    if (markdown[j] !== ' ' && markdown[j] !== '\t') return false;
    j++;
  }
  return true;
}

/**
 * Parses a CommonMark list item marker (`- `, `* `, `+ `, `1. `, `10) `) at up to `maxIndent`,
 * returning its marker indent column and content column (or null if not a list item).
 */
function matchListItem(
  markdown: string,
  start: number,
  end: number,
  maxIndent: number,
): { markerCol: number; contentCol: number; afterMarkerIndex: number } | null {
  const { cols, index } = leadingIndent(markdown, start, end);
  if (cols > maxIndent || index >= end) return null;
  const ch = markdown[index]!;
  let markerEnd = -1;
  if (ch === '-' || ch === '+' || ch === '*') {
    markerEnd = index + 1;
  } else if (ch >= '0' && ch <= '9') {
    let j = index;
    while (j < end && j - index < 9 && markdown[j]! >= '0' && markdown[j]! <= '9') j++;
    if (j < end && (markdown[j] === '.' || markdown[j] === ')')) {
      markerEnd = j + 1;
    }
  }
  if (markerEnd === -1) return null;
  if (markerEnd < end && markdown[markerEnd] !== ' ' && markdown[markerEnd] !== '\t') {
    return null;
  }
  const markerWidth = markerEnd - index;
  let wsCols = 0;
  let k = markerEnd;
  while (k < end && (markdown[k] === ' ' || markdown[k] === '\t')) {
    wsCols += markdown[k] === '\t' ? 4 - ((cols + markerWidth + wsCols) % 4) : 1;
    k++;
  }
  // Empty list item or >= 5 spaces after marker defaults to markerWidth + 1 per CommonMark.
  const padding = k === end || wsCols >= 5 ? 1 : Math.max(1, wsCols);
  return { markerCol: cols, contentCol: cols + markerWidth + padding, afterMarkerIndex: k };
}

function isLinkRefDefLine(markdown: string, start: number, end: number): boolean {
  const { cols, index } = leadingIndent(markdown, start, end);
  if (cols > 3 || index >= end || markdown[index] !== '[') return false;
  let j = index + 1;
  while (j < end) {
    const ch = markdown[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '[') return false;
    if (ch === ']') break;
    j++;
  }
  if (j >= end || j === index + 1 || j + 1 >= end || markdown[j + 1] !== ':') return false;
  let k = j + 2;
  while (k < end && (markdown[k] === ' ' || markdown[k] === '\t')) k++;
  return k < end;
}

function detectHtmlBlockStart(line: string): HtmlBlockType | null {
  if (!line.startsWith('<')) return null;
  if (HTML_BLOCK_TYPE1_START.test(line)) return 1;
  if (line.startsWith('<!--')) return 2;
  if (line.startsWith('<?')) return 3;
  if (line.startsWith('<![CDATA[')) return 5;
  if (line.length >= 3 && line[1] === '!' && isAsciiLetter(line.charCodeAt(2))) return 4;
  if (HTML_BLOCK_TYPE6_START.test(line)) return 6;
  return null;
}

function htmlBlockEndsOnLine(type: HtmlBlockType, line: string): boolean {
  switch (type) {
    case 1:
      return HTML_BLOCK_TYPE1_END.test(line);
    case 2:
      return line.includes('-->');
    case 3:
      return line.includes('?>');
    case 4:
      return line.includes('>');
    case 5:
      return line.includes(']]>');
    case 6:
      return false; // Type 6 terminates only at a blank line.
  }
}

interface FenceState {
  char: '`' | '~';
  length: number;
  quoteDepth: number;
  maxIndent: number;
  minListIndent: number;
}

/**
 * A fenced code block starting on the same line as a list marker (`- ```ts`), also inside a
 * blockquote the item opens (`- > ~~~`), whose lines then carry that quote.
 */
function listItemFence(
  markdown: string,
  listItem: NonNullable<ReturnType<typeof matchListItem>>,
  lineContentEnd: number,
  quoteDepth: number,
): FenceState | null {
  const nested = stripBlockquotePrefix(markdown, listItem.afterMarkerIndex, lineContentEnd);
  const inlineFence = matchOpeningFence(markdown, nested.index, lineContentEnd, 3);
  if (!inlineFence) return null;
  const inList = nested.depth === 0;
  return {
    char: inlineFence.char,
    length: inlineFence.length,
    quoteDepth: quoteDepth + nested.depth,
    maxIndent: inList ? listItem.contentCol + 3 : 3,
    minListIndent: inList ? listItem.contentCol : 0,
  };
}

export function collectProseRanges(markdown: string): TextRange[] {
  const ranges: TextRange[] = [];
  let fence: FenceState | null = null;
  let htmlBlock: { type: HtmlBlockType; quoteDepth: number } | null = null;
  let prevLineBlank = true;
  let inIndentedCode = false;
  // Stack of active list item content indents so fences nested inside list items (e.g. `10. `)
  // are recognized accurately without being misclassified as prose or indented code.
  const listIndents: number[] = [];
  let currentStart = -1;
  let currentEnd = -1;

  const flushRange = () => {
    if (currentStart !== -1 && currentEnd > currentStart) {
      ranges.push({ start: currentStart, end: currentEnd });
    }
    currentStart = -1;
    currentEnd = -1;
  };

  let pos = 0;
  const len = markdown.length;
  while (pos < len) {
    const lineStart = pos;
    const nl = markdown.indexOf('\n', pos);
    const lineContentEnd =
      nl === -1 ? len : nl > lineStart && markdown[nl - 1] === '\r' ? nl - 1 : nl;
    const nextPos = nl === -1 ? len : nl + 1;
    pos = nextPos;

    if (fence) {
      const stripped = stripExactBlockquoteDepth(
        markdown,
        lineStart,
        lineContentEnd,
        fence.quoteDepth,
      );
      if (!stripped.matched) {
        fence = null;
      } else {
        const fenceLineIndent = leadingIndent(markdown, stripped.index, lineContentEnd);
        if (
          fence.minListIndent > 0 &&
          fenceLineIndent.index < lineContentEnd &&
          fenceLineIndent.cols < fence.minListIndent
        ) {
          // A non-blank line dedented past the enclosing list item ends both the item and its fence.
          fence = null;
        } else {
          if (
            isClosingFence(
              markdown,
              stripped.index,
              lineContentEnd,
              fence.char,
              fence.length,
              fence.maxIndent,
            )
          ) {
            fence = null;
          }
          continue;
        }
      }
    }

    if (htmlBlock) {
      const stripped = stripExactBlockquoteDepth(
        markdown,
        lineStart,
        lineContentEnd,
        htmlBlock.quoteDepth,
      );
      if (!stripped.matched) {
        htmlBlock = null;
      } else {
        const { index: firstHtmlNonWs } = leadingIndent(markdown, stripped.index, lineContentEnd);
        if (firstHtmlNonWs === lineContentEnd) {
          if (htmlBlock.type === 6) {
            htmlBlock = null;
            prevLineBlank = true;
          }
          continue;
        }
        const rawHtmlLine = markdown.slice(stripped.index, lineContentEnd);
        if (htmlBlockEndsOnLine(htmlBlock.type, rawHtmlLine)) {
          htmlBlock = null;
        }
        prevLineBlank = false;
        continue;
      }
    }

    const { depth: quoteDepth, index: afterQuote } = stripBlockquotePrefix(
      markdown,
      lineStart,
      lineContentEnd,
    );
    const { cols, index: firstNonWs } = leadingIndent(markdown, afterQuote, lineContentEnd);
    const isBlank = firstNonWs === lineContentEnd;

    if (isBlank) {
      flushRange();
      prevLineBlank = true;
      continue;
    }

    // Pop any list nesting levels deeper than this non-blank line's indentation after a blank line.
    if (prevLineBlank) {
      while (listIndents.length > 0 && cols < listIndents[listIndents.length - 1]!) {
        listIndents.pop();
      }
    }

    const currentListIndent = listIndents.length > 0 ? listIndents[listIndents.length - 1]! : 0;
    const maxFenceIndent = currentListIndent + 3;

    const openingFence = matchOpeningFence(markdown, afterQuote, lineContentEnd, maxFenceIndent);
    if (openingFence) {
      flushRange();
      // A fence cannot be a lazy list continuation: drop any list levels deeper than the fence.
      while (listIndents.length > 0 && cols < listIndents[listIndents.length - 1]!) {
        listIndents.pop();
      }
      const fenceListIndent = listIndents.length > 0 ? listIndents[listIndents.length - 1]! : 0;
      fence = {
        char: openingFence.char,
        length: openingFence.length,
        quoteDepth,
        maxIndent: fenceListIndent + 3,
        minListIndent: fenceListIndent,
      };
      prevLineBlank = false;
      inIndentedCode = false;
      continue;
    }

    // Check CommonMark HTML blocks (types 1-6) at up to currentListIndent + 3 spaces.
    if (cols <= maxFenceIndent && markdown[firstNonWs] === '<') {
      const htmlLine = markdown.slice(firstNonWs, lineContentEnd);
      const htmlType = detectHtmlBlockStart(htmlLine);
      if (htmlType !== null) {
        flushRange();
        if (!htmlBlockEndsOnLine(htmlType, htmlLine)) {
          htmlBlock = { type: htmlType, quoteDepth };
        }
        prevLineBlank = false;
        inIndentedCode = false;
        continue;
      }
    }

    // Check for list item start (including nested list items and `10. ` items).
    const listItem = matchListItem(markdown, afterQuote, lineContentEnd, maxFenceIndent);
    if (listItem) {
      while (listIndents.length > 0 && listItem.markerCol < listIndents[listIndents.length - 1]!) {
        listIndents.pop();
      }
      listIndents.push(listItem.contentCol);
      inIndentedCode = false;
      prevLineBlank = false;

      const inlineFence = listItemFence(markdown, listItem, lineContentEnd, quoteDepth);
      if (inlineFence) {
        flushRange();
        fence = inlineFence;
        continue;
      }
    } else if ((prevLineBlank || inIndentedCode) && cols >= currentListIndent + 4) {
      flushRange();
      inIndentedCode = true;
      prevLineBlank = false;
      continue;
    } else {
      inIndentedCode = false;
      prevLineBlank = false;
    }

    if (quoteDepth === 0 && isLinkRefDefLine(markdown, afterQuote, lineContentEnd)) {
      flushRange();
      continue;
    }

    if (currentStart === -1) currentStart = lineStart;
    currentEnd = nextPos;
  }
  flushRange();
  return ranges;
}
