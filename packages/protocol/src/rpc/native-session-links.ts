// ADR-079 session hierarchy and work links: bounded contracts, canonical identity, and caps.
import type {
  NativeSessionAttributionClaim,
  NativeSessionHierarchy,
} from './native-session-hierarchy.js';
import type { NativeSessionObservableWork } from './native-session-observable-work.js';
import {
  markCreated,
  type NativeSessionPrLink,
  type NativeSessionProject,
  resolveNativeSessionRepos,
} from './native-session-repos.js';

export type * from './native-session-hierarchy.js';
export * from './native-session-repos.js';

export type NativeSessionLinkSource = 'auto' | 'manual';
export type NativeSessionPrRole = 'created' | 'pushed' | 'reviewed' | 'linked';

export interface NativeSessionTicketLink {
  /** Tracker family, such as `jira` or `github`. */
  tracker: string;
  key: string;
  url?: string;
  source: NativeSessionLinkSource;
  attachedAt: string;
}

export interface NativeSessionWorkLinks {
  project?: string;
  repo?: string;
  branch?: string;
  familyId?: string;
  prs: NativeSessionPrLink[];
  tickets: NativeSessionTicketLink[];
  runIds: string[];
  workGraphId?: string;
  workGraphNodeId?: string;
  dropIds: string[];
}

/** Caller input: `source` and `attachedAt` are server-assigned. */
export type NativeSessionPrLinkInput = Omit<
  NativeSessionPrLink,
  'source' | 'attachedAt' | 'finished'
>;
export type NativeSessionTicketLinkInput = Omit<NativeSessionTicketLink, 'source' | 'attachedAt'>;

export interface NativeSessionWorkLinksInput {
  project?: string;
  repo?: string;
  branch?: string;
  familyId?: string;
  workGraphId?: string;
  workGraphNodeId?: string;
  prs?: NativeSessionPrLinkInput[];
  tickets?: NativeSessionTicketLinkInput[];
  runIds?: string[];
  dropIds?: string[];
}

export interface NativeSessionWorkLinksRemoval {
  prs?: Array<Pick<NativeSessionPrLink, 'host' | 'repo' | 'number'>>;
  tickets?: Array<Pick<NativeSessionTicketLink, 'tracker' | 'key'>>;
  runIds?: string[];
  dropIds?: string[];
}

export interface NativeSessionLinksUpdateParams {
  sessionId: string;
  executionNodeId?: string;
  add?: NativeSessionWorkLinksInput;
  /** Removing an `auto` link records it as dismissed so auto-attachment never re-adds it. */
  remove?: NativeSessionWorkLinksRemoval;
}

export interface NativeSessionLinksUpdateResult {
  sessionId: string;
  executionNodeId: string;
  hierarchy?: NativeSessionHierarchy;
  workLinks: NativeSessionWorkLinks;
}

export const NATIVE_SESSION_LINK_CAPS = { prs: 20, tickets: 20, runIds: 50, dropIds: 50 } as const;
export const NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX = 512;
const TEXT_MAX = 200;
const URL_MAX = 512;

type LinkList = keyof typeof NATIVE_SESSION_LINK_CAPS;
const LINK_KINDS = ['prs', 'tickets', 'runIds', 'dropIds'] as const;
const SCALAR_KEYS = [
  'project',
  'repo',
  'branch',
  'familyId',
  'workGraphId',
  'workGraphNodeId',
] as const;
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HOST_RE = /^[a-z0-9.-]+$/;

class LinkValidationError extends Error {}
function fail(message: string): never {
  throw new LinkValidationError(message);
}
function capture<T>(run: () => T): Result<T> {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    if (error instanceof LinkValidationError) return { ok: false, error: error.message };
    throw error;
  }
}

