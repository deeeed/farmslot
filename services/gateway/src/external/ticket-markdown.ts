// external/ticket-markdown.ts — ticket bodies as Markdown, and their named sections.
// Jira REST v3 returns descriptions as ADF (Atlassian Document Format); a string
// body is treated as Jira wiki markup (REST v2). Both become Markdown that
// keeps paragraphs, headings, lists, code and tables, so TASK.md shows the
// ticket as written and sections such as "Acceptance criteria" can be found by
// heading whatever format the ticket was authored in.

import { codeLines, stripCriterionLabel } from '../backlog/spec.js';

import {
  fencedLines,
  type Heading,
  headingAt,
  ITEM_MARKER,
  sectionItems,
} from './section-items.js';

export interface AdfToMarkdownOptions {
  /** Added to every heading level (capped at 6), so ticket headings nest under the host document's. */
  headingOffset?: number;
}

/** One ADF node as Jira returns it; only the fields the conversion reads. */
interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: unknown;
  marks?: unknown;
}

/** ADF document (or a wiki/plain string) → Markdown. */
export function ticketBodyToMarkdown(body: unknown, opts: AdfToMarkdownOptions = {}): string {
  if (!body) return '';
  if (typeof body === 'string') return wikiToMarkdown(body, opts);
  const root = asNode(body);
  return tidy(blocks(Array.isArray(root.content) ? asNodes(root.content) : [root], opts));
}

