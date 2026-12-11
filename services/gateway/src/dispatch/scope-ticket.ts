/**
 * Which tickets a PR names as its scope. Dispatch and operator refs come first; then a
 * ticket the PR closes or fixes, then Refs lines, then other mentions. A key the PR marks
 * as follow-up, related or tracking other work is never its scope.
 */

import { runLinkedTicketRefs, type RunTicketData, type RunTicketSource } from '@farmslot/protocol';

/** Scope sources, strongest first. */
export type ScopeTicketSource = 'dispatch' | 'closes' | 'refs' | 'mention';

export interface ScopeTicketChoice {
  key: string;
  source: ScopeTicketSource;
  /** Plain-language reason, e.g. "the PR body closes or fixes it". */
  reason: string;
}

export interface ScopeTicketSelection {
  /** Scope keys, strongest source first. */
  keys: string[];
  chosen: ScopeTicketChoice[];
  skipped: Array<{ key: string; reason: string }>;
}

export interface ScopeTicketField {
  /** Shown in reasons: "PR title", "PR body", "branch name". */
  name: string;
  text: string | null | undefined;
}

export interface SelectScopeTicketsInput {
  /** Dispatch or operator refs; the PR text never skips them. */
  explicitKeys?: readonly string[];
  fields: readonly ScopeTicketField[];
  /** Global pattern whose first capture group is the key; without one, fields are not read. */
  pattern?: RegExp;
  /** Returns the canonical key, or null to ignore the match. */
  normalize: (raw: string) => string | null;
}

