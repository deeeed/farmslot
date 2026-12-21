import type { DropArtifact, DropItem } from '@farmslot/protocol';
import { createTextDiff, gitBlobHash } from '@farmslot/protocol/client-cache';

const encoder = new TextEncoder();

/** One Mermaid block of a drop's source. */
export interface DiagramBlock {
  /** `mermaid-<n>`, by position among the document's Mermaid blocks. */
  id: string;
  /** What Mermaid reads: decoded, unindented, `\n` line ends, no blank lines around it. */
  source: string;
  /** Git blob hash of `source`. */
  sourceHash: string;
  /** 1-based line of the first source line. */
  line: number;
  /** Why the block cannot be written back exactly as it was. */
  readOnly?: string;
}

interface LocatedBlock extends DiagramBlock {
  start: number;
  end: number;
  encode: (line: string) => string;
  decode: (line: string) => string;
}

type Region = Pick<LocatedBlock, 'start' | 'end' | 'encode' | 'decode' | 'readOnly'>;

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** Fenced `mermaid` blocks outside block quotes; a fence inside another fence is only its text. */
function* markdownRegions(text: string): Generator<Region> {
  let open: { mark: string; indent: number; mermaid: boolean; start: number } | undefined;
  let offset = 0;
  for (const raw of text.split('\n')) {
    // A byte order mark is not part of the first line, but stays in every offset.
    const line = (offset ? raw : raw.replace(/^\ufeff/, '')).replace(/\r$/, '');
    const next = offset + raw.length + 1;
    if (open) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close && close[0] === open.mark[0] && close.length >= open.mark.length) {
        const { indent, start } = open;
        if (open.mermaid)
          yield {
            start,
            end: offset,
            encode: (value) => (value ? ' '.repeat(indent) + value : value),
            decode: (value) => value.replace(new RegExp(`^ {0,${indent}}`), ''),
          };
        open = undefined;
      }
    } else {
      const [, indent = '', mark, info = ''] = FENCE_OPEN.exec(line) ?? [];
      if (mark && !(mark[0] === '`' && info.includes('`')))
        open = {
          mark,
          indent: indent.length,
          mermaid: info.trim().split(/\s+/)[0] === 'mermaid',
          start: next,
        };
    }
    offset = next;
  }
}

const HTML_TOKEN =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|template|noscript|iframe)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]*));/gi;

const codePoint = (value: number) =>
  value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '\ufffd';

function decodeHtml(text: string): string {
  return text.replace(ENTITY, (raw, decimal?: string, hex?: string, name?: string) =>
    name
      ? (ENTITIES[name] ?? raw)
      : codePoint(decimal ? Number(decimal) : Number.parseInt(hex!, 16)),
  );
}

const encodeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function classNames(attributes: string): string[] {
  for (const [, name, double, single, bare] of attributes.matchAll(ATTRIBUTE))
    if (name!.toLowerCase() === 'class') return (double ?? single ?? bare ?? '').split(/\s+/);
  return [];
}

function htmlReadOnlyReason(body: string): string | undefined {
  if (/<(?!br\s*\/?>)[a-z/!?]/i.test(body)) return 'This block contains nested HTML.';
  const unknown = [...body.matchAll(ENTITY)].some(([, , , name]) => name && !ENTITIES[name]);
  return unknown ? 'This block uses HTML entities the editor cannot keep.' : undefined;
}

/** `<pre class="mermaid">` elements, skipping comments, scripts and other raw text. */
function* htmlRegions(text: string): Generator<Region> {
  const tokens = new RegExp(HTML_TOKEN);
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    if (token[2]?.toLowerCase() !== 'pre') continue;
    if (!classNames(token[3] ?? '').includes('mermaid')) continue;
    const start = tokens.lastIndex;
    const length = text.slice(start).search(/<\/pre\s*>/i);
    if (length < 0) break;
    const end = start + length;
    yield {
      start,
      end,
      encode: encodeHtml,
      decode: decodeHtml,
      readOnly: htmlReadOnlyReason(text.slice(start, end)),
    };
    tokens.lastIndex = end;
  }
}

/** A diagram's text without the blank lines around it. */
export const trimDiagram = (source: string) =>
  source.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');

const rawLines = (text: string) => text.split(/\r?\n/);

const regionsOf = (text: string, contentType: string) =>
  contentType === 'text/html' ? htmlRegions(text) : markdownRegions(text);