/** ADF → one line of text (comments are rendered as single bullets). */
export function adfToInlineText(body: unknown): string {
  return ticketBodyToMarkdown(body)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

function asNode(value: unknown): AdfNode {
  return value !== null && typeof value === 'object' ? (value as AdfNode) : {};
}

function asNodes(value: unknown): AdfNode[] {
  return Array.isArray(value) ? value.map(asNode) : [];
}

// An attribute as text ('' when absent or not a string/number).
function attr(node: AdfNode, key: string): string {
  const value = node.attrs?.[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function tidy(markdown: string): string {
  // Jira can mark criterion labels as issue links before the ticket is read.
  // They are ledger identities, while real ticket links must remain intact.
  return markdown
    .replace(/\[(AC-\d+)\]\(https?:\/\/[^/\s)]+\/browse\/\1(?:[?#][^\s)]*)?\)/gi, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function blocks(nodes: AdfNode[], opts: AdfToMarkdownOptions): string {
  return nodes
    .map((node) => block(node, opts))
    .filter((text) => text !== '')
    .join('\n\n');
}

function block(node: AdfNode, opts: AdfToMarkdownOptions): string {
  const content = asNodes(node.content);
  switch (node.type) {
    case 'paragraph':
      // Leading spaces would make Markdown read the line as code (4+) or a list continuation.
      return inline(content)
        .split('\n')
        .map((line) => line.trimStart())
        .join('\n');
    case 'heading': {
      const level = Math.min(
        6,
        Math.max(1, Number(attr(node, 'level')) || 1) + (opts.headingOffset ?? 0),
      );
      const text = inline(content).replace(/\n/g, ' ').trim();
      return text ? `${'#'.repeat(level)} ${text}` : '';
    }
    case 'bulletList':
      return list(content, () => '- ', opts);
    case 'orderedList': {
      const start = Number(attr(node, 'order')) || 1;
      return list(content, (index) => `${start + index}. `, opts);
    }
    case 'decisionList':
      return list(content, () => '- ', opts);
    case 'taskList':
      return list(
        content,
        // Not `- [ ]`: a live box in the description could be read as a checklist step.
        (_index, item) => (attr(item, 'state') === 'DONE' ? '- (done) ' : '- (todo) '),
        opts,
      );
    case 'codeBlock': {
      const code = content.map((child) => child.text ?? '').join('');
      return `\`\`\`${attr(node, 'language')}\n${code}\n\`\`\``;
    }
    case 'blockquote':
    case 'panel':
      return blocks(content, opts)
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
    case 'rule':
      return '---';
    case 'table':
      return table(content);
    case 'expand':
    case 'nestedExpand': {
      const title = attr(node, 'title');
      return [title ? `**${title}**` : '', blocks(content, opts)].filter(Boolean).join('\n\n');
    }
    case 'blockCard':
    case 'embedCard':
      return attr(node, 'url');
    case 'mediaSingle':
    case 'mediaGroup':
      // The media itself is an attachment; a caption is text the author wrote.
      return content
        .filter((child) => child.type === 'caption')
        .map((child) => inline(asNodes(child.content)))
        .filter(Boolean)
        .join('\n\n');
    case 'media':
      return '';
    default:
      // Unknown containers keep their text; unknown inline nodes are rendered as inline.
      // A container whose children have their own content (layoutSection/layoutColumn
      // and the like) holds blocks, not one text run.
      if (content.length > 0)
        return content.some(isContainer) ? blocks(content, opts) : inline(content);
      return inline([node]);
  }
}

const BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'taskList',
  'decisionList',
  'codeBlock',
  'blockquote',
  'panel',
  'rule',
  'table',
  'expand',
  'nestedExpand',
  'blockCard',
  'embedCard',
  'mediaSingle',
  'mediaGroup',
]);

function isBlock(node: AdfNode): boolean {
  return BLOCK_TYPES.has(node.type ?? '');
}

// A block, or any non-text node with children of its own.
function isContainer(node: AdfNode): boolean {
  return isBlock(node) || (node.type !== 'text' && Array.isArray(node.content));
}

// One list: each item's first line carries the marker, every other line of the
// item (later paragraphs, nested lists) is indented under it.
function list(
  items: AdfNode[],
  marker: (index: number, item: AdfNode) => string,
  opts: AdfToMarkdownOptions,
): string {
  const out: string[] = [];
  let indent = '';
  let index = 0;
  for (const item of items) {
    if (/List$/.test(item.type ?? '')) {
      // A list nested directly in a list (ADF nests task lists this way) goes under the previous item.
      out.push(
        block(item, opts)
          .split('\n')
          .map((line) => (line ? indent + line : ''))
          .join('\n'),
      );
      continue;
    }
    const prefix = marker(index, item);
    index += 1;
    const content = asNodes(item.content);
    // taskItem and decisionItem hold inline content directly.
    const body = content.some(isBlock) ? itemBlocks(content, opts) : inline(content);
    const [first = '', ...rest] = body.split('\n');
    // Continuation sits at the content column of the list marker (`- ` or `N. `), not
    // after the whole prefix: `- (todo) ` is 9 wide and 9 spaces would read as code.
    indent = ' '.repeat((prefix.match(/^(?:-|\d+\.) /)?.[0] ?? prefix).length);
    out.push([prefix + first, ...rest.map((line) => (line ? indent + line : ''))].join('\n'));
  }
  return out.join('\n');
}

// A list item's blocks: a nested list follows its paragraph directly (a tight
// list); other blocks inside the item keep a blank line between them.
function itemBlocks(nodes: AdfNode[], opts: AdfToMarkdownOptions): string {
  let out = '';
  for (const node of nodes) {
    const text = block(node, opts);
    if (text === '') continue;
    const nested = /List$/.test(node.type ?? '');
    out = out === '' ? text : `${out}${nested ? '\n' : '\n\n'}${text}`;
  }
  return out;
}

function table(rows: AdfNode[]): string {
  const cells = rows.map((row) =>
    asNodes(row.content).map((cell) =>
      blocks(asNodes(cell.content), {}).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim(),
    ),
  );
  if (cells.length === 0) return '';
  const width = Math.max(...cells.map((row) => row.length));
  const line = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
  const [head, ...body] = cells;
  return [
    line(head),
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...body.map(line),
  ].join('\n');
}

function inline(nodes: AdfNode[]): string {
  return nodes.map(inlineNode).join('');
}

function inlineNode(node: AdfNode): string {
  switch (node.type) {
    case 'text':
      return marked(node.text ?? '', asNodes(node.marks));
    case 'hardBreak':
      return '\n';
    case 'inlineCard':
    case 'blockCard':
      return attr(node, 'url');
    case 'mention': {
      const text = attr(node, 'text') || attr(node, 'displayName') || attr(node, 'id');
      return text ? `@${text.replace(/^@/, '')}` : '';
    }
    case 'emoji':
      return attr(node, 'shortName') || attr(node, 'text');
    case 'status':
      return attr(node, 'text') ? `[${attr(node, 'text')}]` : '';
    case 'date': {
      const ts = Number(attr(node, 'timestamp'));
      return attr(node, 'timestamp') && Number.isFinite(ts)
        ? new Date(ts).toISOString().slice(0, 10)
        : '';
    }
    default:
      return inline(asNodes(node.content));
  }
}

function marked(text: string, marks: AdfNode[]): string {
  if (!text) return '';
  let out = text;
  const types = new Set(marks.map((mark) => mark.type));
  if (types.has('code')) out = `\`${out}\``;
  else {
    if (types.has('strong')) out = `**${out}**`;
    if (types.has('em')) out = `*${out}*`;
    if (types.has('strike')) out = `~~${out}~~`;
  }
  const linkMark = marks.find((mark) => mark.type === 'link');
  const link = linkMark ? attr(linkMark, 'href') : '';
  return link && link !== text ? `[${out}](${link})` : out;
}

/** Jira wiki markup → Markdown: headings, lists, code, quotes, links and tables. */
export function wikiToMarkdown(text: string, opts: AdfToMarkdownOptions = {}): string {
  const out: string[] = [];
  let inCode = false;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const codeFence = raw.match(/^\s*\{(?:code|noformat)(?::([^}|]*))?[^}]*\}\s*$/);
    if (codeFence) {
      out.push(inCode ? '```' : `\`\`\`${(codeFence[1] ?? '').trim()}`);
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push(raw);
      continue;
    }
    const heading = raw.match(/^\s*h([1-6])\.\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, Number(heading[1]) + (opts.headingOffset ?? 0));
      out.push(`${'#'.repeat(level)} ${wikiInline(heading[2].trim())}`);
      continue;
    }
    const item = raw.match(/^\s*([#*-]+)\s+(.*)$/);
    if (item && /^(#+|\*+|-)$/.test(item[1])) {
      const depth = item[1].length - 1;
      const marker = item[1].startsWith('#') ? '1. ' : '- ';
      out.push(`${'   '.repeat(depth)}${marker}${wikiInline(item[2])}`);
      continue;
    }
    const quote = raw.match(/^\s*bq\.\s+(.*)$/);
    if (quote) {
      out.push(`> ${wikiInline(quote[1])}`);
      continue;
    }
    if (/^\s*\|\|/.test(raw)) {
      const cells = raw
        .trim()
        .replace(/^\|\||\|\|$/g, '')
        .split('||');
      out.push(`| ${cells.map((cell) => wikiInline(cell.trim())).join(' | ')} |`);
      out.push(`| ${cells.map(() => '---').join(' | ')} |`);
      continue;
    }
    out.push(raw.trim().startsWith('|') ? raw.trim() : wikiInline(raw));
  }
  if (inCode) out.push('```');
  return tidy(renumberLists(out).join('\n'));
}

// Wiki ordered items all come out as "1."; number each run of siblings.
function renumberLists(lines: string[]): string[] {
  const counters = new Map<number, number>();
  return lines.map((line) => {
    const match = line.match(/^( *)1\. (.*)$/);
    if (!match) {
      if (!/^ *- /.test(line)) counters.clear();
      return line;
    }
    const depth = match[1].length;
    for (const key of [...counters.keys()]) if (key > depth) counters.delete(key);
    const next = (counters.get(depth) ?? 0) + 1;
    counters.set(depth, next);
    return `${match[1]}${next}. ${match[2]}`;
  });
}

function wikiInline(text: string): string {
  return text
    .replace(/\{\{([^}]+)\}\}/g, '`$1`')
    .replace(/\[([^|\]]+)\|([^\]]+)\]/g, '[$1]($2)')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,:;!?]|$)/g, '$1**$2**')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,:;!?]|$)/g, '$1*$2*');
}