const RANK: Record<ScopeTicketSource, number> = { dispatch: 0, closes: 1, refs: 2, mention: 3 };
// Optional markdown link label or bracket between the keyword and the key.
const LINK_LEAD = String.raw`\s*:?\s*(?:\[[^\]\n]*\]\(|\[)?$`;
const CLOSES_BEFORE = new RegExp(
  String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)${LINK_LEAD}`,
  'i',
);
const REFS_BEFORE = new RegExp(String.raw`\b(?:refs?|references?)${LINK_LEAD}`, 'i');
const REFS_LINE = /^\W*(?:refs?|references?)\s*:/i;
const FOLLOW_UP_CLAUSE =
  /\bfollow[- ]?ups?\b|\brelate[sd]?\s+(?:to|tickets?|issues?|work)\b|\brelated\s*:|\btracked\s+(?:in|by)\b|\bsee\s+also\b/i;
const TRACKS_BEFORE = new RegExp(String.raw`\btracks${LINK_LEAD}`, 'i');
// "a separate PR will fix ABC-7" names other work as the closer; "this PR, built on another PR,
// fixes ABC-7" does not. "resolve ABC-7 separately" defers the close.
const OTHER_WORK_CLOSES = new RegExp(
  String.raw`\b(?:separate|later|another|other|future|next|subsequent)\s+(?:PRs?|pull\s+requests?|changes?|commits?|work)\s+(?:(?:will|would|should|shall|can|could|may|might|must|is\s+going\s+to)\s+)?(?:close|fix|resolve)\w*${LINK_LEAD}`,
  'i',
);
// After the key, skip a Markdown link's "](url)" before looking for the deferral.
const DEFERRED_AFTER = /^(?:\]\([^)\s]*\))?[\])\s]*(?:separately|later)\b/i;
const FOLLOW_UP_AFTER =
  /^[\])\s:—–-]*(?:tracks\b|tracked\s+(?:in|by)\b|is\s+(?:a\s+)?follow[- ]?up\b)/i;
const FOLLOW_UP_HEADING = /\bfollow[- ]?ups?\b|\brelated\b|\bsee\s+also\b/i;
const HEADING = /^\s{0,3}(?:#{1,6}\s+(.*)|\*\*([^*\n]+)\*\*:?)\s*$/;

type Mention =
  | { kind: 'scope'; source: ScopeTicketSource; reason: string }
  | { kind: 'skip'; reason: string };

function nearestHeading(text: string, lineStart: number): string | null {
  const lines = text.slice(0, lineStart).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const heading = HEADING.exec(lines[i]!);
    if (heading) return heading[1] ?? heading[2] ?? null;
  }
  return null;
}

function classifyMention(field: string, text: string, start: number, end: number): Mention {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', end);
  // A bare key inside a tracker link reads as the link: drop the URL before it.
  const before = text.slice(lineStart, start).replace(/https?:\/\/\S*$/, '');
  const after = text.slice(end, lineEnd === -1 ? undefined : lineEnd);
  // The clause is the text since the last sentence break on this line.
  const clause = before.split(/[.;!?](?:\s|$)/).at(-1) ?? before;
  if (FOLLOW_UP_CLAUSE.test(clause) || TRACKS_BEFORE.test(before) || FOLLOW_UP_AFTER.test(after))
    return { kind: 'skip', reason: `the ${field} marks it as follow-up or related work` };
  if (CLOSES_BEFORE.test(before)) {
    if (OTHER_WORK_CLOSES.test(before) || DEFERRED_AFTER.test(after))
      return { kind: 'skip', reason: `the ${field} says other work will close it` };
    return { kind: 'scope', source: 'closes', reason: `the ${field} closes or fixes it` };
  }
  const heading = nearestHeading(text, lineStart);
  if (heading && FOLLOW_UP_HEADING.test(heading))
    return { kind: 'skip', reason: `the ${field} lists it under "${heading.trim()}"` };
  if (REFS_BEFORE.test(before) || REFS_LINE.test(before))
    return { kind: 'scope', source: 'refs', reason: `the ${field} lists it as Refs` };
  return { kind: 'scope', source: 'mention', reason: `the ${field} mentions it` };
}

export function selectScopeTickets(input: SelectScopeTicketsInput): ScopeTicketSelection {
  const best = new Map<string, ScopeTicketChoice & { order: number }>();
  const skipped = new Map<string, string>();
  let order = 0;
  const offer = (choice: ScopeTicketChoice) => {
    const previous = best.get(choice.key);
    if (!previous || RANK[choice.source] < RANK[previous.source])
      best.set(choice.key, { ...choice, order: previous?.order ?? order++ });
  };

  const explicit = new Set<string>();
  for (const raw of input.explicitKeys ?? []) {
    const key = input.normalize(raw);
    if (!key) continue;
    explicit.add(key);
    offer({ key, source: 'dispatch', reason: 'the dispatch names it' });
  }
  const { pattern } = input;
  for (const field of input.fields) {
    if (!field.text || !pattern) continue;
    for (const match of field.text.matchAll(pattern)) {
      const key = input.normalize(match[1]!);
      if (!key) continue;
      const start = match.index!;
      const mention = classifyMention(field.name, field.text, start, start + match[0].length);
      if (mention.kind === 'scope') offer({ key, ...mention });
      else if (!explicit.has(key) && !skipped.has(key)) skipped.set(key, mention.reason);
    }
  }

  // A key the PR marks as follow-up anywhere is not its scope, unless it says it closes it.
  const chosen = [...best.values()]
    .filter(({ key, source }) => source === 'closes' || explicit.has(key) || !skipped.has(key))
    .sort((a, b) => RANK[a.source] - RANK[b.source] || a.order - b.order)
    .map(({ key, source, reason }) => ({ key, source, reason }));
  const kept = new Set(chosen.map(({ key }) => key));
  return {
    keys: chosen.map(({ key }) => key),
    chosen,
    skipped: [...skipped]
      .filter(([key]) => !kept.has(key))
      .map(([key, reason]) => ({ key, reason })),
  };
}

/**
 * A pattern matching every mention, bare or linked, of the keys `texts` link as
 * `<baseUrl>/browse/KEY`; undefined when none are linked. Only linked keys can be scope, but a
 * bare "Related: KEY" elsewhere still skips a linked key. Keys are `[A-Z0-9-]`, safe to join.
 */
export function linkedJiraKeyPattern(
  baseUrl: string,
  texts: ReadonlyArray<string | null | undefined>,
): RegExp | undefined {
  const base = baseUrl.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const link = new RegExp(`${base}/browse/([A-Z][A-Z0-9]*-\\d+)(?![\\w-])`, 'gi');
  const linked = new Set(
    texts.flatMap((text) => [...(text ?? '').matchAll(link)].map((m) => m[1]!.toUpperCase())),
  );
  if (linked.size === 0) return undefined;
  // A key in a link to another Jira instance is a different ticket: match only bare keys
  // (not inside any URL path, and not a link label pointing elsewhere) and links to this one.
  const keys = [...linked].join('|');
  return new RegExp(
    `(?:${base}/browse/|(?<![\\w/.:-]))(${keys})(?![A-Za-z0-9])(?!\\]\\((?!${base}/browse/))`,
    'gi',
  );
}

/** Run enrichment joins the PR body and the primary ticket's description with this. */
export const PR_TICKET_SEPARATOR = '\n\n---\n\n';

type TicketRefs = Pick<RunTicketData, 'jiraKey' | 'linkedTickets'>;

/** Ticket data without the tickets a previous PR fetch derived from the PR body. */
export function withoutPrBodyTickets<T extends TicketRefs>(
  ticketData: T | undefined,
): (Omit<T, keyof TicketRefs> & TicketRefs) | undefined {
  const derived = new Set(
    ticketData?.linkedTickets?.filter((ticket) => ticket.fromPrBody).map((ticket) => ticket.ref),
  );
  if (!ticketData || derived.size === 0) return ticketData;
  const { jiraKey, linkedTickets, ...rest } = ticketData;
  const kept = linkedTickets?.filter((ticket) => !ticket.fromPrBody) ?? [];
  return {
    ...rest,
    ...(jiraKey && !derived.has(jiraKey) ? { jiraKey } : {}),
    ...(kept.length > 0 ? { linkedTickets: kept } : {}),
  };
}

/** The run's dispatch and operator ticket refs, without keys a PR fetch took from the PR body. */
export function dispatchTicketRefs(run: RunTicketSource): string[] {
  return runLinkedTicketRefs({ ...run, ticketData: withoutPrBodyTickets(run.ticketData) });
}

/** One line for logs and the review's ticket context. */
export function describeScopeTicketSelection(selection: ScopeTicketSelection): string {
  const chosen = selection.chosen.map(({ key, reason }) => `${key} (${reason})`);
  const skipped = selection.skipped.map(({ key, reason }) => `${key} (${reason})`);
  return [
    chosen.length ? `scope ticket ${chosen.join(', ')}` : 'no scope ticket',
    ...(skipped.length ? [`skipped ${skipped.join(', ')}`] : []),
  ].join('; ');
}