/** Whether a drop's file can be read for diagrams at all. */
export function mayHaveDiagrams({ artifact }: Pick<DropItem, 'artifact'>, maxBytes: number) {
  const { contentType, byteLength = 0 } = artifact ?? {};
  const readable = contentType === 'text/html' || contentType === 'text/markdown';
  return readable && byteLength <= maxBytes;
}

/** Whether a drop has a Mermaid block; stops at the first one. */
export const hasDiagramBlock = (text: string, contentType: string) =>
  text.includes('mermaid') && !regionsOf(text, contentType).next().done;

function locate(text: string, contentType: string): LocatedBlock[] {
  return [...regionsOf(text, contentType)].map((region, index) => {
    const body = text.slice(region.start, region.end);
    const inner = trimDiagram(body);
    const start = region.start + body.indexOf(inner);
    const source = rawLines(inner).map(region.decode).join('\n');
    return {
      ...region,
      id: `mermaid-${index + 1}`,
      source,
      sourceHash: gitBlobHash(encoder.encode(source)),
      line: text.slice(0, start).split('\n').length,
      start,
      end: start + inner.length,
      ...(source ? {} : { readOnly: 'This block is empty.' }),
    };
  });
}

/** Fenced `mermaid` blocks of a Markdown drop, or `pre.mermaid` elements of an HTML drop. */
export function extractDiagramBlocks(text: string, contentType: string): DiagramBlock[] {
  return locate(text, contentType).map(({ id, source, sourceHash, line, readOnly }) => ({
    id,
    source,
    sourceHash,
    line,
    ...(readOnly ? { readOnly } : {}),
  }));
}

const ALIGN_MAX_CELLS = 4_000_000;

/**
 * For diagrams too long to align: an equal line keeps its raw text wherever it now is. Refuses when
 * that line was written in two ways, because which of them stays would be a guess.
 */
function reuseByContent(before: string[], next: string[], block: LocatedBlock): string[] {
  const rawOf = new Map<string, string | undefined>();
  for (const raw of before) {
    const line = block.decode(raw);
    rawOf.set(line, !rawOf.has(line) || rawOf.get(line) === raw ? raw : undefined);
  }
  return next.map((line) => {
    if (!rawOf.has(line)) return block.encode(line);
    const raw = rawOf.get(line);
    if (raw === undefined)
      throw new Error('This diagram is too long for an edit this large. Make smaller edits.');
    return raw;
  });
}

/** Lines between the first and last edit: reuses the longest sequence of lines common to both. */
function alignLines(before: string[], next: string[], block: LocatedBlock): string[] {
  const width = next.length + 1;
  if ((before.length + 1) * width > ALIGN_MAX_CELLS) return reuseByContent(before, next, block);
  const decoded = before.map(block.decode);
  // Longest common subsequence of the lines from each pair of positions on.
  const common = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = next.length - 1; j >= 0; j--)
      common[i * width + j] =
        decoded[i] === next[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  const encoded: string[] = [];
  let i = 0;
  for (let j = 0; j < next.length; j++) {
    while (
      i < before.length &&
      decoded[i] !== next[j] &&
      common[(i + 1) * width + j]! >= common[i * width + j + 1]!
    )
      i++;
    encoded.push(
      i < before.length && decoded[i] === next[j] ? before[i++]! : block.encode(next[j]!),
    );
  }
  return encoded;
}

/** Encodes `next`, reusing the raw text of the lines the edit left alone. */
function encodeLines(before: string[], next: string[], block: LocatedBlock): string[] {
  const decoded = before.map(block.decode);
  const shorter = Math.min(before.length, next.length);
  let head = 0;
  while (head < shorter && decoded[head] === next[head]) head++;
  let tail = 0;
  while (tail < shorter - head && decoded.at(-1 - tail) === next.at(-1 - tail)) tail++;
  return [
    ...before.slice(0, head),
    ...alignLines(
      before.slice(head, before.length - tail),
      next.slice(head, next.length - tail),
      block,
    ),
    ...before.slice(before.length - tail),
  ];
}

/**
 * The document with one block's source replaced. Lines the edit left alone keep their exact bytes.
 * Throws when the block is not the one the edit started from, or the new text would not read back
 * as this block (for example, it closes the fence).
 */
