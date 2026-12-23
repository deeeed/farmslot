// What the text in the Command Bar means. Pure, so the bar and its dispatch card cannot disagree.
import {
  type FlowType,
  parseGitHubPullUrl,
  type ProjectConfig,
  type RunCreateParams,
  SLOT_LIFECYCLE,
  type SlotLifecycle,
  type SlotStatus,
} from '@farmslot/protocol';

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

type OwnedKeys = Pick<ReadonlySet<string>, 'has'>;

const NO_KEYS: OwnedKeys = new Set();
const ANY_KEY: OwnedKeys = { has: () => true };

/**
 * Tickets and pull requests named in `text`, each once, and the words around them. `GPT-5` and
 * `TEAM-7` look the same, so a bare key with one digit is a ticket only when `owned` has its project.
 */
export function parseTicketRefs(
  text: string,
  owned: OwnedKeys = NO_KEYS,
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
  | { kind: 'shell'; node: string }
  /** Nothing but tickets: the dispatch card takes the bar over. */
  | { kind: 'dispatch'; refs: TicketRef[] }
  /** Words for the lead, which may name tickets it could dispatch instead. */
  | { kind: 'chat'; text: string; refs: TicketRef[] };

const SEPARATORS = /[\s,;|•*()[\]-]|\band\b/gi;

export function commandIntent(raw: string, owned?: OwnedKeys): CommandIntent {
  const text = raw.trim();
  if (!text) return { kind: 'empty' };
  const idea = /^\/idea(?:\s+([\s\S]*))?$/i.exec(text);
  if (idea) return { kind: 'idea', text: idea[1]?.trim() ?? '' };
  if (text.startsWith('>')) return { kind: 'shell', node: text.slice(1).trim() };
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

type ProjectRefs = Pick<ProjectConfig, 'name' | 'repoUrl'> & {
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

/** How many slots of each repo the tickets may use. Tickets past them wait for one. */
export type LaneLimit = 'parallel' | 'two' | 'sequential';

export const LANE_LIMIT_COUNTS: Readonly<Record<LaneLimit, number>> = {
  parallel: Number.POSITIVE_INFINITY,
  two: 2,
  sequential: 1,
};

type LaneSlot = Pick<
  SlotStatus,
  'slot' | 'machine' | 'project' | 'lifecycle' | 'enabled' | 'missingFromPool'
>;

const LANE_ORDER: Readonly<Record<SlotLifecycle, number>> = {
  ready: 0,
  busy: 1,
  held: 2,
  manual: 3,
  disabled: 4,
};

/** Slots a lane may use, idle ones first. Empty when the project has none on that machine. */
export function laneSlots(
  slots: readonly LaneSlot[],
  project: string,
  machine: string,
  limit: LaneLimit,
): string[] {
  return slots
    .filter(
      (slot) =>
        slot.project === project &&
        (!machine || slot.machine === machine) &&
        slot.enabled &&
        !slot.missingFromPool &&
        slot.lifecycle !== SLOT_LIFECYCLE.disabled &&
        slot.lifecycle !== SLOT_LIFECYCLE.manual,
    )
    .sort(
      (a, b) =>
        LANE_ORDER[a.lifecycle] - LANE_ORDER[b.lifecycle] || a.slot.localeCompare(b.slot, 'en'),
    )
    .slice(0, LANE_LIMIT_COUNTS[limit])
    .map((slot) => slot.slot);
}

export interface LaneChoices {
  /** Overrides what the tickets themselves say; empty keeps it. */
  project: string;
  machine: string;
  limit: LaneLimit;
  jiraFlow: Extract<FlowType, 'fix-bug' | 'dev'>;
  prFlow: Extract<FlowType, 'review-pr' | 'pr-complete'>;
  runner?: string;
  model?: string;
  effort?: string;
}

export type Lane = { ref: TicketRef; project: string } & (
  | { params: RunCreateParams; problem?: undefined }
  | { params?: undefined; problem: string }
);

/** One `run.create` per ticket, or why that ticket cannot start. */
export function planLanes(
  refs: readonly TicketRef[],
  choices: LaneChoices,
  projects: readonly ProjectRefs[],
  slots: readonly LaneSlot[],
): Lane[] {
  return refs.map((ref) => {
    const project = choices.project || projectForRef(ref, projects) || '';
    if (!project) return { ref, project, problem: 'Choose a project for this ticket.' };
    const flowType = ref.kind === 'pr' ? choices.prFlow : choices.jiraFlow;
    const shared = {
      flowType,
      project,
      ticketOrPr: ref.ticketOrPr,
      ...(choices.runner ? { runner: choices.runner } : {}),
      ...(choices.model ? { model: choices.model } : {}),
      ...(choices.effort ? { effort: choices.effort } : {}),
    };
    if (flowType === 'review-pr') {
      // A review reads a checkout of its own on a machine and holds no slot.
      if (!choices.machine) return { ref, project, problem: 'Choose a node for the review.' };
      if (!choices.runner || !choices.model)
        return { ref, project, problem: 'Choose a model for the review.' };
      return {
        ref,
        project,
        params: { ...shared, reviewWorkspaceTarget: { machine: choices.machine } },
      };
    }
    const allowedSlots = laneSlots(slots, project, choices.machine, choices.limit);
    if (!allowedSlots.length)
      return {
        ref,
        project,
        problem: `${project} has no slot${choices.machine ? ` on ${choices.machine}` : ''}.`,
      };
    // Any slot of the project is what a run without a limit takes anyway.
    const limited = choices.machine || choices.limit !== 'parallel';
    return { ref, project, params: { ...shared, ...(limited ? { allowedSlots } : {}) } };
  });
}
