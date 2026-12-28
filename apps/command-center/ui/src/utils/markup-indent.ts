// A small indenter for HTML and XML shown as text. It only moves whitespace between elements: an
// element that holds text, and every comment, CDATA section, script, style and `pre`, is copied as
// written. Markup it cannot pair up is refused rather than guessed at.
export type MarkupLanguage = 'html' | 'xml';

interface MarkupNode {
  start: number;
  /** End of the opening tag, or of the whole node when it has no children. */
  openEnd: number;
  closeStart: number;
  end: number;
  name: string;
  children: MarkupNode[];
  /** Copied as written, whitespace included. */
  verbatim: boolean;
}

const MAX_DEPTH = 500;
const VOID_ELEMENTS = new Set(
  'area base br col embed hr img input link meta param source track wbr'.split(' '),
);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);
// Attributes start at a blank or `/`, so a long unfinished name is given up on in one pass.
const TAG = /<(\/?)([A-Za-z_][^\s/>]*)((?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?)>/y;
/** Anything but the whitespace both languages indent with; a non-breaking space is text. */
const TEXT = /[^ \t\r\n\f]/;

function endAfter(text: string, marker: string, from: number): number {
  const at = text.indexOf(marker, from);
  return at < 0 ? -1 : at + marker.length;
}

/** End of a doctype, whose internal subset can hold `>`. */
function doctypeEnd(text: string, from: number): number {
  const close = text.indexOf('>', from);
  if (close < 0) return -1;
  if (!text.slice(from, close).includes('[')) return close + 1;
  const subsetEnd = text.indexOf(']', from);
  return subsetEnd < 0 ? -1 : endAfter(text, '>', subsetEnd);
}

/** End of the comment, CDATA section, processing instruction or doctype at `at`; -1 if unclosed. */
function declarationEnd(text: string, at: number): number {
  if (text.startsWith('<!--', at)) return endAfter(text, '-->', at + 4);
  if (text.startsWith('<![CDATA[', at)) return endAfter(text, ']]>', at + 9);
  if (text.startsWith('<?', at)) return endAfter(text, '?>', at);
  return doctypeEnd(text, at);
}

const leaf = (start: number, end: number): MarkupNode => ({
  start,
  openEnd: end,
  closeStart: end,
  end,
  name: '',
  children: [],
  verbatim: true,
});

class MarkupParser {
  private readonly root: MarkupNode = { ...leaf(0, 0), verbatim: false };
  private readonly stack: MarkupNode[] = [this.root];
  private at = 0;

  constructor(
    private readonly text: string,
    private readonly language: MarkupLanguage,
  ) {}

  private get parent(): MarkupNode {
    return this.stack[this.stack.length - 1]!;
  }

  /** The top-level nodes, or undefined for markup whose tags do not pair up. */
  parse(): MarkupNode[] | undefined {
    const { text } = this;
    while (this.at < text.length) {
      const next = text.indexOf('<', this.at);
      const textEnd = next < 0 ? text.length : next;
      if (textEnd > this.at && !this.addText(textEnd)) return undefined;
      if (next < 0) break;
      const read = /[!?]/.test(text[next + 1] ?? '') ? this.readDeclaration() : this.readTag();
      if (!read) return undefined;
    }
    return this.stack.length === 1 ? this.root.children : undefined;
  }

  /** Text makes its element verbatim; outside every element there is none to keep it in. */
  private addText(end: number): boolean {
    const blank = !TEXT.test(this.text.slice(this.at, end));
    this.at = end;
    if (blank) return true;
    this.parent.verbatim = true;
    return this.stack.length > 1;
  }

  private readDeclaration(): boolean {
    const end = declarationEnd(this.text, this.at);
    if (end < 0) return false;
    // CDATA is text, so whitespace around it is too.
    if (this.text.startsWith('<![CDATA[', this.at)) this.parent.verbatim = true;
    this.parent.children.push(leaf(this.at, end));
    this.at = end;
    return true;
  }

  private readTag(): boolean {
    TAG.lastIndex = this.at;
    const match = TAG.exec(this.text);
    // A bare `<` is not valid in either language's text; leave such a document alone.
    if (!match) return false;
    const [tag, slash, written = '', attributes = ''] = match;
    const html = this.language === 'html';
    const name = html ? written.toLowerCase() : written;
    const start = this.at;
    this.at += tag.length;
    if (slash) return this.closeElement(name, start);
    const node: MarkupNode = { ...leaf(start, this.at), name, verbatim: false };
    this.parent.children.push(node);
    if (attributes.endsWith('/') || (html && VOID_ELEMENTS.has(name))) {
      node.verbatim = true;
      return true;
    }
    if (html && RAW_TEXT_ELEMENTS.has(name)) return this.readRawText(node);
    node.verbatim =
      (html && name === 'pre') || /\sxml:space\s*=\s*["']preserve["']/.test(attributes);
    this.stack.push(node);
    return this.stack.length <= MAX_DEPTH;
  }

  private closeElement(name: string, start: number): boolean {
    if (this.stack.length === 1 || this.parent.name !== name) return false;
    const node = this.stack.pop()!;
    node.closeStart = start;
    node.end = this.at;
    return true;
  }

  private readRawText(node: MarkupNode): boolean {
    const close = new RegExp(`</${node.name}\\s*>`, 'gi');
    close.lastIndex = this.at;
    const match = close.exec(this.text);
    if (!match) return false;
    this.at = match.index + match[0].length;
    node.closeStart = match.index;
    node.end = this.at;
    node.verbatim = true;
    return true;
  }
}

/** `text` with each element on its own indented line; undefined when it cannot be laid out. */
export function indentMarkup(
  text: string,
  language: MarkupLanguage,
  maxChars: number,
): string | undefined {
  const nodes = new MarkupParser(text, language).parse();
  if (!nodes?.length) return undefined;
  const lines: string[] = [];
  let size = 0;
  const add = (depth: number, start: number, end: number) => {
    size += depth * 2 + end - start + 1;
    if (size <= maxChars) lines.push('  '.repeat(depth) + text.slice(start, end));
  };
  const write = (node: MarkupNode, depth: number): void => {
    if (node.verbatim || !node.children.length) return add(depth, node.start, node.end);
    add(depth, node.start, node.openEnd);
    for (const child of node.children) write(child, depth + 1);
    add(depth, node.closeStart, node.end);
  };
  for (const node of nodes) write(node, 0);
  return size > maxChars ? undefined : lines.join('\n');
}
