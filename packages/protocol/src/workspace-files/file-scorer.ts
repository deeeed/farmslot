// Fuzzy file search over a workspace index. Pure: no DOM, no I/O.
//
// 1. A 32-bit character mask rejects most paths without reading them.
// 2. A cheap right-to-left score keeps the best `limit` in a heap.
// 3. An alignment pass orders those and picks the characters to highlight.
// 4. A query that only grew searches the previous matches.
import { parseFileQuery } from './file-query.js';

export const FILE_SEARCH_LIMIT = 100;

const WEIGHT = {
  segmentStart: 10,
  separator: 8,
  camelCase: 7,
  consecutive: 14,
  filename: 6,
  wholeInFilename: 20,
  exactFilename: 60,
  exactStem: 40,
  changed: 12,
  recent: 24,
  recentStep: 2,
  recentMinimum: 4,
} as const;

export interface FileSearchPaths {
  /** Sorted by UTF-16 code unit, as the index lists them. */
  readonly paths: readonly string[];
  readonly lower: readonly string[];
  readonly masks: Uint32Array;
  /** Where each filename starts. */
  readonly names: Uint32Array;
}

export interface FileSearchContext {
  /** Changed in Git. */
  changed?: readonly string[];
  /** Newest first. */
  recent?: readonly string[];
}

export interface FileSearchMatch {
  path: string;
  score: number;
  /** Matched characters of `path`, ascending. */
  positions: number[];
}

export interface FileSearchResult {
  matches: FileSearchMatch[];
  /** Every path that matched, not only those returned. */
  total: number;
  line: number;
  column: number;
}

const SLASH = 47;

function characterBit(code: number): number {
  if (code >= 97 && code <= 122) return 1 << (code - 97);
  if (code >= 48 && code <= 57) return 1 << 26;
  if (code === SLASH) return 1 << 27;
  if (code === 46) return 1 << 28;
  if (code === 45 || code === 95) return 1 << 29;
  return code < 128 ? 1 << 30 : 1 << 31;
}

function characterMask(lower: string): number {
  let mask = 0;
  for (let index = 0; index < lower.length; index++) mask |= characterBit(lower.charCodeAt(index));
  return mask >>> 0;
}