export function isNativeSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string, max = TEXT_MAX): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) fail(`${name} is longer than ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) fail(`${name} must be a single line`);
  return trimmed || undefined;
}
function token(value: unknown, name: string): string {
  if (typeof value !== 'string' || !TOKEN_RE.test(value))
    fail(`${name} must be a short identifier`);
  return value;
}
function list(value: unknown, name: LinkList): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${name} must be an array`);
  return value;
}
function httpsUrl(value: unknown, name: string): string | undefined {
  const url = text(value, name, URL_MAX);
  if (url !== undefined && !/^https:\/\/[^\s]+$/.test(url)) fail(`${name} must be an https URL`);
  return url;
}

export function nativeSessionPrKey(pr: Pick<NativeSessionPrLink, 'host' | 'repo' | 'number'>) {
  return `${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
}
export function nativeSessionTicketKey(ticket: Pick<NativeSessionTicketLink, 'tracker' | 'key'>) {
  return `${ticket.tracker.toLowerCase()}:${ticket.key.toUpperCase()}`;
}
/** Canonical identity used for dedup and for `dismissedAutoLinks`. */
export function nativeSessionLinkIdentity(kind: LinkList, id: string): string {
  return `${kind}:${id}`;
}

function prInput(value: unknown): NativeSessionPrLinkInput {
  const pr = record(value, 'prs[]');
  const host = text(pr.host, 'pr.host', 253)?.toLowerCase() ?? 'github.com';
  if (!HOST_RE.test(host)) fail('pr.host must be a hostname');
  if (typeof pr.repo !== 'string' || !REPO_RE.test(pr.repo)) fail('pr.repo must be owner/name');
  if (!Number.isSafeInteger(pr.number) || (pr.number as number) <= 0)
    fail('pr.number must be a positive integer');
  const number = pr.number as number;
  const url = httpsUrl(pr.url, 'pr.url') ?? `https://${host}/${pr.repo}/pull/${number}`;
  const role = pr.role;
  if (role !== undefined && !['created', 'pushed', 'reviewed', 'linked'].includes(role as string))
    fail('pr.role must be created, pushed, reviewed, or linked');
  const branch = text(pr.branch, 'pr.branch');
  return {
    host,
    repo: pr.repo,
    number,
    url,
    ...(branch ? { branch } : {}),
    ...(role ? { role: role as NativeSessionPrRole } : {}),
  };
}

function ticketInput(value: unknown): NativeSessionTicketLinkInput {
  const ticket = record(value, 'tickets[]');
  const url = httpsUrl(ticket.url, 'ticket.url');
  return {
    tracker: token(ticket.tracker, 'ticket.tracker'),
    key: token(ticket.key, 'ticket.key'),
    ...(url ? { url } : {}),
  };
}

function parseInput(value: unknown, name: string): NativeSessionWorkLinksInput {
  const input = record(value, name);
  const known = new Set<string>([...SCALAR_KEYS, 'prs', 'tickets', 'runIds', 'dropIds']);
  const unknown = Object.keys(input).find((key) => !known.has(key));
  if (unknown) fail(`${name}.${unknown} is not a work link field`);
  const parsed: NativeSessionWorkLinksInput = {};
  for (const key of SCALAR_KEYS) {
    const scalar = text(input[key], `${name}.${key}`);
    if (scalar) parsed[key] = scalar;
  }
  const prs = list(input.prs, 'prs').map(prInput);
  const tickets = list(input.tickets, 'tickets').map(ticketInput);
  const runIds = list(input.runIds, 'runIds').map((id) => token(id, 'runIds[]'));
  const dropIds = list(input.dropIds, 'dropIds').map((id) => token(id, 'dropIds[]'));
  return {
    ...parsed,
    ...(prs.length ? { prs } : {}),
    ...(tickets.length ? { tickets } : {}),
    ...(runIds.length ? { runIds } : {}),
    ...(dropIds.length ? { dropIds } : {}),
  };
}

export function emptyNativeSessionWorkLinks(): NativeSessionWorkLinks {
  return { prs: [], tickets: [], runIds: [], dropIds: [] };
}

/** Git identity of a session's working directory, read by the host that owns the directory. */
export interface NativeSessionCwdGit {
  /** `owner/repo` from the `origin` remote, else the main checkout's folder name. */
  repo?: string;
  /** Current branch, or the short commit SHA on a detached HEAD. */
  branch?: string;
  /** The folder a chat worktree was made from. */
  source?: string;
}

