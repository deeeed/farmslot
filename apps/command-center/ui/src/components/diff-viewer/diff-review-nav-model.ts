export interface DiffReviewNote {
  filename: string;
  lineNumber: number | null;
  /** The last line of a selection of several. */
  endLineNumber?: number;
  /** The lines are only in the old file, which their numbers are of. */
  removed?: boolean;
  code: string;
  note: string;
}

const LOW_SIGNAL_LOCKFILES = new Set([
  'yarn.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'cargo.lock',
  'podfile.lock',
  'gemfile.lock',
]);

const LOW_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\.snap$/i,
  /\.min\.(?:js|css)$/i,
  /\.generated\.[^/]+$/i,
  /\.pb\.(?:ts|go)$/i,
];

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Returns true for lockfiles, snapshots, minified bundles, and generated code files. */
export function isLowSignalDiffPath(path: string): boolean {
  const normalized = path.trim().replace(/\\/g, '/');
  if (!normalized) return false;
  const basename = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (LOW_SIGNAL_LOCKFILES.has(basename)) return true;
  return LOW_SIGNAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Returns the next unviewed diff path after `currentPath` in `paths` (wrapping around),
 * or `null` when no other unviewed file remains.
 */
export function nextUnviewedDiffPath(
  paths: readonly string[],
  currentPath: string | null | undefined,
  viewed: ReadonlySet<string>,
): string | null {
  if (paths.length === 0) return null;
  const currentIndex = currentPath ? paths.indexOf(currentPath) : -1;
  if (currentIndex < 0) {
    return paths.find((candidate) => !viewed.has(candidate) && candidate !== currentPath) ?? null;
  }
  for (let offset = 1; offset < paths.length; offset += 1) {
    const candidate = paths[(currentIndex + offset) % paths.length];
    if (!viewed.has(candidate) && candidate !== currentPath) {
      return candidate;
    }
  }
  return null;
}

/**
 * Steps a 0-based index by `delta` within `[0, length - 1]`.
 * Wraps around by default (`wrap = true`) or clamps when `wrap = false`.
 * Returns `-1` when `length <= 0`.
 */
export function stepDiffIndex(length: number, current: number, delta: number, wrap = true): number {
  if (length <= 0) return -1;
  if (current < 0 || current >= length) {
    return delta < 0 ? length - 1 : 0;
  }
  if (!wrap) {
    return Math.min(length - 1, Math.max(0, current + delta));
  }
  return (((current + delta) % length) + length) % length;
}

/** Where a note points: `path:12`, or `path:12-15` for a selection of several lines. */
export function reviewNoteRef(note: Omit<DiffReviewNote, 'note' | 'code'>): string {
  const { filename, lineNumber, endLineNumber = lineNumber } = note;
  if (lineNumber === null) return filename;
  return `${filename}:${lineNumber}${endLineNumber === lineNumber ? '' : `-${endLineNumber}`}`;
}

/** One note as a Markdown block of a chat message; its code is patch lines. */
export function formatReviewNote(note: DiffReviewNote): string {
  const longestRun = Math.max(0, ...(note.code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return [
    `**\`${reviewNoteRef(note)}\`**${note.removed ? ' (removed)' : ''}`,
    `${fence}diff\n${note.code}\n${fence}`,
    note.note.trim(),
  ].join('\n');
}

/** Formats collected diff line review notes into clean Markdown for clipboard or agent handoff. */
export function formatReviewNotesBatch(comments: readonly DiffReviewNote[]): string {
  const valid = comments.filter((item) => item.note.trim().length > 0);
  if (valid.length === 0) return '';
  const heading = `### Diff review notes (${valid.length})`;
  const entries = valid.map((item) => {
    const ref = item.lineNumber !== null ? `${item.filename}:${item.lineNumber}` : item.filename;
    const trimmedCode = item.code.trimEnd();
    const lines = [`- **\`${ref}\`**`];
    if (trimmedCode) {
      lines.push('  ```', `  ${trimmedCode}`, '  ```');
    }
    lines.push(`  ${item.note.trim()}`);
    return lines.join('\n');
  });
  return `${heading}\n\n${entries.join('\n\n')}`;
}

function isEditableNode(target: unknown): boolean {
  if (!isRecord(target)) return false;
  if (typeof target.tagName === 'string' && EDITABLE_TAGS.has(target.tagName.toUpperCase())) {
    return true;
  }
  if (target.isContentEditable === true) return true;
  if (typeof target.getAttribute === 'function') {
    const ce: unknown = target.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  }
  if (typeof target.closest === 'function') {
    return Boolean(target.closest(EDITABLE_SELECTOR));
  }
  return false;
}

/**
 * Returns true when a keyboard event target (or any node in its Shadow-DOM composed path)
 * is an editable control or contentEditable region.
 */
export function isEditableKeyboardTarget(
  target: EventTarget | null | undefined,
  composedPath?: readonly EventTarget[],
): boolean {
  if (composedPath && composedPath.length > 0) {
    for (const node of composedPath) {
      if (isEditableNode(node)) return true;
    }
    return false;
  }
  return isEditableNode(target);
}

/**
 * Checks a keyboard event's `composedPath()` (crossing Shadow DOM boundaries) before
 * falling back to `event.target`, so typing inside shadow-hosted inputs is never intercepted.
 */
export function isEditableKeyboardEvent(
  event: Pick<KeyboardEvent, 'target'> & { composedPath?: () => EventTarget[] },
): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : undefined;
  return isEditableKeyboardTarget(event.target, path);
}
