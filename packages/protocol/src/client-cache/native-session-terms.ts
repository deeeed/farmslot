import type { NativeTimelineEntry } from './native-history.js';
import { nativeEntryTurns } from './native-session-bookmarks.js';

export type NativeTermKind = 'file' | 'symbol' | 'command' | 'keyword';

export interface NativeTerm {
  text: string;
  kind: NativeTermKind;
  count: number;
  /** 1 to 5, by weight within the shown terms. */
  size: number;
  /** Sequences of the first entry of each turn that uses the term, ascending. */
  matches: number[];
}

/** Characters of one message or command read for terms. */
const MAX_ENTRY_CHARS = 20_000;
const FILE_EXTENSION =
  '(?:c|cc|cpp|cs|css|go|h|html|java|js|json|jsx|kt|lock|md|mjs|cjs|mm|php|plist|py|rb|rs|scss|sh|sql|svg|swift|toml|ts|tsx|txt|xml|yaml|yml)';
const FILE = new RegExp(
  `(?:[\\w.@~-]*/)*[\\w@][\\w.@-]*\\.${FILE_EXTENSION}(?![\\w/])|(?:[\\w@-]+/){2,}[\\w@-]+`,
  'g',
);
const PATH_LIKE = /[^\s/.]*[/.]\S+/g;
const TICKED = /`([A-Za-z_$][\w$]{3,60})(?:\(\))?`/g;
const CASED = /\b(?:[a-z]+[a-z0-9]*[A-Z][\w$]*|[A-Z][a-z0-9]+[A-Z][\w$]*)\b/g;
const WORD = /[\p{L}][\p{L}\p{M}]{3,30}/gu;
const COMMAND = /^[a-z][\w.+-]{1,30}$/;
const SHELL_WORDS = new Set(
  'cd do done echo else esac exit export false for then time true while if fi set env sudo exec nohup'.split(
    ' ',
  ),
);
const STOPWORDS = new Set(
  (
    'about above after again against also although always another because been before being below between both cannot ' +
    'could doing does done down during each either else even ever every few from further have having here however into ' +
    'itself just keep like made make many maybe more most much must need needs never next none nothing once only onto ' +
    'other ours over please really same shall should since some something still such sure take than that their them then ' +
    'there these they thing things this those through thus time under until upon very want wants well were what when ' +
    'where whether which while will with within without would yeah your yours ' +
    'async await boolean break case catch class const continue default delete export false finally function import ' +
    'instanceof interface null number object private protected public return static string super switch throw true type ' +
    'typeof undefined void yield'
  ).split(' '),
);

const WEIGHTED_TOP = 40;

type TermCounts = ReadonlyMap<string, number>;

const countsByEntry = new WeakMap<NativeTimelineEntry, TermCounts>();

const termKey = (kind: NativeTermKind, text: string) => `${kind}\0${text}`;

/** A path's last part, or its last two where the last alone names every folder's file. */
function fileTerm(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/').filter(Boolean);
  const name = parts.at(-1) ?? path;
  return /^(?:index|readme|package)\./i.test(name) && parts.length > 1
    ? `${parts.at(-2)}/${name}`
    : name;
}

/** The programs a shell line runs: the first word of each part of a pipeline or `&&` list. */
function shellCommands(line: string): string[] {
  return line
    .split(/\r?\n/, 1)[0]!
    .split(/&&|\|\|?|;/)
    .flatMap((part) => {
      const word = part
        .trim()
        .split(/\s+/)
        .find((item) => !/^\w+=/.test(item) && !SHELL_WORDS.has(item) && !item.startsWith('-'));
      // `cd dir` leaves its directory, which is no program.
      if (!word || /^\s*cd\b/.test(part)) return [];
      const program = word.split('/').at(-1)!;
      return COMMAND.test(program) ? [program] : [];
    });
}