// A short unindented line ending in a colon, e.g. "Steps to reproduce:".
function isLabel(line: string): boolean {
  return /^[A-Za-z][^:]{0,60}:\s*$/.test(line);
}

// "✅ Acceptance Criteria (AC):" → "acceptance criteria".
function normalizeTitle(title: string): string {
  return title
    .replace(/[*_`]/g, '')
    .replace(/:[a-z0-9_+-]+:/gi, '')
    .replace(/\([^)]*\)\s*:?\s*$/, '')
    .replace(/^[^A-Za-z]+/, '')
    .replace(/[:.\s]+$/, '')
    .trim()
    .toLowerCase();
}

interface MarkdownSection {
  body: string;
  start: number;
  end: number;
}

/**
 * The first body for each section name in `names` (case-, emoji-
 * and punctuation-insensitive; a trailing parenthetical is ignored), up to the
 * next heading of the same or a higher level. Also accepts a plain
 * `Acceptance criteria:` line when the ticket has no headings. Lines inside
 * fenced code never start or end a section.
 */
function matchingSections(markdown: string, names: string[]): Map<string, MarkdownSection> {
  const lines = markdown.split('\n');
  const fenced = fencedLines(lines);
  const wanted = names.map((name) => name.toLowerCase());
  const headings = lines
    .map((line, index) => (fenced[index] ? null : headingAt(line, index)))
    .filter((heading): heading is Heading => heading !== null);
  const sections = new Map<string, MarkdownSection>();
  for (const name of wanted) {
    const start = headings.find((heading) => normalizeTitle(heading.title) === name);
    if (start) {
      const end = headings.find(
        (heading) => heading.index > start.index && heading.level <= start.level,
      );
      const endIndex = end?.index ?? lines.length;
      sections.set(name, {
        body: trimBlankLines(lines.slice(start.index + 1, endIndex)),
        start: start.index,
        end: endIndex,
      });
      continue;
    }
    // No heading: a line that is just the label, e.g. "Acceptance criteria:".
    const label = lines.findIndex(
      (line, index) =>
        !fenced[index] &&
        !ITEM_MARKER.test(line) &&
        /:\s*$/.test(line) &&
        normalizeTitle(line) === name,
    );
    if (label >= 0) {
      const next = lines.findIndex(
        (line, index) =>
          index > label && !fenced[index] && (headingAt(line, index) !== null || isLabel(line)),
      );
      const endIndex = next >= 0 ? next : lines.length;
      sections.set(name, {
        body: trimBlankLines(lines.slice(label + 1, endIndex)),
        start: label,
        end: endIndex,
      });
    }
  }
  return sections;
}

/** The existing string-only API preserves absent-section behavior for callers. */
export function extractSection(markdown: string, names: string[]): string {
  return matchingSections(markdown, names).values().next().value?.body ?? '';
}

// Drop blank lines at both ends but keep indentation: an indented list stays indented.
function trimBlankLines(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end).join('\n');
}

const AC_NUMBER_LINE = /^\s{0,3}AC-?\d/i;
// `AC-1 - AC-3 are covered` names a range; `AC-2 - AC-3 error text is announced` is a criterion.
const AC_RANGE =
  /^\s*AC-?(\d+)\s+[-–—]\s+AC-?(\d+)(?:\s+(?:all|are|both|have|were)\b|\s*[.,;:]?\s*$)/i;

/** The text of a criterion authored as its own `AC-1: …` line, or '' for any other line. */
function labeledCriterion(line: string): string {
  if (!AC_NUMBER_LINE.test(line)) return '';
  const range = AC_RANGE.exec(line);
  if (range && Number(range[1]) < Number(range[2])) return '';
  const text = line.trim();
  const criterion = stripCriterionLabel(text);
  return criterion === text ? '' : criterion;
}

const AUTHORED_CRITERIA_SECTIONS = ['acceptance criteria', 'added acceptance criteria'];
const CRITERIA_SECTIONS = [
  ...AUTHORED_CRITERIA_SECTIONS,
  'expected behavior',
  'expected behaviour',
  'expected result',
  'expected',
];

/**
 * Authored sections win over expected outcomes and AC-number paragraphs. Criteria are numbered by
 * position wherever they are shown, so an authored `AC-7:` label is dropped.
 */
export function acceptanceCriteriaFromMarkdown(
  markdown: string,
  names = CRITERIA_SECTIONS,
): string[] {
  const sections = matchingSections(markdown, names);
  const authored = [...sections]
    .filter(([name]) => AUTHORED_CRITERIA_SECTIONS.includes(name))
    .map(([, section]) => section);
  if (authored.length) {
    // A nested added section is already part of its parent's body.
    return authored
      .filter(
        (section) =>
          !authored.some((other) => other.start < section.start && section.end <= other.end),
      )
      .flatMap((section) => sectionItems(section.body, stripCriterionLabel));
  }
  const section = sections.values().next().value;
  if (section !== undefined) return sectionItems(section.body, stripCriterionLabel);

  const lines = markdown.split(/\r?\n/);
  const fenced = codeLines(lines);
  const criteria: string[][] = [];
  let current: string[] | null = null;
  lines.forEach((line, index) => {
    const criterion = fenced[index] ? '' : labeledCriterion(line);
    if (criterion) {
      current = [criterion];
      criteria.push(current);
    } else if (
      current &&
      line.trim() &&
      !fenced[index] &&
      !headingAt(line, index) &&
      !isLabel(line)
    ) {
      current.push(line.trim());
    } else {
      current = null;
    }
  });
  return criteria.map((criterion) => criterion.join('\n'));
}
