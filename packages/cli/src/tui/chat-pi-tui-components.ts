// chat-pi-tui-components.ts — Reusable `@earendil-works/pi-tui` themes, slash autocomplete,
// bordered banners, and full-name fuzzy session picker for `farmslot chat`.

import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type Component,
  type EditorTheme,
  fuzzyFilter,
  getKeybindings,
  type MarkdownTheme,
  type SelectListTheme,
  Text,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';

import { sanitizeTerminalText } from '../commands/chat-model.js';

import { CHAT_SLASH_COMMANDS, type ChatPickerEntry } from './chat-view-model.js';

// Always emit SGR sequences inside pi-tui components (unlike cli/colors.ts which gates on
// process.stdout.isTTY); pi-tui manages ANSI resets and differential terminal output.
function sgr(code: string, text: string): string {
  return `\x1b[${code}m${text}\x1b[0m`;
}

export const ansi = {
  bold: (t: string) => sgr('1', t),
  dim: (t: string) => sgr('2', t),
  italic: (t: string) => sgr('3', t),
  underline: (t: string) => sgr('4', t),
  inverse: (t: string) => sgr('7', t),
  strikethrough: (t: string) => sgr('9', t),
  red: (t: string) => sgr('31', t),
  green: (t: string) => sgr('32', t),
  yellow: (t: string) => sgr('33', t),
  blue: (t: string) => sgr('34', t),
  magenta: (t: string) => sgr('35', t),
  cyan: (t: string) => sgr('36', t),
  gray: (t: string) => sgr('90', t),
  boldCyan: (t: string) => sgr('1;36', t),
  boldGreen: (t: string) => sgr('1;32', t),
  boldYellow: (t: string) => sgr('1;33', t),
  boldRed: (t: string) => sgr('1;31', t),
  boldMagenta: (t: string) => sgr('1;35', t),
};

/** A user message under its styled label, continuation lines indented. */
export function userMessageText(label: string, text: string): Text {
  const lines = sanitizeTerminalText(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line, idx) => (idx === 0 ? `${label} ${line}` : `  ${line}`));
  return new Text(lines.join('\n'), 1, 0);
}

export const CHAT_SELECT_LIST_THEME: SelectListTheme = {
  selectedPrefix: (t) => ansi.boldCyan(t),
  selectedText: (t) => ansi.inverse(t),
  description: (t) => ansi.dim(t),
  scrollInfo: (t) => ansi.dim(t),
  noMatch: (t) => ansi.dim(t),
};

export const CHAT_EDITOR_THEME: EditorTheme = {
  borderColor: (t) => ansi.gray(t),
  selectList: CHAT_SELECT_LIST_THEME,
};

export const CHAT_MARKDOWN_THEME: MarkdownTheme = {
  heading: (t) => ansi.boldCyan(t),
  link: (t) => ansi.cyan(ansi.underline(t)),
  linkUrl: (t) => ansi.dim(t),
  code: (t) => ansi.yellow(t),
  codeBlock: (t) => ansi.green(t),
  codeBlockBorder: (t) => ansi.gray(t),
  quote: (t) => ansi.italic(ansi.dim(t)),
  quoteBorder: (t) => ansi.gray(t),
  hr: (t) => ansi.gray(t),
  listBullet: (t) => ansi.cyan(t),
  bold: (t) => ansi.bold(t),
  italic: (t) => ansi.italic(t),
  strikethrough: (t) => ansi.strikethrough(t),
  underline: (t) => ansi.underline(t),
};

/**
 * Slash-command-only autocomplete provider for `Editor`.
 * Avoids local filesystem scans because native sessions may live on remote execution nodes.
 */
export function createChatSlashAutocompleteProvider(): AutocompleteProvider {
  return {
    async getSuggestions(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
    ): Promise<AutocompleteSuggestions | null> {
      if (cursorLine !== 0) return null;
      const beforeCursor = (lines[0] ?? '').slice(0, cursorCol);
      if (!beforeCursor.startsWith('/')) return null;

      const spaceIdx = beforeCursor.indexOf(' ');
      if (spaceIdx === -1) {
        const query = beforeCursor.slice(1).toLowerCase();
        const matches = CHAT_SLASH_COMMANDS.filter((c) => c.name.toLowerCase().startsWith(query));
        if (matches.length === 0) return null;
        return {
          prefix: beforeCursor,
          items: matches.map((c) => ({
            value: c.name,
            label: c.argumentHint ? `/${c.name} ${c.argumentHint}` : `/${c.name}`,
            description: c.description,
          })),
        };
      }

      const cmdName = beforeCursor.slice(1, spaceIdx).toLowerCase();
      const argPrefix = beforeCursor.slice(spaceIdx + 1);
      if (argPrefix.includes(' ')) return null;
      const spec = CHAT_SLASH_COMMANDS.find((c) => c.name === cmdName);
      if (!spec?.arguments?.length) return null;
      const argMatches = spec.arguments.filter((a) =>
        a.value.toLowerCase().startsWith(argPrefix.toLowerCase()),
      );
      if (argMatches.length === 0) return null;
      return {
        prefix: argPrefix,
        items: argMatches.map((a) => ({
          value: a.value,
          label: a.label,
          ...(a.description ? { description: a.description } : {}),
        })),
      };
    },
    applyCompletion(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
      item: AutocompleteItem,
      prefix: string,
    ) {
      const currentLine = lines[cursorLine] ?? '';
      const beforePrefix = currentLine.slice(0, Math.max(0, cursorCol - prefix.length));
      const afterCursor = currentLine.slice(cursorCol);
      const isCommandName = prefix.startsWith('/') && !prefix.includes(' ');
      const replacement = isCommandName ? `/${item.value} ` : item.value;
      const nextLine = `${beforePrefix}${replacement}${afterCursor}`;
      const nextLines = [...lines];
      nextLines[cursorLine] = nextLine;
      return {
        lines: nextLines,
        cursorLine,
        cursorCol: beforePrefix.length + replacement.length,
      };
    },
  };
}

