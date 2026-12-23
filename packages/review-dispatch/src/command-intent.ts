// What a message typed in a command bar means. Pure, so a bar and its dispatch sheet cannot disagree.
import { parseGitHubPullUrl, type ProjectConfig } from '@farmslot/protocol';

export interface TicketRef {
  kind: 'jira' | 'pr';
  /** `CONF-2274`, or `owner/repo#12`. Also its key: one ticket pasted twice is one lane. */
  id: string;
  /** What the run is created with. */
  ticketOrPr: string;
}

const PR_URL = /https?:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#][^\s,;)]*)?/g;
const JIRA_URL = /https?:\/\/[^\s/]+\/browse\/([A-Z][A-Z0-9]{1,9}-\d+)(?:[/?#][^\s,;)]*)?/g;
const JIRA_KEY = /(?<![\w/-])([A-Z][A-Z0-9]{1,9})-(\d+)(?![\w-])/g;

/** The Jira project keys this farm's projects own. */
export function ownedJiraKeys(projects: readonly ProjectRefs[]): ReadonlySet<string> {
  return new Set(projects.flatMap(({ jira }) => jira?.project?.toUpperCase() ?? []));
}

export type OwnedJiraKeys = Pick<ReadonlySet<string>, 'has'>;

const NO_KEYS: OwnedJiraKeys = new Set();
const ANY_KEY: OwnedJiraKeys = { has: () => true };

/**
 * Tickets and pull requests named in `text`, each once, and the words around them. `GPT-5` and
 * `TEAM-7` look the same, so a bare key with one digit is a ticket only when `owned` has its project.
 */
export function parseTicketRefs(
  text: string,
  owned: OwnedJiraKeys = NO_KEYS,
): { refs: TicketRef[]; rest: string } {
  const found: Array<{ ref: TicketRef; at: number }> = [];
  const take = (kind: TicketRef['kind'], id: string | undefined, match: string, at: number) => {
    if (!id) return match;
    found.push({ ref: { kind, id, ticketOrPr: id }, at });
    // Keeps every later match at its place in the text.
    return ' '.repeat(match.length);
  };
  const rest = text
    .replace(PR_URL, (match, at: number) => take('pr', parseGitHubPullUrl(match)?.ref, match, at))
    .replace(JIRA_URL, (match, key: string, at: number) => take('jira', key, match, at))
    .replace(JIRA_KEY, (match, project: string, number: string, at: number) =>
      take('jira', number.length > 1 || owned.has(project) ? match : undefined, match, at),
    );
  const refs = new Map<string, TicketRef>();
  for (const { ref } of found.sort((a, b) => a.at - b.at))
    if (!refs.has(ref.id)) refs.set(ref.id, ref);
  return { refs: [...refs.values()], rest };
}

export type CommandIntent =
  | { kind: 'empty' }
  | { kind: 'idea'; text: string }
  /** Nothing but tickets: one run each. */
  | { kind: 'dispatch'; refs: TicketRef[] }
  /** Words for the lead, which may name tickets it could dispatch instead. */
  | { kind: 'chat'; text: string; refs: TicketRef[] };

const SEPARATORS = /[\s,;|•*()[\]-]|\band\b/gi;

export function commandIntent(raw: string, owned?: OwnedJiraKeys): CommandIntent {
  const text = raw.trim();
  if (!text) return { kind: 'empty' };
  const idea = /^\/idea(?:\s+([\s\S]*))?$/i.exec(text);
  if (idea) return { kind: 'idea', text: idea[1]?.trim() ?? '' };
  const { refs, rest } = parseTicketRefs(text, owned);
  if (refs.length && !rest.replace(SEPARATORS, '')) return { kind: 'dispatch', refs };
  return { kind: 'chat', text, refs };
}

/** Whether `text` is words only as long as no project owns its keys, such as `TEAM-7`. */
export function mayBeTickets(text: string): boolean {
  return commandIntent(text).kind === 'chat' && commandIntent(text, ANY_KEY).kind === 'dispatch';
}

/** The pasted list again, without one of its tickets. */
export function withoutTicket(intent: CommandIntent, id: string): string {
  if (intent.kind !== 'dispatch') return '';
  return intent.refs
    .filter((ref) => ref.id !== id)
    .map((ref) =>
      ref.kind === 'pr' ? `https://github.com/${ref.id.replace('#', '/pull/')}` : ref.id,
    )
    .join(' ');
}

export type ProjectRefs = Pick<ProjectConfig, 'name' | 'repoUrl'> & {
  ci?: { repo?: string };
  jira?: { project?: string };
};

function repoOf(url: string): string {
  return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1] ?? url;
}

/** The one project a ticket belongs to; undefined when none or several claim it. */
export function projectForRef(
  ref: TicketRef,
  projects: readonly ProjectRefs[],
): string | undefined {
  const [scope = ''] = ref.id.split(ref.kind === 'pr' ? '#' : '-');
  const matches = projects.filter((project) =>
    ref.kind === 'jira'
      ? project.jira?.project?.toUpperCase() === scope
      : [project.ci?.repo ?? '', repoOf(project.repoUrl ?? '')].some(
          (repo) => repo.toLowerCase() === scope.toLowerCase(),
        ),
  );
  return matches.length === 1 ? matches[0]?.name : undefined;
}
