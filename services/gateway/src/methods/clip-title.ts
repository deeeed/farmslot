// clip-title.ts: the title a file gives itself, read as text and never rendered.
import {
  DROP_LABEL_MAX_LENGTH,
  type DropArtifactContentType,
  type DropItem,
} from '@farmslot/protocol';

import { redactLogContent } from '../observability/log-registry.js';

/** A title sits near the top, so a large file is not searched whole. */
const SEARCHED_BYTES = 64 * 1024;

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
};

/** Text of the first `<title>`. Index searches keep hostile markup linear. */
function markupTitle(source: string): string | undefined {
  const lower = source.toLowerCase();
  const tag = lower.search(/<title[\s>]/);
  const start = tag < 0 ? -1 : lower.indexOf('>', tag);
  const end = start < 0 ? -1 : lower.indexOf('</title', start);
  if (end < 0) return undefined;
  return source
    .slice(start + 1, end)
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (_entity, name: string) => ENTITIES[name] ?? '');
}

/** The first `# heading` outside front matter and code fences. */
function markdownTitle(source: string): string | undefined {
  const lines = source.split(/\r?\n/);
  const frontMatterEnd = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  let fence = '';
  for (const line of lines.slice(frontMatterEnd + 1)) {
    const marker = /^ {0,3}(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || fence === marker)) fence = fence ? '' : marker;
    else if (!fence && /^ {0,3}#[ \t]+\S/.test(line)) return line.trim().slice(1);
  }
  return undefined;
}

/** Longer text is no title, and the patterns below stay cheap on what is left. */
const TITLE_SOURCE_MAX = 1000;

const SECRET_ASSIGNMENT =
  /(?<![a-z])(?:pass(?:word|wd|phrase)?|secret|token|signature|credentials?|(?:api|access|private)[ _-]?key)["']?\s*[:=]\s*\S/i;

/** A user before a host, or a path or word with a fragment or query: places credentials travel. */
const UNSAFE_WORD = /[\\/]{2}.*@|\/.*[#?]|[?#&].*=/;

/**
 * A word with its full address cut to host and path. Undefined, for the whole title, when the
 * address does not parse or what is left may still hold a credential.
 */
function bareWord(word: string): string | undefined {
  const start = word.search(/[a-z][a-z0-9+.-]*:\/\//i);
  let bare = word;
  if (start >= 0) {
    const address = word.slice(start);
    if (!URL.canParse(address)) return undefined;
    const { host, pathname } = new URL(address);
    bare = `${word.slice(0, start)}${host}${pathname === '/' ? '' : pathname}`;
  }
  return UNSAFE_WORD.test(bare) ? undefined : bare;
}

/**
 * One redacted line, or undefined when the file names itself nowhere near its start, or names what looks like a secret: `drop.list` shows titles without the file being opened.
 */
export function artifactTitle(
  contentType: DropArtifactContentType,
  bytes: Buffer,
): string | undefined {
  const source = () => bytes.subarray(0, SEARCHED_BYTES).toString('utf8');
  const raw =
    contentType === 'text/markdown'
      ? markdownTitle(source())
      : contentType === 'text/html' || contentType === 'image/svg+xml'
        ? markupTitle(source())
        : undefined;
  // A Markdown link hides its address, and where that ends is not worth guessing in any file type.
  if (!raw || raw.length > TITLE_SOURCE_MAX || raw.includes('](')) return undefined;
  const text = contentType === 'text/markdown' ? raw.replace(/!?\[|[\]*`]/g, '') : raw;
  const words = text.split(/[\s\u0000-\u001f\u007f]+/).map(bareWord);
  if (words.includes(undefined)) return undefined;
  const bare = words.join(' ').trim();
  if (SECRET_ASSIGNMENT.test(bare)) return undefined;
  // Redacted before it is cut, so no part of a secret outlives the match on the whole of it.
  const line = redactLogContent(bare);
  return line.slice(0, DROP_LABEL_MAX_LENGTH).trim() || undefined;
}

/** The file's own title, for a drop that nothing else names. */
export function titleFromFile(
  file: { contentType: DropArtifactContentType; bytes: Buffer } | undefined,
  { label, slug }: Pick<DropItem, 'label' | 'slug'>,
): Pick<DropItem, 'title'> {
  if (!file || label || slug) return {};
  const title = artifactTitle(file.contentType, file.bytes);
  return title ? { title } : {};
}
