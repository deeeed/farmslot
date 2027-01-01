// ADR-039 Amendment 14: the scrub a skill-only task passes before it is packed. No off switch.
import { redactCommandCredentials } from '@farmslot/protocol';

import { EVIDENCE_REFUSING_RULES } from './evidence-scrubber.js';
import { scrubRecordText } from './record-scrub.js';
import { hasDuplicateJsonKeys, type ScrubInputs, TraceScrubber } from './scrub.js';

export type TaskTextKind = 'json' | 'jsonl' | 'text';

/** `refused` names the rule that stops the pack, never the value it matched. */
export interface TaskScrubResult {
  text: string;
  refused?: string;
}

export interface TaskScrubber {
  text(content: string, kind: TaskTextKind): TaskScrubResult;
  /** One file or directory name. */
  name(name: string): TaskScrubResult;
}

/**
 * A redaction marker, with the unquoted variable it completes. Removing the marker alone would
 * leave `GH_TOKEN= gh pr list`, which reads as the variable holding the next word.
 */
const MARKER =
  /(?:\b[A-Za-z_][A-Za-z0-9_]*[ \t]*[=:][ \t]*["']?)?(?:\[REDACTED(?::[a-z-]+)?\]|REDACTED-[a-z-]+)/g;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Whether any object in the text repeats a key: parsing keeps only the last value of each. */
function repeatsKey(content: string, kind: TaskTextKind): boolean {
  if (kind === 'text') return false;
  const documents = kind === 'json' ? [content] : content.split('\n');
  return documents.some(
    (document) =>
      document.trim() && parseJson(document) !== undefined && hasDuplicateJsonKeys(document),
  );
}

/** A whole JSON document value by value, so a pretty-printed file keeps its keys in view. */
function traceScrub(scrubber: TraceScrubber, content: string, kind: TaskTextKind): string {
  const document = kind === 'json' ? parseJson(content) : undefined;
  if (document === undefined || document === null || typeof document !== 'object')
    return scrubber.text(content);
  const compact = JSON.stringify(document);
  const scrubbed = scrubber.text(compact);
  if (scrubbed === compact) return content;
  const indent = /^[[{]\r?\n( +)/u.exec(content)?.[1]?.length ?? 0;
  return JSON.stringify(JSON.parse(scrubbed), null, indent) + (content.endsWith('\n') ? '\n' : '');
}

export function taskScrubber(inputs: ScrubInputs): TaskScrubber {
  const records = (content: string, kind: TaskTextKind) =>
    (kind === 'text' ? null : scrubRecordText(content, kind === 'jsonl')) ?? {
      ...redactCommandCredentials(content),
    };
  /** The rule that still matches once the markers are gone. */
  const remaining = (content: string, kind: TaskTextKind): string | undefined => {
    const bare = content.replace(MARKER, '');
    if (redactCommandCredentials(bare).count) return 'credential';
    const trace = new TraceScrubber(inputs);
    traceScrub(trace, bare, kind);
    return EVIDENCE_REFUSING_RULES.find((rule) => trace.counts.has(rule));
  };
  return {
    text(content, kind) {
      if (repeatsKey(content, kind)) return { text: '', refused: 'duplicate-json-key' };
      const text = traceScrub(new TraceScrubber(inputs), records(content, kind).text, kind);
      const refused = remaining(text, kind);
      return refused ? { text: '', refused } : { text };
    },
    name(name) {
      const trace = new TraceScrubber(inputs);
      const text = trace.name(name);
      const refused = redactCommandCredentials(name).count
        ? 'credential'
        : EVIDENCE_REFUSING_RULES.find((rule) => trace.counts.has(rule));
      return { text, ...(refused ? { refused } : {}) };
    },
  };
}