/** Session-row fields the gateway projects from links and the owning host's cwd detection. */
export interface NativeSessionLinkProjection {
  /** ADR-079 gateway projection from the session-links record; never read from journals. */
  hierarchy?: NativeSessionHierarchy;
  workLinks?: NativeSessionWorkLinks;
  /** Set for admins only, who may read the farm's projects and slots. */
  project?: NativeSessionProject;
  /** Bounded preview of linked PR repos other than the primary repo, projected by the gateway. */
  secondaryRepos?: string[];
  /** Exact secondary repo count when `secondaryRepos` is truncated; omitted when equal to length. */
  secondaryRepoCount?: number;
  /** Exact linked PR count including auto-overflow PRs; omitted when equal to `workLinks.prs.length`. */
  prCount?: number;
  /** Repo and branch of `cwd`, detected by the owning host; absent on older hosts or non-git dirs. */
  cwdGit?: NativeSessionCwdGit;
  /** The worktree's current Observable Work unit, read by the owning host. Absent without one. */
  observableWork?: NativeSessionObservableWork;
  /** The session was launched with the Observable Work rule; a resume keeps it. */
  observableWorkGuidance?: true;
  /** Opaque name of the collection the session reports to; a node shows units of its own only. */
  observableWorkStore?: string;
  /** Settled card receipts synced through the gateway; on single-session results, never in lists. */
  cardReceipts?: import('./native-session-card-receipts.js').SessionCardReceipts;
  /** First prompt captured at send time, capped at 512 characters. */
  openingPromptSnippet?: string;
}

/** A host-reported `cwdGit` as bounded single-line strings; anything malformed reads as absent. */
export function normalizeNativeSessionCwdGit(value: unknown): NativeSessionCwdGit | undefined {
  const parsed = capture(() => {
    const fields = record(value, 'cwdGit');
    const read = (key: string, max?: number) => text(fields[key], `cwdGit.${key}`, max);
    return { repo: read('repo'), branch: read('branch'), source: read('source', 4096) };
  });
  if (!parsed.ok) return undefined;
  const { repo, branch, source } = parsed.value;
  return repo || branch
    ? { ...(repo ? { repo } : {}), ...(branch ? { branch } : {}), ...(source ? { source } : {}) }
    : undefined;
}

/**
 * Work links with the host-detected repo/branch and sole linked PR repo filling only unset fields
 * (`explicit repo -> cwd git repo -> sole linked PR repo`, leaving `project` intact). Explicit
 * links always win; derived fields are never written into stored `workLinks`.
 */
export function withDetectedGitLinks(
  links: NativeSessionWorkLinks,
  detected: NativeSessionCwdGit | undefined,
  extraPrs?: readonly Pick<NativeSessionPrLink, 'repo'>[],
): NativeSessionWorkLinks {
  const repo = links.repo
    ? undefined
    : (detected?.repo ??
      resolveNativeSessionRepos({ prs: links.prs }, undefined, extraPrs).primaryRepo);
  const branch = links.branch ? undefined : detected?.branch;
  if (!repo && !branch) return links;
  return { ...links, ...(repo ? { repo } : {}), ...(branch ? { branch } : {}) };
}

/**
 * Auto links that did not fit under a cap. Never evicted: projections stay capped while every
 * attributed link stays in the record, so an index rebuild keeps all of them reachable.
 */
export type NativeSessionAutoOverflow = Pick<NativeSessionWorkLinks, LinkList>;

export interface NativeSessionLinksState {
  workLinks: NativeSessionWorkLinks;
  dismissedAutoLinks: string[];
  autoOverflow: NativeSessionAutoOverflow;
}

type LinksStateInput = Pick<NativeSessionLinksState, 'workLinks'> & {
  dismissedAutoLinks: readonly string[];
  autoOverflow?: NativeSessionAutoOverflow;
};