/** Lowercase without moving a character: a few, such as `İ`, lowercase to two code units. */
function lowerSameLength(path: string): string {
  const lower = path.toLowerCase();
  if (lower.length === path.length) return lower;
  return path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function prepareFileSearch(paths: readonly string[]): FileSearchPaths {
  const lower = new Array<string>(paths.length);
  const masks = new Uint32Array(paths.length);
  const names = new Uint32Array(paths.length);
  for (let index = 0; index < paths.length; index++) {
    lower[index] = lowerSameLength(paths[index]);
    masks[index] = characterMask(lower[index]);
    names[index] = paths[index].lastIndexOf('/') + 1;
  }
  return { paths, lower, masks, names };
}

/** What a match at `position` earns, apart from following the previous match. */
function positionScore(path: string, position: number, nameStart: number): number {
  const inName = position >= nameStart ? WEIGHT.filename : 0;
  const before = position === 0 ? SLASH : path.charCodeAt(position - 1);
  if (before === SLASH) return WEIGHT.segmentStart + inName;
  if (before === 45 || before === 95 || before === 46) return WEIGHT.separator + inName;
  const code = path.charCodeAt(position);
  const camel = code >= 65 && code <= 90 && !(before >= 65 && before <= 90);
  return (camel ? WEIGHT.camelCase : 0) + inName;
}

/** What a term wholly inside the filename earns. */
function filenameScore(lower: string, nameStart: number, term: string): number {
  if (!lower.startsWith(term, nameStart)) return WEIGHT.wholeInFilename;
  const end = nameStart + term.length;
  if (end === lower.length) return WEIGHT.wholeInFilename + WEIGHT.exactFilename;
  const stem = lower.lastIndexOf('.');
  return WEIGHT.wholeInFilename + (stem === end ? WEIGHT.exactStem : 0);
}

/** Greedy from the right, which finds filename matches first; -1 when the term does not match. */
function quickScore(path: string, lower: string, nameStart: number, term: string): number {
  let position = lower.length;
  let previous = -1;
  let score = 0;
  for (let index = term.length - 1; index >= 0; index--) {
    position = position > 0 ? lower.lastIndexOf(term[index], position - 1) : -1;
    if (position < 0) return -1;
    score += positionScore(path, position, nameStart);
    if (position + 1 === previous) score += WEIGHT.consecutive;
    previous = position;
  }
  return position >= nameStart ? score + filenameScore(lower, nameStart, term) : score;
}

interface Alignment {
  score: number;
  positions: number[];
}

/** The best-scoring placement of `term` in `path` from `from` on. */
function alignTerm(
  path: string,
  lower: string,
  nameStart: number,
  term: string,
  from: number,
): Alignment | undefined {
  const width = lower.length - from;
  if (term.length > width) return undefined;
  // `scores[row][column]` is the best score with term character `row` matched at that column.
  const back = new Int32Array(term.length * width).fill(-1);
  let above = new Float64Array(width).fill(-Infinity);
  for (let row = 0; row < term.length; row++) {
    const current = new Float64Array(width).fill(-Infinity);
    const code = term.charCodeAt(row);
    let best = -Infinity;
    let bestColumn = -1;
    for (let column = row; column < width; column++) {
      // `best` covers columns up to two back; the one directly before earns the consecutive bonus.
      if (column >= 2 && above[column - 2] > best) {
        best = above[column - 2];
        bestColumn = column - 2;
      }
      if (lower.charCodeAt(from + column) !== code) continue;
      let base = row === 0 ? 0 : best;
      let link = row === 0 ? -1 : bestColumn;
      if (row > 0 && column >= 1 && above[column - 1] + WEIGHT.consecutive >= base) {
        base = above[column - 1] + WEIGHT.consecutive;
        link = column - 1;
      }
      if (base === -Infinity) continue;
      current[column] = base + positionScore(path, from + column, nameStart);
      back[row * width + column] = link;
    }
    above = current;
  }
  let end = -1;
  for (let column = 0; column < width; column++)
    if (above[column] > (end < 0 ? -Infinity : above[end])) end = column;
  if (end < 0) return undefined;
  const score = above[end];
  const positions = new Array<number>(term.length);
  for (let row = term.length - 1; row >= 0; row--) {
    positions[row] = from + end;
    end = back[row * width + end];
  }
  return { score, positions };
}

function alignPath(
  path: string,
  lower: string,
  nameStart: number,
  terms: readonly string[],
): Alignment {
  let score = 0;
  const positions = new Set<number>();
  for (const term of terms) {
    const anywhere = alignTerm(path, lower, nameStart, term, 0);
    const inName = alignTerm(path, lower, nameStart, term, nameStart);
    const named = inName ? inName.score + filenameScore(lower, nameStart, term) : -Infinity;
    const best = inName && named >= (anywhere?.score ?? -Infinity) ? inName : anywhere;
    if (!best) continue;
    score += best === inName ? named : best.score;
    for (const position of best.positions) positions.add(position);
  }
  return { score, positions: [...positions].sort((left, right) => left - right) };
}

function indexOfPath(paths: readonly string[], path: string): number {
  let low = 0;
  let high = paths.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (paths[middle] === path) return middle;
    if (paths[middle] < path) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

function contextBoosts(paths: readonly string[], context: FileSearchContext): Uint8Array {
  const boosts = new Uint8Array(paths.length);
  for (const path of new Set(context.changed)) {
    const index = indexOfPath(paths, path);
    if (index >= 0) boosts[index] += WEIGHT.changed;
  }
  [...new Set(context.recent)].forEach((path, place) => {
    const index = indexOfPath(paths, path);
    if (index >= 0)
      boosts[index] += Math.max(WEIGHT.recentMinimum, WEIGHT.recent - WEIGHT.recentStep * place);
  });
  return boosts;
}

/** Keeps the best `limit` paths; the worst kept is at the root. */
class BestPaths {
  readonly indexes: number[] = [];
  private readonly scores: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly paths: readonly string[],
  ) {}

  add(index: number, score: number): void {
    if (this.indexes.length < this.limit) {
      this.indexes.push(index);
      this.scores.push(score);
      this.rise(this.indexes.length - 1);
    } else if (this.worse(this.indexes[0], this.scores[0], index, score)) {
      this.indexes[0] = index;
      this.scores[0] = score;
      this.sink();
    }
  }

  private worse(left: number, leftScore: number, right: number, rightScore: number): boolean {
    if (leftScore !== rightScore) return leftScore < rightScore;
    const byLength = this.paths[left].length - this.paths[right].length;
    return byLength ? byLength > 0 : left > right;
  }

  private below(left: number, right: number): boolean {
    return this.worse(
      this.indexes[left],
      this.scores[left],
      this.indexes[right],
      this.scores[right],
    );
  }

  private swap(left: number, right: number): void {
    [this.indexes[left], this.indexes[right]] = [this.indexes[right], this.indexes[left]];
    [this.scores[left], this.scores[right]] = [this.scores[right], this.scores[left]];
  }

  private rise(at: number): void {
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!this.below(at, parent)) return;
      this.swap(at, parent);
      at = parent;
    }
  }

  private sink(): void {
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      if (left >= this.indexes.length) return;
      const right = left + 1;
      const child = right < this.indexes.length && this.below(right, left) ? right : left;
      if (!this.below(child, at)) return;
      this.swap(child, at);
      at = child;
    }
  }
}

