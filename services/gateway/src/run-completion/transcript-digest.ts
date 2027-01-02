// A compact, bounded reading of runner transcripts for a debrief. Whatever is left out is marked.
import { isRecord } from '@farmslot/protocol';

/** Fits a one-million-token context with room for the answer. */
export const TRANSCRIPT_DIGEST_MAX_BYTES = 450_000;

const LIMITS = { prose: 1_200, call: 3_200, result: 900, failedResult: 4_000 };
const KEPT_LINES = 25;
const KEPT_LINE_CHARS = 300;
/** Picks lines worth quoting from a clipped middle; no run state is derived from it. */
const FAILURE_LINE =
  /error|exception|fail|fatal|denied|not permitted|refused|timed? ?out|exit(?:ed)? (?:code|with)|EPERM|ENOENT/iu;

export interface TranscriptDigest {
  text: string;
  /** Size of the whole digest, before the cap. */
  sourceBytes: number;
  /** The digest exceeded the cap, so `text` omits its middle. */
  truncated: boolean;
  /** Blocks shortened to their head and tail. */
  clippedBlocks: number;
  /** Transcript lines that were not valid JSON. */
  unreadableLines: number;
}

interface Section {
  text: string;
  failed: boolean;
  clipped: boolean;
}

/** Failure lines of an omitted passage, with a count of those that did not fit. */
function failureLines(omitted: string): string {
  const lines = omitted.split('\n').filter((line) => FAILURE_LINE.test(line));
  if (!lines.length) return '';
  const kept = lines.slice(0, KEPT_LINES).map((line) => line.trim().slice(0, KEPT_LINE_CHARS));
  const more = lines.length - kept.length;
  return `\n[failure lines from the omitted text]\n${kept.join('\n')}${more ? `\n[${more} more failure lines omitted]` : ''}`;
}

/** Keeps both ends, because commands report their outcome last, and quotes failures in between. */
export function clipBlock(text: string, limit: number): { text: string; clipped: boolean } {
  if (text.length <= limit) return { text, clipped: false };
  const head = Math.ceil(limit * 0.6);
  const tail = limit - head;
  const omitted = text.slice(head, text.length - tail);
  return {
    text: `${text.slice(0, head)}\n...[truncated ${omitted.length} chars]${failureLines(omitted)}\n[tail]\n${text.slice(text.length - tail)}`,
    clipped: true,
  };
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return value
      .map((block: unknown) => {
        if (typeof block === 'string') return block;
        if (!isRecord(block)) return '';
        return typeof block.text === 'string' ? block.text : `[${String(block.type ?? 'block')}]`;
      })
      .filter(Boolean)
      .join('\n');
  return value === undefined || value === null ? '' : JSON.stringify(value);
}

interface Block {
  kind: 'think' | 'text' | 'call' | 'result';
  body: string;
  id?: string;
  name?: string;
  failed?: boolean;
}

const optional = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** Content blocks of the shared message shape (Claude, Pi and compatible runners). */
function messageBlock(block: unknown): Block[] {
  if (typeof block === 'string') return [{ kind: 'text', body: block }];
  if (!isRecord(block)) return [];
  switch (block.type) {
    case 'thinking':
      return [{ kind: 'think', body: textOf(block.thinking) }];
    case 'text':
      return [{ kind: 'text', body: textOf(block.text) }];
    case 'tool_use':
    case 'toolCall':
      return [
        {
          kind: 'call',
          id: optional(block.id),
          name: optional(block.name),
          body: textOf(block.input ?? block.arguments),
        },
      ];
    case 'tool_result':
      return [
        {
          kind: 'result',
          id: optional(block.tool_use_id),
          body: textOf(block.content),
          failed: block.is_error === true,
        },
      ];
    default:
      return [];
  }
}