/**
 * Rounded bordered banner box for stopped Co-Pilot notices, pending approvals, and questions.
 */
export class ChatBannerBox implements Component {
  private lines: string[];
  private borderColor: (s: string) => string;

  constructor(lines: string[], borderColor: (s: string) => string = ansi.yellow) {
    this.lines = lines;
    this.borderColor = borderColor;
  }

  setContent(lines: string[], borderColor?: (s: string) => string): void {
    this.lines = lines;
    if (borderColor) this.borderColor = borderColor;
  }

  invalidate(): void {
    // Stateless render
  }

  render(width: number): string[] {
    if (this.lines.length === 0) return [];
    const safeWidth = Math.max(12, width);
    const innerWidth = Math.max(4, safeWidth - 4);
    const out: string[] = [];
    out.push(this.borderColor(`╭${'─'.repeat(Math.max(1, safeWidth - 2))}╮`));
    for (const rawLine of this.lines) {
      const wrapped = wrapTextWithAnsi(rawLine, innerWidth);
      for (const part of wrapped.length > 0 ? wrapped : ['']) {
        const pad = Math.max(0, innerWidth - visibleWidth(part));
        out.push(`${this.borderColor('│')} ${part}${' '.repeat(pad)} ${this.borderColor('│')}`);
      }
    }
    out.push(this.borderColor(`╰${'─'.repeat(Math.max(1, safeWidth - 2))}╯`));
    return out;
  }
}

function statusBadgeStyle(entry: ChatPickerEntry): (t: string) => string {
  if (entry.isCopilot) {
    if (entry.isActive) return ansi.magenta;
    if (entry.copilot?.status === 'failed' || entry.copilot?.status === 'ambiguous') {
      return ansi.red;
    }
    return ansi.yellow;
  }
  if (entry.session?.state === 'idle') return ansi.green;
  if (entry.session?.state === 'running' || entry.session?.state === 'starting') return ansi.cyan;
  if (entry.session?.state === 'waiting') return ansi.yellow;
  if (entry.session?.state === 'failed') return ansi.red;
  return ansi.dim;
}

/**
 * Full-name session picker list with fuzzy filtering, Co-Pilot pinning, and mouse support.
 * Preserves full session names without arbitrary column truncation.
 */
export class ChatPickerListComponent implements Component {
  private allEntries: ChatPickerEntry[] = [];
  private filteredEntries: ChatPickerEntry[] = [];
  private filterQuery = '';
  private selectedIndex = 0;
  private rowLineRanges: Array<{ start: number; end: number; index: number }> = [];
  private rangesDirty = true;
  private lastRenderedWidth = 0;

  onSelect?: (entry: ChatPickerEntry) => void;
  onSelectionChange?: (entry: ChatPickerEntry | undefined) => void;

  setEntries(entries: ChatPickerEntry[]): void {
    const prevKey = this.filteredEntries[this.selectedIndex]?.key;
    this.allEntries = entries;
    this.applyFilter(prevKey);
  }

  setFilter(query: string): void {
    const prevKey = query.trim() ? this.filteredEntries[this.selectedIndex]?.key : undefined;
    this.filterQuery = query;
    this.applyFilter(prevKey);
  }

  resetSelection(): void {
    this.selectedIndex = 0;
  }

  getFilter(): string {
    return this.filterQuery;
  }

  getFilteredEntries(): readonly ChatPickerEntry[] {
    return this.filteredEntries;
  }

