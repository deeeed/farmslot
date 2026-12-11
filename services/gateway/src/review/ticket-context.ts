import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  normalizeAcceptanceCriteria,
  type ReviewWorkspaceSubject,
  type Run,
} from '@farmslot/protocol';

import { redactCommandCredentials, REDACTED_CREDENTIAL } from '../core/credential-redaction.js';
import {
  describeScopeTicketSelection,
  dispatchTicketRefs,
  linkedJiraKeyPattern,
  PR_TICKET_SEPARATOR,
  type ScopeTicketField,
  type ScopeTicketSelection,
  selectScopeTickets,
} from '../dispatch/scope-ticket.js';
import {
  type FetchedJiraIssue,
  fetchJiraIssue,
  type JiraConfig,
  resolveJiraAuth,
} from '../external/jira.js';

import {
  type FrozenTicketContext,
  type PrefetchedTicketEntry,
  renderTicketContextInlineSummary,
  renderTicketContextMarkdown,
  TICKET_CONTEXT_ARTIFACT,
} from './ticket-context-render.js';

export {
  type FrozenTicketContext,
  type PrefetchedTicketEntry,
  renderTicketContextInlineSummary,
  renderTicketContextMarkdown,
  TICKET_CONTEXT_ARTIFACT,
  ticketContextInputArtifactPaths,
  ticketContextInputLines,
  ticketContextPromptClause,
  ticketContextSectionLines,
} from './ticket-context-render.js';

export const DEFAULT_MAX_TICKETS = 3;
export const DEFAULT_TICKET_FETCH_TIMEOUT_MS = 6_000;

const MAX_DESCRIPTION_CHARS = 12_000;
const VALID_PROJECT_PREFIX = /^[A-Z][A-Z0-9]*$/i;
const VALID_JIRA_KEY = /^[A-Z][A-Z0-9]*-[1-9]\d*$/;
const AUTH_HEADER_RE = /\b(Authorization\s*:\s*(?:Basic|Bearer)\s+)\S+/gi;

export interface ProjectJiraConfig {
  project?: string;
  base_url?: string;
  email_env?: string;
  api_token_env?: string;
}

export interface TicketKeyExtractionInput {
  projectPrefix?: string | null;
  baseUrl?: string | null;
  title?: string | null;
  branch?: string | null;
  body?: string | null;
  explicitKeys?: readonly string[];
  maxTickets?: number;
}

export interface PrefetchReviewTicketContextInput {
  jira?: ProjectJiraConfig | null;
  title?: string | null;
  branch?: string | null;
  body?: string | null;
  explicitKeys?: readonly string[];
  maxTickets?: number;
  timeoutMs?: number;
}

export interface PrefetchReviewTicketContextDeps {
  fetchIssue?: (
    issueKey: string,
    config: JiraConfig,
    opts?: { includeComments?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<FetchedJiraIssue>;
  resolveAuth?: typeof resolveJiraAuth;
  warn?: (message: string) => void;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
      out += text[i];
    }
  }
  return out;
}

function normalizeHttpBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch (err) {
    console.warn(
      `[review-ticket-context] ignoring invalid Jira base_url: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Select the review's scope tickets from explicit refs, PR title, branch name, and body.
 * When `projectPrefix` is configured, only keys matching `<projectPrefix>-<number>`
 * are considered so prose identifiers (such as RFC-123 or AC-1) are ignored.
 * Explicit refs come first, then keys the PR closes or fixes, then Refs, then other
 * mentions; keys marked as follow-up or related work are skipped. Bounded to
 * `maxTickets` (default 3), but explicit refs are never cut.
 */
export function selectLinkedJiraKeys(input: TicketKeyExtractionInput): ScopeTicketSelection {
  const maxTickets = Math.max(1, Math.floor(input.maxTickets ?? DEFAULT_MAX_TICKETS));
  const rawPrefix = typeof input.projectPrefix === 'string' ? input.projectPrefix.trim() : '';
  const prefix = VALID_PROJECT_PREFIX.test(rawPrefix) ? rawPrefix.toUpperCase() : null;
  const baseUrl = normalizeHttpBaseUrl(input.baseUrl);
  const normalize = (raw: string): string | null => {
    const key = raw.trim().toUpperCase();
    if (!VALID_JIRA_KEY.test(key)) return null;
    return prefix && !key.startsWith(`${prefix}-`) ? null : key;
  };

  let pattern: RegExp | undefined;
  let fields: ScopeTicketField[] = [];
  if (prefix) {
    pattern = new RegExp(
      `(?<![A-Za-z0-9])(${escapeRegExp(prefix)}-[1-9]\\d*)(?![A-Za-z0-9])`,
      'gi',
    );
    fields = [
      { name: 'PR title', text: input.title },
      { name: 'branch name', text: input.branch },
      { name: 'PR body', text: input.body },
    ];
  } else if (baseUrl) {
    pattern = linkedJiraKeyPattern(baseUrl, [input.title, input.body]);
    fields = [
      { name: 'PR title', text: input.title },
      { name: 'PR body', text: input.body },
    ];
  }

  const selection = selectScopeTickets({
    explicitKeys: input.explicitKeys,
    fields,
    pattern,
    normalize,
  });
  // Dispatch refs rank first and are never cut by the bound.
  const dispatched = selection.chosen.filter(({ source }) => source === 'dispatch').length;
  const chosen = selection.chosen.slice(0, Math.max(maxTickets, dispatched));
  return { ...selection, keys: chosen.map(({ key }) => key), chosen };
}

/**
 * Strip control characters, auth headers, credential literals, and explicit secret values
 * so frozen ticket files and warning logs never expose credentials.
 */
export function sanitizeTicketText(text: string, secretValues: readonly string[] = []): string {
  let clean = stripControlChars(text.replace(/\r\n?/g, '\n'));
  clean = clean.replace(AUTH_HEADER_RE, `$1${REDACTED_CREDENTIAL}`);
  clean = redactCommandCredentials(clean).text;
  for (const secret of secretValues) {
    if (secret && secret.length >= 6) {
      clean = clean.replaceAll(secret, REDACTED_CREDENTIAL);
    }
  }
  return clean;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}\n\n_(truncated)_`;
}

async function fetchWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutError = new Error(`Jira pre-fetch timed out after ${timeoutMs}ms`);
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildTicketEntry(
  key: string,
  baseUrl: string,
  data: FetchedJiraIssue,
  secretValues: readonly string[],
): PrefetchedTicketEntry | null {
  const summary = sanitizeTicketText(data.title ?? '', secretValues).trim();
  const description = truncateText(
    sanitizeTicketText(data.description ?? '', secretValues).trim(),
    MAX_DESCRIPTION_CHARS,
  );
  const acceptanceCriteria = normalizeAcceptanceCriteria(data.acceptanceCriteria ?? [])
    .map((item) => sanitizeTicketText(item, secretValues).trim())
    .filter(Boolean);
  if (!summary && !description && acceptanceCriteria.length === 0) return null;

  const status = data.status ? sanitizeTicketText(data.status, secretValues).trim() : undefined;
  const issueType = data.issueType
    ? sanitizeTicketText(data.issueType, secretValues).trim()
    : undefined;
  const affectedArea = data.affectedArea
    ? sanitizeTicketText(data.affectedArea, secretValues).trim()
    : undefined;
  const labels = (data.labels ?? [])
    .map((label) => sanitizeTicketText(label, secretValues).trim())
    .filter(Boolean);

  return {
    key,
    url: `${baseUrl}/browse/${key}`,
    summary,
    ...(status ? { status } : {}),
    ...(issueType ? { issueType } : {}),
    ...(affectedArea ? { affectedArea } : {}),
    labels,
    description,
    acceptanceCriteria,
  };
}

/**
 * Fail-open gateway pre-fetch of linked Jira ticket context for `review-pr`.
 * Returns `null` when the project has no Jira config, no keys match, credentials
 * are absent, or all ticket lookups fail/time out.
 */
export async function prefetchReviewTicketContext(
  input: PrefetchReviewTicketContextInput,
  deps: PrefetchReviewTicketContextDeps = {},
): Promise<FrozenTicketContext | null> {
  const baseUrl = normalizeHttpBaseUrl(input.jira?.base_url);
  if (!baseUrl) return null;

  const selection = selectLinkedJiraKeys({
    projectPrefix: input.jira?.project,
    baseUrl,
    title: input.title,
    branch: input.branch,
    body: input.body,
    explicitKeys: input.explicitKeys,
    maxTickets: input.maxTickets,
  });
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const { keys } = selection;
  if (keys.length === 0) {
    if (selection.skipped.length > 0)
      warn(`[review-ticket-context] ${describeScopeTicketSelection(selection)}`);
    return null;
  }

  const config: JiraConfig = {
    baseUrl,
    emailEnv: input.jira?.email_env,
    apiTokenEnv: input.jira?.api_token_env,
  };
  const resolveAuth = deps.resolveAuth ?? resolveJiraAuth;
  const auth = resolveAuth(config);
  const secretValues = [
    auth.token ?? '',
    auth.email && auth.token ? Buffer.from(`${auth.email}:${auth.token}`).toString('base64') : '',
  ].filter(Boolean);

  if (!auth.email || !auth.token) {
    const missing = [!auth.email && auth.emailVar, !auth.token && auth.tokenVar].filter(Boolean);
    warn(
      `[review-ticket-context] skipping Jira pre-fetch for ${keys.join(', ')}: missing ${missing.join(' and ')}`,
    );
    return null;
  }

  const fetchIssue = deps.fetchIssue ?? fetchJiraIssue;
  const timeoutMs = Math.max(250, Math.floor(input.timeoutMs ?? DEFAULT_TICKET_FETCH_TIMEOUT_MS));

  const unreadable: Array<{ key: string; reason: string }> = [];
  const results = await Promise.all(
    keys.map(async (key): Promise<PrefetchedTicketEntry | null> => {
      try {
        const data = await fetchWithTimeout(
          (signal) => fetchIssue(key, config, { includeComments: false, timeoutMs, signal }),
          timeoutMs,
        );
        return buildTicketEntry(key, baseUrl, data, secretValues);
      } catch (err) {
        const reason = sanitizeTicketText(
          err instanceof Error ? err.message : String(err),
          secretValues,
        );
        warn(`[review-ticket-context] Jira pre-fetch failed for ${key} (non-fatal): ${reason}`);
        unreadable.push({ key, reason });
        return null;
      }
    }),
  );

  const tickets = results.filter((entry): entry is PrefetchedTicketEntry => entry !== null);
  if (tickets.length === 0) return null;
  const rendered = { ...selection, unreadable };

  return {
    artifactPath: TICKET_CONTEXT_ARTIFACT,
    keys: tickets.map((ticket) => ticket.key),
    tickets,
    markdown: renderTicketContextMarkdown(tickets, rendered),
    inlineSummary: renderTicketContextInlineSummary(tickets, rendered),
  };
}

/** Fail-open wrapper that guarantees pre-fetch errors never interrupt review preparation. */
export async function safePrefetchReviewTicketContext(
  input: PrefetchReviewTicketContextInput,
  prefetcher: typeof prefetchReviewTicketContext = prefetchReviewTicketContext,
): Promise<FrozenTicketContext | null> {
  try {
    return await prefetcher(input);
  } catch (err) {
    const reason = sanitizeTicketText(err instanceof Error ? err.message : String(err));
    console.warn(
      `[review-ticket-context] unexpected Jira pre-fetch failure (non-fatal): ${reason}`,
    );
    return null;
  }
}

export async function writeFrozenTicketContext(
  taskDir: string,
  context: FrozenTicketContext | null,
): Promise<void> {
  if (!context) return;
  const target = path.join(taskDir, context.artifactPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, context.markdown, 'utf8');
}

export async function copyFrozenTicketContext(fromDir: string, toDir: string): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path.join(fromDir, TICKET_CONTEXT_ARTIFACT));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const target = path.join(toDir, TICKET_CONTEXT_ARTIFACT);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

