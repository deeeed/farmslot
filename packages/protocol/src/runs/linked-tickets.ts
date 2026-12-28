import type { Run, RunTicketData } from '../contracts/runs.js';
import { githubPullUrl, parseGitHubPullUrl, parseGitHubRef } from '../integrations/github-ref.js';

export const EXACT_JIRA_KEY = /^[A-Z][A-Z0-9]*-\d+$/;

export interface RunTicketSource {
  ticketOrPr: string;
  ticketData?: Pick<RunTicketData, 'jiraKey' | 'linkedTickets'>;
  linkedTicketRefs?: string[];
  links?: Run['links'];
}

/** Validate operator additions before any metadata write. */
export function normalizeRunLinkedTicketRefs(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error('Linked tickets must be a list of Jira keys.');
  const refs: string[] = [];
  for (const value of input) {
    if (typeof value !== 'string') throw new Error('Linked tickets must be Jira keys.');
    const ref = value.trim().toUpperCase();
    if (!EXACT_JIRA_KEY.test(ref)) throw new Error(`Use a Jira key such as TEAM-123: ${value}`);
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** Parse the additional-ticket editor identically on web and native. */
export function parseRunLinkedTicketRefs(draft: string): string[] {
  const text = draft.trim();
  return normalizeRunLinkedTicketRefs(text ? text.split(/[\s,]+/) : []);
}

/** Explicit source and operator refs; prose never adds ticket identities. */
export function runLinkedTicketRefs(run: RunTicketSource): string[] {
  const ticket = run.ticketData;
  const values = [
    run.ticketOrPr,
    ticket?.jiraKey,
    ...(ticket?.linkedTickets?.map((t) => t.ref) ?? []),
  ];
  const canonical = values.flatMap((value) =>
    value && EXACT_JIRA_KEY.test(value.toUpperCase()) ? [value.toUpperCase()] : [],
  );
  return [...new Set([...canonical, ...(run.linkedTicketRefs ?? [])])];
}

export interface LinkedRunTicketView {
  ref: string;
  url: string | null;
  /** The recorded ticket's summary when this run fetched it, else null. */
  title: string | null;
  /**
   * True when the fetched key, a recorded linked ticket or an operator names this
   * ref, as opposed to it only matching the Jira key shape of `ticketOrPr`.
   */
  named: boolean;
  operatorAdded: boolean;
}
export interface RunLinkedTicketsView {
  tickets: LinkedRunTicketView[];
  operatorRefs: string[];
  pr: { label: string; url: string } | null;
  references: Pick<LinkedRunTicketView, 'ref' | 'url'>[];
}

/** Thin web/native renderers share ticket identities, destinations and edit values. */
export function runLinkedTicketsView(run: RunTicketSource): RunLinkedTicketsView {
  const operatorRefs = run.linkedTicketRefs ?? [];
  const recorded = run.ticketData?.linkedTickets ?? [];
  const urls = [
    ...recorded.map((ticket) => ticket.url),
    ...(run.links?.map((link) => link.url) ?? []),
  ];
  const browseRoot = urls
    .map((url) => url.match(/^(https?:\/\/[^?#]+\/browse\/)[A-Z][A-Z0-9]*-\d+(?:[?#].*)?$/i)?.[1])
    .find(Boolean);
  const pr = run.links?.find((link) => link.label === 'PR' && /^https?:\/\//.test(link.url));
  // A ref is a ticket this run names only when the fetched key, a recorded
  // linked ticket or an operator says so. `ticketOrPr` alone is not enough: a
  // backlog run's MANUAL-000124 matches the Jira key shape, and treating it as a
  // ticket publishes a dead browse URL. This is the one place that policy lives.
  const named = new Set(
    [run.ticketData?.jiraKey, ...recorded.map((ticket) => ticket.ref), ...operatorRefs].flatMap(
      (value) => (value ? [value.toUpperCase()] : []),
    ),
  );
  const tickets = runLinkedTicketRefs(run).map((ref) => {
    const entry = recorded.find((ticket) => ticket.ref.toUpperCase() === ref);
    return {
      ref,
      url:
        (entry && /^https?:\/\//.test(entry.url) ? entry.url : undefined) ??
        (browseRoot ? `${browseRoot}${ref}` : null),
      title: entry?.title || null,
      named: named.has(ref),
      operatorAdded: operatorRefs.includes(ref),
    };
  });
  const sourcePr = parseGitHubRef(run.ticketOrPr) ?? parseGitHubPullUrl(run.ticketOrPr);
  const references: RunLinkedTicketsView['references'] = tickets.map(({ ref, url }) => ({
    ref,
    url,
  }));
  if (sourcePr) references.unshift({ ref: sourcePr.ref, url: githubPullUrl(sourcePr) });
  else if (!tickets.some((ticket) => ticket.ref === run.ticketOrPr.toUpperCase()))
    references.unshift({ ref: run.ticketOrPr, url: null });
  if (pr && !sourcePr) references.push({ ref: 'PR ↗', url: pr.url });
  return {
    tickets,
    operatorRefs,
    pr: pr ? { label: 'PR', url: pr.url } : null,
    references,
  };
}
