// external/section-items.ts — the lines of a Markdown section read as list items.

export interface Heading {
  index: number;
  level: number;
  title: string;
}

// Which lines sit inside a fenced code block (fence lines included): their `#`
// and list markers are code, not structure.
// CommonMark fences: an opener is 3+ backticks (info string without a backtick)
// or 3+ tildes, indented at most 3 spaces; the closer is the same character, at
// least as long, with nothing after it. `` ```yarn start``` `` is inline code, not a fence.
export function fencedLines(lines: string[]): boolean[] {
  let fence: { char: string; length: number } | null = null;
  return lines.map((line) => {
    if (fence) {
      const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      return true;
    }
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], length: open[1].length };
      return true;
    }
    return false;
  });
}

// A heading line: Markdown `#` headings, or a line that is only bold text
// (`**Acceptance criteria**`, how many editors fake a heading).
export function headingAt(line: string, index: number): Heading | null {
  const atx = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
  if (atx) return { index, level: atx[1].length, title: atx[2] };
  const bold = line.match(/^\s{0,3}\*\*(.+?)\*\*\s*:?\s*$/);
  if (bold) return { index, level: 7, title: bold[1] };
  return null;
}

// An item that is only a heading (`- ### Finish`) structures the list. A single `#` is left
// alone: `- # of retries is 3` is a criterion.
const ITEM_HEADING = /^#{2,6}\s+/;
export const ITEM_MARKER = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:(?:\[[ xX]\]|\((?:done|todo)\))\s+)?/;

/**
 * A section body as items. With a list: one item per list entry at the list's
 * own indentation, keeping nested entries, continuation lines and code blocks
 * with their item, markers stripped. Without one: one item per line, a code
 * block staying whole. A subheading inside the section is not an item; it
 * prefixes the items under it ("Mobile: …"). `clean` rewrites an item's text
 * before that prefix is added; an item left empty is dropped.
 */
export function sectionItems(
  section: string,
  clean: (text: string) => string = (text) => text,
): string[] {
  const lines = section.split('\n');
  const fenced = fencedLines(lines);
  const markers = lines
    .map((line, index) => (fenced[index] ? null : line.match(ITEM_MARKER)))
    .filter((match): match is RegExpMatchArray => match !== null);
  const rootIndent = markers.length > 0 ? Math.min(...markers.map((m) => m[1].length)) : -1;
  const items: { prefix: string; lines: string[] }[] = [];
  let current: string[] | null = null;
  let currentIsCode = false;
  let group = '';
  const start = (text: string, isCode = false) => {
    current = [text];
    currentIsCode = isCode;
    items.push({ prefix: group && !isCode ? `${group}: ` : '', lines: current });
    return current;
  };
  const opensList = (index: number): boolean => {
    // The label itself sits at the list's root: an indented bold line continues an item.
    if ((lines[index].match(/^\s*/)?.[0].length ?? 0) > Math.max(rootIndent, 0)) return false;
    const next = lines.findIndex((line, i) => i > index && line.trim() !== '');
    const marker = next >= 0 && !fenced[next] ? lines[next].match(ITEM_MARKER) : null;
    return marker !== null && marker[1].length <= rootIndent;
  };
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const inCode = fenced[index];
    // A `#` subheading groups the items under it. A bold-only line does too when a
    // list starts right after it (`**Mobile**` / `- m1`); otherwise it is a criterion.
    const heading =
      inCode || !(/^\s{0,3}#/.test(line) || opensList(index)) ? null : headingAt(line, index);
    if (heading) {
      group = clean(heading.title.replace(/[*_`]/g, '').replace(/:\s*$/, '').trim());
      current = null;
      return;
    }
    if (rootIndent >= 0) {
      const marker = inCode ? null : line.match(ITEM_MARKER);
      if (marker && marker[1].length <= rootIndent) start(line.replace(ITEM_MARKER, '').trim());
      // Deeper entries, indented continuation and code stay with the open item.
      else if (current && (inCode || marker || /^\s/.test(line))) current.push(line.trim());
      else start(line.trim(), inCode);
      return;
    }
    // No list: one item per line, a code block kept whole.
    if (inCode && current && currentIsCode) current.push(line.trim());
    else start(line.trim(), inCode);
  });
  return items.flatMap(({ prefix, lines: [first, ...rest] }) => {
    if (ITEM_HEADING.test(first) && rest.length === 0) return [];
    const text = clean([first.replace(ITEM_HEADING, ''), ...rest].join('\n'));
    return text ? [prefix + text] : [];
  });
}
