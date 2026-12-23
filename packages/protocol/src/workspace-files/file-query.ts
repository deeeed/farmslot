export interface FileQuery {
  /** Lowercase; a path must match every one. */
  terms: string[];
  /** 1-based; 0 when the query names no position. */
  line: number;
  column: number;
}

const POSITION = /:(\d*)(?::(\d*))?$/;

/**
 * Lowercase of the same length, so positions in it are positions in `text`. Each character is
 * folded alone, so a longer query still starts with a shorter one: `Σ`, `σ` and the `ς` that ends
 * a word are one letter, and `İ`, which would become two, stays.
 */
export function lowerSameLength(text: string): string {
  if (/^[\0-\x7f]*$/.test(text)) return text.toLowerCase();
  let lower = '';
  // By code point: some letters with two cases take two units.
  for (const letter of text) {
    const small = letter.toLowerCase();
    lower += small === 'ς' ? 'σ' : small.length === letter.length ? small : letter;
  }
  return lower;
}

/** Splits `slot view.ts:78:3` into its terms and position. A half-typed `:` is no term yet. */
export function parseFileQuery(raw: string): FileQuery {
  const text = raw.trim();
  const position = POSITION.exec(text);
  return {
    terms: lowerSameLength(position ? text.slice(0, position.index) : text)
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