/** Codex response items: calls and their outputs are separate records joined by `call_id`. */
function responseItem(item: Record<string, unknown>): Block[] {
  const id = optional(item.call_id) ?? optional(item.id);
  switch (item.type) {
    case 'reasoning':
      return [{ kind: 'think', body: textOf(item.summary) }];
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call':
      return [
        {
          kind: 'call',
          id,
          name: optional(item.name) ?? 'shell',
          body: textOf(item.arguments ?? item.input ?? item.action),
        },
      ];
    case 'function_call_output':
    case 'custom_tool_call_output':
      return [{ kind: 'result', id, body: textOf(item.output) }];
    default:
      return [];
  }
}

function blocksOf(record: Record<string, unknown>): { role: string; blocks: Block[] } | undefined {
  const { payload } = record;
  if (isRecord(payload)) {
    if (record.type !== 'response_item') return undefined;
    if (payload.type !== 'message') return { role: 'assistant', blocks: responseItem(payload) };
    const role = optional(payload.role);
    if (role !== 'user' && role !== 'assistant') return undefined;
    return { role, blocks: [{ kind: 'text', body: textOf(payload.content) }] };
  }
  const message = isRecord(record.message) ? record.message : record;
  const role = optional(message.role) ?? optional(record.type);
  if (role === 'toolResult')
    return {
      role,
      blocks: [
        {
          kind: 'result',
          id: optional(message.toolCallId),
          name: optional(message.toolName),
          body: textOf(message.content),
          failed: message.isError === true,
        },
      ],
    };
  if (role !== 'user' && role !== 'assistant') return undefined;
  const { content } = message;
  return {
    role,
    blocks: Array.isArray(content) ? content.flatMap(messageBlock) : messageBlock(content),
  };
}

function limitFor(block: Block): number {
  if (block.kind === 'call') return LIMITS.call;
  if (block.kind === 'result') return block.failed ? LIMITS.failedResult : LIMITS.result;
  return LIMITS.prose;
}

/** A transcript line's record; undefined when the line is damaged. */
function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    // The caller counts it and the prompt reports the count, so a damaged line is never silent.
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

class SectionReader {
  readonly sections: Section[] = [];
  unreadableLines = 0;
  private readonly tools = new Map<string, string>();
  /** Records and blocks already read: resumed sessions and context snapshots repeat them. */
  private readonly seen = new Set<string>();
  private turn = 0;
  private previous: number | undefined;

  startSession(title: string | undefined): void {
    this.previous = undefined;
    if (title) this.sections.push({ text: `# ${title}`, failed: false, clipped: false });
  }

  readLine(line: string, lineNumber: number): void {
    if (!line.trim()) return;
    const record = parseLine(line);
    if (record === undefined) this.unreadableLines += 1;
    if (!isRecord(record) || this.repeats(record)) return;
    const parsed = blocksOf(record);
    const blocks = parsed?.blocks.filter(
      (block) => (block.kind === 'call' || block.body.trim()) && !this.repeatsBlock(block, record),
    );
    if (!parsed || !blocks?.length) return;
    const where = `L${lineNumber}${this.elapsed(record)}`;
    if (parsed.role === 'assistant' && blocks.some(({ kind }) => kind !== 'result')) this.turn += 1;
    for (const block of blocks) this.add(block, parsed.role, where);
  }

  private repeats(record: Record<string, unknown>): boolean {
    const uuid = optional(record.uuid);
    if (!uuid) return false;
    if (this.seen.has(uuid)) return true;
    this.seen.add(uuid);
    return false;
  }

  private repeatsBlock(block: Block, record: Record<string, unknown>): boolean {
    // Prose has no id of its own; only a record without an identity can be a repeated snapshot.
    const identity = block.id ?? block.body;
    const key = `${block.kind}:${identity}`;
    const repeated = this.seen.has(key) && Boolean(block.id || !record.uuid);
    this.seen.add(key);
    return repeated;
  }

  private elapsed(record: Record<string, unknown>): string {
    const at = Date.parse(optional(record.timestamp) ?? '');
    if (!Number.isFinite(at)) return '';
    const since = this.previous;
    this.previous = at;
    return since === undefined ? '' : `, +${((at - since) / 1000).toFixed(1)}s`;
  }

