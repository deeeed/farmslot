import {
  FileSearch,
  type FileSearchPaths,
  indexOfPath,
  parseFileQuery,
} from '@farmslot/protocol/workspace-files';

const MAX_ROWS = 100;

export interface FileRow {
  path: string;
  /** Matched characters of `path`, ascending. */
  positions: readonly number[];
  note?: 'recent' | 'changed';
}

export interface FileRows {
  rows: FileRow[];
  /** Every file that matched, not only the rows. */
  total: number;
  /** 0 when the query names none. */
  line: number;
  column: number;
}

/** What one open file list shows for its query. */
export class FilePicker {
  private search?: { from: readonly string[]; files: FileSearch };

  constructor(
    private readonly index: {
      readonly paths: readonly string[];
      readonly files: FileSearchPaths;
      /** Whether `paths` is every file there is. */
      readonly complete: boolean;
    },
    private readonly recent: readonly string[],
    private changed: readonly string[],
  ) {}

  /** Changed files read after the list opened. */
  setChanged(changed: readonly string[]): void {
    this.changed = changed;
    this.search = undefined;
  }

  rows(raw: string): FileRows {
    const { terms, line, column } = parseFileQuery(raw);
    if (!terms.length) {
      const rows = this.unqueried();
      return { rows, total: rows.length, line, column };
    }
    const from = this.index.paths;
    if (this.search?.from !== from) {
      const context = { recent: this.recent, changed: this.changed };
      this.search = { from, files: new FileSearch(this.index.files, context, MAX_ROWS) };
    }
    const found = this.search.files.search(raw);
    return { rows: found.matches, total: found.total, line, column };
  }

  /** Before a query: recent files, then changed ones. */
  private unqueried(): FileRow[] {
    const notes = new Map<string, FileRow['note']>();
    for (const path of this.recent) notes.set(path, 'recent');
    for (const path of this.changed) if (!notes.has(path)) notes.set(path, 'changed');
    const { complete, paths } = this.index;
    // A recent file may be deleted by now.
    const present = [...notes].filter(([path]) => !complete || indexOfPath(paths, path) >= 0);
    return present.slice(0, MAX_ROWS).map(([path, note]) => ({ path, note, positions: [] }));
  }
}

/** `text` split where the highlight starts and ends. */
export function highlightRuns(
  text: string,
  offset: number,
  positions: readonly number[],
): Array<{ text: string; matched: boolean }> {
  const matched = new Set(positions);
  const runs: Array<{ text: string; matched: boolean }> = [];
  for (let index = 0; index < text.length; index++) {
    const hit = matched.has(offset + index);
    const last = runs.at(-1);
    if (last?.matched === hit) last.text += text[index];
    else runs.push({ text: text[index], matched: hit });
  }
  return runs;
}