const LINK_ID: { [K in LinkList]: (item: NativeSessionWorkLinks[K][number]) => string } = {
  prs: nativeSessionPrKey,
  tickets: nativeSessionTicketKey,
  runIds: (id) => id,
  dropIds: (id) => id,
};

/** Run and drop ids carry no source; they count as auto, so removing one always dismisses it. */
function isAuto(item: unknown): boolean {
  return typeof item === 'string' || (item as { source?: string }).source === 'auto';
}

function cloneState(current: LinksStateInput): NativeSessionLinksState {
  return {
    workLinks: structuredClone(current.workLinks),
    dismissedAutoLinks: [...current.dismissedAutoLinks],
    autoOverflow: structuredClone(current.autoOverflow ?? emptyNativeSessionWorkLinks()),
  };
}

/** Move overflow into free capped room, oldest first, so removals never strand an auto link. */
function promote(state: NativeSessionLinksState): void {
  for (const kind of LINK_KINDS) {
    const list: unknown[] = state.workLinks[kind];
    const overflow: unknown[] = state.autoOverflow[kind];
    while (list.length < NATIVE_SESSION_LINK_CAPS[kind] && overflow.length)
      list.push(overflow.shift());
  }
}

/**
 * Merge links by canonical identity across the capped list and the overflow. Manual overflow is
 * an explicit error, never a silent cut; auto overflow goes to the durable overflow list. Auto links
 * never resurrect a dismissed identity; a manual add of a dismissed identity clears the dismissal.
 */
function mergeLinks(
  current: LinksStateInput,
  add: NativeSessionWorkLinksInput,
  source: NativeSessionLinkSource,
  at: string,
): NativeSessionLinksState {
  const state = cloneState(current);
  const dismissed = new Set(state.dismissedAutoLinks);
  for (const key of SCALAR_KEYS) {
    const value = add[key];
    if (value && (source === 'manual' || !state.workLinks[key])) state.workLinks[key] = value;
  }
  const stamp = { source, attachedAt: at };
  const additions: { [K in LinkList]: NativeSessionWorkLinks[K] } = {
    prs: (add.prs ?? []).map((pr) => ({ ...pr, ...stamp })),
    tickets: (add.tickets ?? []).map((ticket) => ({ ...ticket, ...stamp })),
    runIds: add.runIds ?? [],
    dropIds: add.dropIds ?? [],
  };
  for (const kind of LINK_KINDS) {
    const id = LINK_ID[kind] as (item: unknown) => string;
    const list: unknown[] = state.workLinks[kind];
    const overflow: unknown[] = state.autoOverflow[kind];
    const added: unknown[] = additions[kind];
    for (const item of added) {
      const identity = nativeSessionLinkIdentity(kind, id(item));
      const listed = list.findIndex((existing) => id(existing) === id(item));
      if (listed >= 0) {
        if (kind === 'prs' && source === 'auto') markCreated(list, listed, item);
        continue;
      }
      const parked = overflow.findIndex((existing) => id(existing) === id(item));
      if (kind === 'prs' && source === 'auto' && parked >= 0) markCreated(overflow, parked, item);
      if (source === 'auto' && (parked >= 0 || dismissed.has(identity))) continue;
      if (parked >= 0) overflow.splice(parked, 1);
      dismissed.delete(identity);
      if (list.length < NATIVE_SESSION_LINK_CAPS[kind]) list.push(item);
      else if (source === 'manual')
        fail(`${kind} exceeds the per-session cap of ${NATIVE_SESSION_LINK_CAPS[kind]}`);
      else overflow.push(item);
    }
  }
  state.dismissedAutoLinks = [...dismissed];
  return state;
}