  private add(block: Block, role: string, where: string): void {
    const { text, clipped } = clipBlock(block.body.trim(), limitFor(block));
    if (block.kind === 'call' && block.id) this.tools.set(block.id, block.name ?? 'tool');
    let label = `T${this.turn} ${role} ${block.kind}`;
    if (block.kind === 'call') label = `T${this.turn} CALL ${block.name ?? 'tool'}`;
    if (block.kind === 'result')
      label = `RESULT ${this.tools.get(block.id ?? '') ?? block.name ?? 'tool'}${block.failed ? ' FAILED' : ''}`;
    this.sections.push({
      text: `[${label} ${where}]\n${text}`,
      failed: block.failed === true,
      clipped,
    });
  }
}

function readSections(transcripts: readonly string[]): SectionReader {
  const reader = new SectionReader();
  for (const [index, transcript] of transcripts.entries()) {
    reader.startSession(transcripts.length > 1 ? `Session ${index + 1}` : undefined);
    for (const [row, line] of transcript.split('\n').entries()) reader.readLine(line, row + 1);
  }
  return reader;
}

const SEPARATOR = '\n\n';
const sizeOf = (section: Section) => Buffer.byteLength(section.text) + SEPARATOR.length;

/** Longest run of sections from one end that fits the budget. */
function take(sections: readonly Section[], budget: number): number {
  let used = 0;
  let count = 0;
  for (const section of sections) {
    used += sizeOf(section);
    if (used > budget) break;
    count += 1;
  }
  return count;
}

/** Room for the lines that mark the omitted middle. */
const MARKER_BYTES = 400;
const CUT = '\n...[cut to fit]';

/** The failed results of an omitted middle: whole when they fit, else each cut to an equal share. */
function fitFailures(failures: readonly Section[], room: number): string[] {
  const kept: string[] = [];
  const whole = failures.reduce((total, section) => total + sizeOf(section), 0) <= room;
  const share = Math.max(LIMITS.result, Math.floor(room / failures.length)) - SEPARATOR.length;
  let left = room;
  for (const { text } of failures) {
    const bytes = Buffer.from(text);
    const fitted =
      whole || bytes.length <= share
        ? text
        : `${new TextDecoder().decode(bytes.subarray(0, share - CUT.length), { stream: true })}${CUT}`;
    left -= Buffer.byteLength(fitted) + SEPARATOR.length;
    if (left < 0) break;
    kept.push(fitted);
  }
  return kept;
}

export function buildTranscriptDigest(
  transcripts: readonly string[],
  maxBytes = TRANSCRIPT_DIGEST_MAX_BYTES,
): TranscriptDigest {
  const { sections, unreadableLines } = readSections(transcripts);
  const clippedBlocks = sections.filter(({ clipped }) => clipped).length;
  const whole = sections.map(({ text }) => text).join(SEPARATOR);
  const sourceBytes = Buffer.byteLength(whole);
  const facts = { sourceBytes, clippedBlocks, unreadableLines };
  if (sourceBytes <= maxBytes) return { text: whole, truncated: false, ...facts };
  // The start sets the approach and the end the outcome; failures in between are kept first.
  const head = take(sections, maxBytes * 0.45);
  const rest = sections.slice(head);
  const tail = take([...rest].reverse(), maxBytes * 0.35);
  const middle = rest.slice(0, rest.length - tail);
  const failures = middle.filter(({ failed }) => failed);
  const ends = [...sections.slice(0, head), ...rest.slice(rest.length - tail)];
  const used = ends.reduce((total, section) => total + sizeOf(section), MARKER_BYTES);
  const kept = fitFailures(failures, maxBytes - used);
  const marker = `[DIGEST TRUNCATED: ${middle.length} of ${sections.length} blocks omitted here to fit ${maxBytes} bytes; ${kept.length} of their ${failures.length} failed results follow]`;
  const text = [
    ...sections.slice(0, head).map((section) => section.text),
    marker,
    ...kept,
    '[END OF OMITTED PASSAGE]',
    ...rest.slice(rest.length - tail).map((section) => section.text),
  ].join(SEPARATOR);
  return { text, truncated: true, ...facts };
}