function onlyGrew(previous: readonly string[], next: readonly string[]): boolean {
  return (
    previous.length > 0 &&
    next.length >= previous.length &&
    previous.every((term, index) => next[index].startsWith(term))
  );
}

/** One search box over one list. */
export class FileSearch {
  private readonly boosts: Uint8Array;
  private terms: readonly string[] = [];
  private matched: Uint32Array = new Uint32Array(0);
  /** Paths the last search read past the previous matches it could reuse. */
  scanned = 0;

  constructor(
    private readonly files: FileSearchPaths,
    context: FileSearchContext = {},
    private readonly limit = FILE_SEARCH_LIMIT,
  ) {
    this.boosts = contextBoosts(files.paths, context);
  }

  search(raw: string): FileSearchResult {
    const { terms, line, column } = parseFileQuery(raw);
    if (!terms.length) {
      this.terms = [];
      this.matched = new Uint32Array(0);
      this.scanned = 0;
      return { matches: [], total: 0, line, column };
    }
    const best = this.scan(terms);
    const matches = best.indexes.map((index): FileSearchMatch => {
      const path = this.files.paths[index];
      const aligned = alignPath(path, this.files.lower[index], this.files.names[index], terms);
      return {
        path,
        score: aligned.score + this.boosts[index],
        positions: aligned.positions,
      };
    });
    matches.sort(
      (left, right) =>
        right.score - left.score ||
        left.path.length - right.path.length ||
        (left.path < right.path ? -1 : 1),
    );
    return { matches, total: this.matched.length, line, column };
  }

  private scan(terms: readonly string[]): BestPaths {
    const { paths, lower, masks, names } = this.files;
    const candidates = onlyGrew(this.terms, terms) ? this.matched : undefined;
    const count = candidates?.length ?? paths.length;
    const mask = terms.reduce((bits, term) => bits | characterMask(term), 0) >>> 0;
    const matched = new Uint32Array(count);
    const best = new BestPaths(this.limit, paths);
    let total = 0;
    for (let at = 0; at < count; at++) {
      const index = candidates ? candidates[at] : at;
      if ((masks[index] & mask) >>> 0 !== mask) continue;
      let score = this.boosts[index];
      for (const term of terms) {
        const termScore = quickScore(paths[index], lower[index], names[index], term);
        if (termScore < 0) {
          score = -1;
          break;
        }
        score += termScore;
      }
      if (score < 0) continue;
      matched[total++] = index;
      best.add(index, score);
    }
    this.terms = terms;
    this.matched = matched.subarray(0, total);
    this.scanned = count;
    return best;
  }
}