function countTerms(entry: NativeTimelineEntry): TermCounts {
  const counts = new Map<string, number>();
  const add = (kind: NativeTermKind, text: string) => {
    const key = termKey(kind, text);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  const takeFiles = (text: string) =>
    // Most words are no path; only those with a dot or slash are worth the pattern.
    text.replace(PATH_LIKE, (word) =>
      word.replace(FILE, (path) => {
        add('file', fileTerm(path));
        return ' ';
      }),
    );
  if (entry.kind === 'tool') {
    const tool = entry.event.tool;
    for (const path of tool?.paths ?? []) add('file', fileTerm(path));
    if (tool?.kind === 'command' && tool.command) {
      for (const program of shellCommands(tool.command)) add('command', program);
      if (!tool.paths?.length) takeFiles(tool.command.slice(0, MAX_ENTRY_CHARS));
    }
    return counts;
  }
  if (entry.kind !== 'user' && entry.kind !== 'assistant') return counts;
  const source = entry.text.slice(0, MAX_ENTRY_CHARS).replace(/https?:\/\/\S+/g, ' ');
  // Code in a fence names files and symbols; its words are not the conversation's.
  const prose = takeFiles(source).replace(/```[\s\S]*?(?:```|$)/g, (code) => {
    for (const [symbol] of code.matchAll(CASED)) add('symbol', symbol);
    return ' ';
  });
  const words = prose
    .replace(TICKED, (_match, symbol: string) => {
      add('symbol', symbol);
      return ' ';
    })
    .replace(CASED, (symbol) => {
      if (symbol.length >= 4) add('symbol', symbol);
      return ' ';
    });
  for (const [word] of words.matchAll(WORD)) {
    const keyword = word.toLowerCase();
    if (!STOPWORDS.has(keyword)) add('keyword', keyword);
  }
  return counts;
}

interface Tracked {
  counts: TermCounts;
  turn: number;
}

/**
 * The words a session is about, kept up to date as its timeline grows. Nothing leaves the client:
 * a term weighs its uses against how many turns use it (tf-idf over turns).
 */
export class NativeTermIndex {
  private readonly tracked = new Map<number, Tracked>();
  private readonly turnsByTerm = new Map<string, Map<number, number>>();
  private readonly turns = new Map<number, number>();
  private readonly firstEntry = new Map<number, number>();

  /**
   * Reads new and changed entries for up to `budgetMs`, so a long session never blocks a frame.
   * False means entries are left: call again.
   */
  sync(
    entries: readonly NativeTimelineEntry[],
    budgetMs = 5,
    now: () => number = () => performance.now(),
  ): boolean {
    const started = now();
    const turnOf = nativeEntryTurns(entries);
    let read = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const turn = turnOf[index]!;
      const held = this.tracked.get(entry.key);
      let counts = countsByEntry.get(entry);
      if (held && held.counts === counts && held.turn === turn) continue;
      // Every call reads at least one entry, so a slow client still gets to the end.
      if (read && now() - started >= budgetMs) return false;
      read += 1;
      if (!counts) {
        counts = countTerms(entry);
        countsByEntry.set(entry, counts);
      }
      if (held) this.change(held, -1);
      const next = { counts, turn };
      this.change(next, 1);
      this.tracked.set(entry.key, next);
      this.firstEntry.set(turn, Math.min(this.firstEntry.get(turn) ?? entry.key, entry.key));
    }
    if (this.tracked.size <= entries.length) return true;
    // Entries left the timeline while others arrived, as after a jump to the start.
    this.clear();
    return false;
  }

  top(limit = WEIGHTED_TOP): NativeTerm[] {
    const weighted = [...this.turnsByTerm].map(([key, turns]) => {
      let count = 0;
      for (const uses of turns.values()) count += uses;
      return { key, turns, count, weight: count * Math.log(1 + this.turns.size / turns.size) };
    });
    weighted.sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : 1));
    const shown = weighted.slice(0, limit);
    return shown.map(({ key, turns, count }, rank) => {
      const split = key.indexOf('\0');
      return {
        kind: key.slice(0, split) as NativeTermKind,
        text: key.slice(split + 1),
        count,
        size: 5 - Math.floor((rank * 5) / shown.length),
        matches: [...turns.keys()]
          .map((turn) => turn || (this.firstEntry.get(0) ?? 0))
          .sort((a, b) => a - b),
      };
    });
  }

  private clear(): void {
    this.tracked.clear();
    this.turnsByTerm.clear();
    this.turns.clear();
    this.firstEntry.clear();
  }

  private change({ counts, turn }: Tracked, sign: 1 | -1): void {
    const entries = (this.turns.get(turn) ?? 0) + sign;
    if (entries > 0) this.turns.set(turn, entries);
    else this.turns.delete(turn);
    for (const [key, count] of counts) {
      const turns = this.turnsByTerm.get(key) ?? new Map<number, number>();
      const uses = (turns.get(turn) ?? 0) + sign * count;
      if (uses > 0) turns.set(turn, uses);
      else turns.delete(turn);
      if (turns.size) this.turnsByTerm.set(key, turns);
      else this.turnsByTerm.delete(key);
    }
  }
}