  getSelectedEntry(): ChatPickerEntry | undefined {
    return this.filteredEntries[this.selectedIndex];
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  getSelectedLineRange(width: number): { start: number; end: number } | undefined {
    if (this.filteredEntries.length === 0) return undefined;
    if (this.rangesDirty || this.lastRenderedWidth !== width) {
      this.render(width);
    }
    return this.rowLineRanges.find((r) => r.index === this.selectedIndex);
  }

  moveSelection(delta: number): void {
    if (this.filteredEntries.length === 0) return;
    const next = Math.max(0, Math.min(this.filteredEntries.length - 1, this.selectedIndex + delta));
    if (next !== this.selectedIndex) {
      this.selectedIndex = next;
      this.onSelectionChange?.(this.filteredEntries[this.selectedIndex]);
    }
  }

  private applyFilter(preserveKey?: string): void {
    const trimmed = this.filterQuery.trim();
    if (!trimmed) {
      this.filteredEntries = [...this.allEntries];
    } else {
      this.filteredEntries = fuzzyFilter(this.allEntries, trimmed, (entry) =>
        [
          entry.label,
          entry.statusLabel,
          entry.runnerModel,
          entry.executionNodeId,
          entry.slotId ?? '',
          entry.cwd,
          entry.session?.id ?? '',
        ].join(' '),
      );
    }
    if (preserveKey) {
      const idx = this.filteredEntries.findIndex((e) => e.key === preserveKey);
      this.selectedIndex = idx >= 0 ? idx : 0;
    } else {
      this.selectedIndex = Math.min(
        this.selectedIndex,
        Math.max(0, this.filteredEntries.length - 1),
      );
    }
    this.rangesDirty = true;
  }

  invalidate(): void {
    this.rangesDirty = true;
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (kb.matches(data, 'tui.select.up') || data === 'k') {
      this.moveSelection(-1);
      return;
    }
    if (kb.matches(data, 'tui.select.down') || data === 'j') {
      this.moveSelection(1);
      return;
    }
    if (kb.matches(data, 'tui.select.pageUp')) {
      this.moveSelection(-5);
      return;
    }
    if (kb.matches(data, 'tui.select.pageDown')) {
      this.moveSelection(5);
      return;
    }
    if (kb.matches(data, 'tui.select.confirm')) {
      const entry = this.getSelectedEntry();
      if (entry) this.onSelect?.(entry);
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.filteredEntries.length === 0) return undefined;
    if (event.button === 'left' && (event.type === 'press' || event.type === 'click')) {
      const hit = this.rowLineRanges.find((r) => event.y >= r.start && event.y < r.end);
      if (!hit) return undefined;
      this.selectedIndex = hit.index;
      this.onSelectionChange?.(this.filteredEntries[hit.index]);
      if (event.type === 'click') {
        const entry = this.filteredEntries[hit.index];
        if (entry) this.onSelect?.(entry);
      }
      return { handled: true, render: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    this.rowLineRanges = [];
    this.lastRenderedWidth = width;
    this.rangesDirty = false;
    const safeWidth = Math.max(24, width);
    if (this.allEntries.length === 0) {
      return [
        ansi.dim(
          '  No Farmslot Chat sessions found. Press `n` to create a new session, or `r` to refresh.',
        ),
      ];
    }
    if (this.filteredEntries.length === 0) {
      return [ansi.dim(`  No sessions match "${sanitizeTerminalText(this.filterQuery)}".`)];
    }

    const lines: string[] = [];
    for (let i = 0; i < this.filteredEntries.length; i++) {
      const entry = this.filteredEntries[i]!;
      const isSelected = i === this.selectedIndex;
      const start = lines.length;

      const label = sanitizeTerminalText(entry.label);
      const status = sanitizeTerminalText(entry.statusLabel);
      const runnerModel = sanitizeTerminalText(entry.runnerModel);
      const nodeBadge = entry.slotId
        ? `[${sanitizeTerminalText(entry.slotId)}]`
        : `node:${sanitizeTerminalText(entry.executionNodeId)}`;
      const cwd = sanitizeTerminalText(entry.cwd);

      const prefix = isSelected ? '▸ ' : '  ';
      const plainSummary = `${prefix}${label}  ${status}  ${runnerModel}  ${nodeBadge}  ${cwd}`;

      if (isSelected) {
        const wrapped = wrapTextWithAnsi(plainSummary, safeWidth);
        for (const w of wrapped) {
          const pad = Math.max(0, safeWidth - visibleWidth(w));
          lines.push(ansi.inverse(`${w}${' '.repeat(pad)}`));
        }
      } else {
        const styledLabel = entry.isCopilot ? ansi.boldMagenta(label) : ansi.bold(label);
        const styledStatus = statusBadgeStyle(entry)(status);
        const styledMeta = ansi.dim(`${runnerModel}  ${nodeBadge}  ${cwd}`);
        const styledRow = `${prefix}${styledLabel}  ${styledStatus}  ${styledMeta}`;
        lines.push(...wrapTextWithAnsi(styledRow, safeWidth));
      }

      this.rowLineRanges.push({ start, end: lines.length, index: i });
    }
    return lines;
  }
}
