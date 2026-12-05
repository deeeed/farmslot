import type { DiffLine } from '../lib/diff';

export interface DiffLineSelection {
  path: string;
  lineNumber: number | null;
  side: 'add' | 'del' | 'context';
  content: string;
}

export interface DiffReviewProgress {
  viewedCount: number;
  totalCount: number;
  complete: boolean;
  label: string;
}

export interface DiffLineCopilotContext {
  runId?: string | null;
  ticketOrPr?: string | null;
  slotId?: string | null;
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

/** Returns true for lockfiles, snapshots, minified bundles, and generated code files. */
export function isLowSignalDiffFile(path: string): boolean {
  const normalized = path.trim().replace(/\\/g, '/');
  if (!normalized) return false;
  const basename = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (LOW_SIGNAL_LOCKFILES.has(basename)) return true;
  return LOW_SIGNAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Returns the next unviewed file path after `currentPath` in `paths` (wrapping around),
 * or `null` when no other unviewed file remains.
 */
export function nextUnviewedFilePath(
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

/** Summarizes how many files in the current diff have been marked viewed. */
export function diffProgressSummary(
  files: readonly { path: string }[],
  viewed: ReadonlySet<string>,
): DiffReviewProgress {
  const totalCount = files.length;
  let viewedCount = 0;
  for (const file of files) {
    if (viewed.has(file.path)) viewedCount += 1;
  }
  return {
    viewedCount,
    totalCount,
    complete: totalCount > 0 && viewedCount === totalCount,
    label: `${viewedCount}/${totalCount} reviewed`,
  };
}

/** Splits a diff path into basename and parent directory for compact list rows. */
export function splitDiffPath(path: string): { basename: string; directory: string } {
  const normalized = path.trim().replace(/\\/g, '/');
  const slashIndex = normalized.lastIndexOf('/');
  if (slashIndex < 0) {
    return { basename: normalized, directory: '' };
  }
  return {
    basename: normalized.slice(slashIndex + 1) || normalized,
    directory: normalized.slice(0, slashIndex),
  };
}

/** Picks the most meaningful line number for a tapped diff row, or null for metadata rows. */
export function diffLineNumberForSelection(line: DiffLine): number | null {
  if (line.type === 'meta') return null;
  if (line.type === 'add') return line.newLine;
  if (line.type === 'del') return line.oldLine;
  return line.newLine ?? line.oldLine;
}

/** Builds a selection payload from a diff line, returning null for non-code metadata lines. */
export function buildDiffLineSelection(path: string, line: DiffLine): DiffLineSelection | null {
  if (line.type === 'meta') return null;
  return {
    path,
    lineNumber: diffLineNumberForSelection(line),
    side: line.type,
    content: line.text,
  };
}

/** Formats a compact `path:line` reference for headers and action bars. */
export function formatDiffLineRef(selection: DiffLineSelection): string {
  return selection.lineNumber !== null
    ? `${selection.path}:${selection.lineNumber}`
    : selection.path;
}

/** Formats a line selection for clipboard copy (`path:line` + prefixed code line). */
export function formatDiffLineClipboardText(selection: DiffLineSelection): string {
  const ref = formatDiffLineRef(selection);
  const prefix = selection.side === 'add' ? '+' : selection.side === 'del' ? '-' : ' ';
  return selection.content ? `${ref}\n${prefix}${selection.content}` : ref;
}

/** Builds a Co-Pilot draft prefilled with the tapped diff line and optional run context. */
export function buildDiffLineCopilotDraft(
  selection: DiffLineSelection,
  context: DiffLineCopilotContext = {},
): string {
  const ref = formatDiffLineRef(selection);
  const prefix = selection.side === 'add' ? '+' : selection.side === 'del' ? '-' : ' ';
  const snippet = selection.content ? `${prefix}${selection.content}` : '';
  const lines = [
    `Inspect diff line ${ref}:`,
    snippet ? `\`\`\`\n${snippet}\n\`\`\`` : '',
    context.ticketOrPr ? `Ticket/PR: ${context.ticketOrPr}` : '',
    context.runId ? `Run: ${context.runId}` : '',
    context.slotId ? `Slot: ${context.slotId}` : '',
    'Explain what this change does and flag any edge cases or improvements.',
  ].filter(Boolean);
  return lines.join('\n');
}