/** Fail-open pre-fetch for isolated review-workspace bundles (`review-pr`). */
export function prefetchReviewWorkspaceTicketContext(
  run: Pick<Run, 'ticketOrPr' | 'ticketData' | 'linkedTicketRefs'>,
  subject: Pick<ReviewWorkspaceSubject, 'title' | 'branch' | 'body'>,
  jira: ProjectJiraConfig | null | undefined,
  prefetcher: typeof prefetchReviewTicketContext = prefetchReviewTicketContext,
): Promise<FrozenTicketContext | null> {
  return safePrefetchReviewTicketContext(
    {
      jira,
      title: subject.title,
      branch: subject.branch,
      body: subject.body,
      explicitKeys: dispatchTicketRefs(run),
    },
    prefetcher,
  );
}

/**
 * The PR body alone. Run enrichment (`fetchPRData`) appends the primary Jira ticket's
 * description after `PR_TICKET_SEPARATOR`, and task preparation may append more context after
 * that; none of it is PR text, so cut at the inserted ticket description.
 */
function prBodyOf(ticketData: Run['ticketData']): string | undefined {
  const description = ticketData?.description;
  const primary = ticketData?.linkedTickets?.find((t) => t.ref === ticketData.jiraKey);
  if (!description || ticketData?.source !== 'both' || !primary?.description) return description;
  // An empty PR body leaves only the ticket description, possibly followed by task context.
  if (
    description === primary.description ||
    description.startsWith(`${primary.description}\n\nAdditional Farmslot context:\n`)
  )
    return '';
  const at = description.indexOf(`${PR_TICKET_SEPARATOR}${primary.description}`);
  return at === -1 ? description : description.slice(0, at);
}

/** Fail-open pre-fetch and write of `artifacts/ticket-context.md` for slot-based `review-pr` runs. */
export async function writeReviewTicketContextForRun(
  taskAbsDir: string,
  jira: ProjectJiraConfig | null | undefined,
  run: Pick<Run, 'flowType' | 'ticketOrPr' | 'ticketData' | 'linkedTicketRefs' | 'branch'>,
  branch?: string | null,
  prefetcher: typeof prefetchReviewTicketContext = prefetchReviewTicketContext,
): Promise<FrozenTicketContext | null> {
  if (run.flowType !== 'review-pr') return null;
  const context = await safePrefetchReviewTicketContext(
    {
      jira,
      title: run.ticketData?.title,
      branch: run.branch ?? branch,
      body: prBodyOf(run.ticketData),
      explicitKeys: dispatchTicketRefs(run),
    },
    prefetcher,
  );
  await writeFrozenTicketContext(taskAbsDir, context);
  return context;
}