export function replaceDiagram(
  text: string,
  contentType: string,
  block: Pick<DiagramBlock, 'id' | 'sourceHash'>,
  next: string,
): string {
  const located = locate(text, contentType);
  const target = located.find((entry) => entry.id === block.id);
  if (!target || target.sourceHash !== block.sourceHash)
    throw new Error('The diagram changed since this edit began.');
  if (target.readOnly) throw new Error(target.readOnly);
  const source = trimDiagram(next);
  if (!source) throw new Error('The diagram is empty.');
  const before = text.slice(target.start, target.end);
  const replaced =
    text.slice(0, target.start) +
    encodeLines(rawLines(before), source.split('\n'), target).join(
      before.includes('\r\n') ? '\r\n' : '\n',
    ) +
    text.slice(target.end);
  const after = locate(replaced, contentType);
  const written = after.find((entry) => entry.id === block.id);
  if (after.length !== located.length || written?.source !== source)
    throw new Error('This text would end the diagram block early.');
  return replaced;
}

const HISTORY_MAX = 200;
const TYPING_MS = 600;

/** The exact file an edit applies to: the same bytes as another type hold other diagrams. */
export type DiagramRevision = Pick<DropArtifact, 'sha256' | 'contentType'>;

export const sameRevision = (a: DiagramRevision | undefined, b: DiagramRevision | undefined) =>
  a?.sha256 === b?.sha256 && a?.contentType === b?.contentType;

/** One diagram being edited, tied to the exact revision and block it started from. */
export class DiagramDraft {
  value: string;
  private past: string[] = [];
  private future: string[] = [];
  private editedAt = -Infinity;

  constructor(
    readonly revision: DiagramRevision,
    readonly block: DiagramBlock,
  ) {
    this.value = block.source;
  }

  get dirty(): boolean {
    return trimDiagram(this.value) !== this.block.source;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Keystrokes in quick succession undo together; a paste or cut is a step of its own. */
  edit(value: string, now = Date.now()): void {
    if (value === this.value) return;
    const typed = Math.abs(value.length - this.value.length) <= 1;
    if (!typed || now - this.editedAt > TYPING_MS)
      this.past = [...this.past.slice(1 - HISTORY_MAX), this.value];
    this.editedAt = typed ? now : -Infinity;
    this.future = [];
    this.value = value;
  }

  undo(): void {
    this.step(this.past, this.future);
  }

  redo(): void {
    this.step(this.future, this.past);
  }

  private step(from: string[], to: string[]): void {
    const value = from.pop();
    if (value === undefined) return;
    to.push(this.value);
    this.value = value;
    this.editedAt = -Infinity;
  }
}

/** A proposed edit: what to change, and the exact revision, block and source it applies to. */
export interface DiagramPatch {
  dropId: string;
  sha256: string;
  contentType: string;
  blockId: string;
  sourceHash: string;
  line: number;
  /** Unified diff of the drop's source. */
  diff: string;
}

export function diagramPatch(
  drop: { id: string; fileName: string },
  text: string,
  draft: DiagramDraft,
): DiagramPatch {
  const { block, revision, value } = draft;
  const replaced = replaceDiagram(text, revision.contentType, block, value);
  return {
    dropId: drop.id,
    sha256: revision.sha256,
    contentType: revision.contentType,
    blockId: block.id,
    sourceHash: block.sourceHash,
    line: block.line,
    diff: createTextDiff(drop.fileName, drop.fileName, text, replaced),
  };
}

/** The proposal as a chat message. It asks the session to push; nothing here publishes. */
export function diagramPatchMessage(
  patch: DiagramPatch,
  drop: { title: string; slug?: string },
): string {
  const longest = Math.max(2, ...[...patch.diff.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  const title = drop.title.replace(/\s+/g, ' ').trim();
  return [
    `Proposed Mermaid edit for drop "${title}"${drop.slug ? ` (\`/${drop.slug}\`)` : ''}`,
    '',
    `- Drop: \`${patch.dropId}\``,
    `- Drop SHA-256: \`${patch.sha256}\``,
    `- Content type: \`${patch.contentType}\``,
    `- Block: \`${patch.blockId}\` (line ${patch.line})`,
    `- Block source hash (git blob): \`${patch.sourceHash}\``,
    '',
    'Nothing is published yet. Apply this only while the drop still has that SHA-256 and content type, then push the drop again. If it changed, say so instead of applying it.',
    '',
    `${fence}diff`,
    // Blank and space-only lines at the end are context the patch needs.
    patch.diff.replace(/\n$/, ''),
    fence,
  ].join('\n');
}