function removeLinks(
  current: LinksStateInput,
  remove: NativeSessionWorkLinksInput,
): NativeSessionLinksState {
  const state = cloneState(current);
  const dismissed = new Set(state.dismissedAutoLinks);
  const removing: { [K in LinkList]: string[] } = {
    prs: (remove.prs ?? []).map(nativeSessionPrKey),
    tickets: (remove.tickets ?? []).map(nativeSessionTicketKey),
    runIds: remove.runIds ?? [],
    dropIds: remove.dropIds ?? [],
  };
  for (const kind of LINK_KINDS) {
    const id = LINK_ID[kind] as (item: unknown) => string;
    const keys = new Set(removing[kind]);
    const keep = (item: unknown) => {
      if (!keys.has(id(item))) return true;
      if (isAuto(item)) dismissed.add(nativeSessionLinkIdentity(kind, id(item)));
      return false;
    };
    const listed: unknown[] = state.workLinks[kind];
    const parked: unknown[] = state.autoOverflow[kind];
    Object.assign(state.workLinks, { [kind]: listed.filter(keep) });
    Object.assign(state.autoOverflow, { [kind]: parked.filter(keep) });
  }
  state.dismissedAutoLinks = [...dismissed];
  return state;
}

export function normalizeNativeSessionHierarchy(
  value: unknown,
): Result<NativeSessionHierarchy | undefined> {
  return capture(() => {
    if (value === undefined) return undefined;
    const input = record(value, 'hierarchy');
    if (!isNativeSessionId(input.parentSessionId))
      fail('hierarchy.parentSessionId must be a lowercase session UUID');
    const parentExecutionNodeId = text(input.parentExecutionNodeId, 'parentExecutionNodeId');
    const spawnedBy =
      input.spawnedBy === undefined ? undefined : token(input.spawnedBy, 'hierarchy.spawnedBy');
    const laneLabel = text(input.laneLabel, 'hierarchy.laneLabel');
    const { parentNotify } = input;
    if (parentNotify !== undefined && typeof parentNotify !== 'boolean')
      fail('hierarchy.parentNotify must be true or false');
    return {
      parentSessionId: input.parentSessionId,
      ...(parentExecutionNodeId ? { parentExecutionNodeId } : {}),
      ...(spawnedBy ? { spawnedBy } : {}),
      ...(laneLabel ? { laneLabel } : {}),
      ...(parentNotify === false ? { parentNotify } : {}),
    };
  });
}

/** Validates caller links and rejects over-cap lists; returns the merged manual record. */
export function normalizeNativeSessionWorkLinks(
  value: unknown,
  at: string,
): Result<NativeSessionWorkLinks | undefined> {
  return capture(() => {
    if (value === undefined) return undefined;
    const input = parseInput(value, 'workLinks');
    const empty = { workLinks: emptyNativeSessionWorkLinks(), dismissedAutoLinks: [] };
    return mergeLinks(empty, input, 'manual', at).workLinks;
  });
}

export function applyNativeSessionLinksUpdate(
  current: LinksStateInput,
  params: unknown,
  at: string,
): Result<NativeSessionLinksState> {
  return capture(() => {
    const input = record(params, 'params');
    const removed =
      input.remove === undefined
        ? cloneState(current)
        : removeLinks(current, parseInput(input.remove, 'remove'));
    // Explicit edits take freed room first; parked auto links fill whatever is left.
    const edited =
      input.add === undefined
        ? removed
        : mergeLinks(removed, parseInput(input.add, 'add'), 'manual', at);
    promote(edited);
    return edited;
  });
}

/** Auto-attachment from structured hooks. Trusted server input; dismissed identities are skipped. */
export function mergeNativeSessionAutoLinks(
  current: LinksStateInput,
  add: NativeSessionWorkLinksInput,
  at: string,
): NativeSessionLinksState {
  return mergeLinks(current, add, 'auto', at);
}

export function parseNativeSessionAttributionClaim(
  value: unknown,
): Result<NativeSessionAttributionClaim | undefined> {
  return capture(() => {
    if (value === undefined) return undefined;
    const claim = record(value, 'nativeSession');
    if (!isNativeSessionId(claim.sessionId))
      fail('nativeSession.sessionId must be a lowercase session UUID');
    return {
      sessionId: claim.sessionId,
      executionNodeId: token(claim.executionNodeId ?? 'local', 'nativeSession.executionNodeId'),
    };
  });
}
