export interface FileQuery {
  /** Lowercase; a path must match every one. */
  terms: string[];
  /** 1-based; 0 when the query names no position. */
  line: number;
  column: number;
}

const POSITION = /:(\d*)(?::(\d*))?$/;

/** Splits `slot view.ts:78:3` into its terms and position. A half-typed `:` is no term yet. */
export function parseFileQuery(raw: string): FileQuery {
  const text = raw.trim();
  const position = POSITION.exec(text);
  return {
    terms: (position ? text.slice(0, position.index) : text)
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean),
    line: Number(position?.[1] || 0),
    column: Number(position?.[2] || 0),
  };
}

export interface FileMention {
  /** Where the `@` is. */
  start: number;
  /** The caret, where the word ends. */
  end: number;
  query: string;
}

/** The `@word` the caret is at the end of. `@` counts only at the start of a word. */
export function fileMentionAt(text: string, caret: number): FileMention | undefined {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!match || /\S/.test(text.charAt(caret))) return undefined;
  return { start: caret - match[1].length - 1, end: caret, query: match[1] };
}
