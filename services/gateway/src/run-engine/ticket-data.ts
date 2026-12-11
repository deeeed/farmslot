import {
  type FlowType,
  type LinkedTicket,
  parseGitHubRef,
  type PrIntegrationStatus,
  type Run,
  runLinkedTicketRefs,
  type RunTicketData,
  taskTitleText,
} from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import { describeScopeTicketSelection, selectScopeTickets } from '../dispatch/scope-ticket.js';
import { JIRA_KEY_RE } from '../dispatch/ticket-ref.js';
import { fetchGitHubIssue, fetchGitHubPR } from '../external/github.js';
import { fetchJiraIssue, type JiraConfig, resolveJiraAuth } from '../external/jira.js';
import { getRun, updateRun } from '../runs/store.js';

import { loadProjectVarsOrNull } from './project-vars.js';
import { refreshRunLinks } from './run-links.js';

export function detectFlowTypeMismatch(flowType: FlowType, issueType: string): string | null {
  const type = issueType.toLowerCase();
  switch (flowType) {
    case 'fix-bug':
      if (type !== 'bug') return `use "dev" for ${issueType} tickets`;
      break;
    case 'dev':
      if (type === 'bug') return `use "fix-bug" for Bug tickets`;
      break;
    // review-pr and pr-complete don't have a ticket type constraint
  }
  return null;
}

function buildPrIntegrationNote(
  mergeable?: string | null,
  mergeStateStatus?: string | null,
): PrIntegrationStatus {
  const parts: string[] = [];
  if (mergeable) parts.push(`mergeable=${mergeable}`);
  if (mergeStateStatus) parts.push(`mergeStateStatus=${mergeStateStatus}`);
  let note = parts.length > 0 ? parts.join(', ') : 'GitHub merge state unknown';
  if (mergeable === 'CONFLICTING') {
    note += ' — author must resolve merge conflicts before merge';
  } else if (mergeStateStatus === 'BEHIND') {
    note += ' — branch is behind base; author may need to update before merge';
  } else if (mergeStateStatus === 'BLOCKED') {
    note += ' — merge blocked (often CI or branch protection); review code independently';
  }
  return {
    ...(mergeable ? { mergeable } : {}),
    ...(mergeStateStatus ? { mergeStateStatus } : {}),
    note,
  };
}

const BROWSE_LINK = /\/browse\/[A-Z][A-Z0-9]*-\d+/i;

/**
 * Scope ticket keys from dispatch refs and browse URLs the PR body links on the project's own
 * Jira. A link is an explicit reference; a bare key in prose is not (HIP-3, AC-1 and
 * EIP-1193 look like keys). Links the body marks as follow-up or related work are skipped,
 * and the chosen source is logged.
 */
function prScopeTicketKeys(
  body: string | undefined,
  baseUrl: string | undefined,
  explicitKeys: readonly string[],
): string[] {
  if (!baseUrl) return [];
  const base = baseUrl.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const link = new RegExp(`${base}/browse/([A-Z][A-Z0-9]*-\\d+)(?![\\w-])`, 'gi');
  const linked = [...new Set([...(body ?? '').matchAll(link)].map((m) => m[1]!.toUpperCase()))];
  const selection = selectScopeTickets({
    explicitKeys,
    fields: [{ name: 'PR body', text: body }],
    // Only linked keys can be scope, but every mention of them counts: a bare
    // "Related: KEY" elsewhere skips the linked key, as the review's selection does.
    pattern: linked.length
      ? new RegExp(`(?<![A-Za-z0-9])(${linked.join('|')})(?![A-Za-z0-9])`, 'gi')
      : undefined,
    normalize: (raw) => raw.toUpperCase(),
  });
  console.log(`[run-engine] ${describeScopeTicketSelection(selection)}`);
  return selection.keys;
}

/** Dispatch ticket data without the tickets a previous fetch derived from the PR body. */
function withoutPrBodyTickets(ticketData: RunTicketData | undefined): RunTicketData | undefined {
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

export async function fetchPRData(
  runId: string,
): Promise<Awaited<ReturnType<typeof fetchGitHubPR>> | null> {
  const run = getRun(runId)!;

  // Use prNumber if available (chained runs have issue ref in ticketOrPr but real PR in prNumber)
  let prRef = run.ticketOrPr;
  if (run.prNumber) {
    const repoMatch = prRef?.match(/^([^#]+)#/);
    const repo = repoMatch?.[1] ?? '';
    if (repo) prRef = `${repo}#${run.prNumber}`;
  }
  if (!prRef) return null;

  console.log(`[run-engine] fetching PR data for ${prRef}`);

  // Fetch PR metadata (branch, title, body)
  const prData = await fetchGitHubPR(prRef);
  if (run.flowType === 'qa') {
    if (!/^[a-f0-9]{40}$/i.test(prData.headSha) || !/^[a-f0-9]{40}$/i.test(prData.baseSha))
      throw new Error('PR QA requires exact source commits');
    const expectedHead = run.qaSource?.headSha ?? run.prWork?.headSha;
    if (expectedHead && expectedHead !== prData.headSha)
      throw new Error('PR head changed after QA admission; refresh the request');
    updateRun(runId, {
      qaSource: run.qaSource ?? { baseSha: prData.baseSha, headSha: prData.headSha },
      ...(!run.startRef
        ? {
            startRef: {
              requestedRef: prData.headSha,
              source: { kind: 'git-ref' as const, ref: prData.headSha },
            },
          }
        : {}),
    });
  }

  // Tickets an earlier fetch took from the PR body are derived again from the current body
  // below; carrying them over would keep a corrected or removed link forever.
  const dispatch = withoutPrBodyTickets(run.ticketData);

  // Build ticket data from PR
  const ticketData: RunTicketData = {
    source: 'github',
    title: prData.title,
    description: prData.body,
    acceptanceCriteria: [],
    affectedArea: '',
    stepsToReproduce: [],
    screenshots: [],
    labels: [],
    prIntegration: buildPrIntegrationNote(prData.mergeable, prData.mergeStateStatus),
    ...(dispatch?.jiraKey ? { jiraKey: dispatch.jiraKey } : {}),
    ...(dispatch?.linkedTickets ? { linkedTickets: dispatch.linkedTickets } : {}),
  };

  // Operator additions stay editable metadata, never promoted into dispatch ticket data.
  const explicitKeys = runLinkedTicketRefs({ ticketOrPr: run.ticketOrPr, ticketData: dispatch });

  if (explicitKeys.length > 0 || BROWSE_LINK.test(prData.body ?? '')) {
    try {
      const pv = await loadProjectVarsOrNull(run.project, 'run recovery', run.id);
      const pj: RawProjectJson | undefined = pv?.projectJson;
      const baseUrl: string | undefined = pj?.jira?.base_url;
      const jiraKeys = prScopeTicketKeys(prData.body, baseUrl, explicitKeys);
      if (baseUrl && jiraKeys.length > 0) {
        const jiraConfig = {
          baseUrl,
          emailEnv: pj?.jira?.email_env,
          apiTokenEnv: pj?.jira?.api_token_env,
        };

        const fetched = await Promise.all(
          jiraKeys.map(async (key) => {
            try {
              const data = await fetchJiraIssue(key, jiraConfig);
              return { key, data, error: null as Error | null };
            } catch (err) {
              console.warn(
                `[run-engine] Jira fetch for linked key ${key} failed (non-fatal): ${(err as Error).message}`,
              );
              return { key, data: null as Partial<RunTicketData> | null, error: err as Error };
            }
          }),
        );

        const base = baseUrl.replace(/\/$/, '');
        const linkedTickets: LinkedTicket[] = fetched.map(({ key, data }) => ({
          ref: key,
          url: `${base}/browse/${key}`,
          title: data?.title ?? '',
          description: data?.description ?? '',
          source: 'jira' as const,
          ...(explicitKeys.includes(key) ? {} : { fromPrBody: true }),
        }));
        ticketData.linkedTickets = linkedTickets;

        // Backward-compat: the first linked ticket drives the legacy single-ticket
        // fields that the existing templates and UI still read. Multi-ticket-aware
        // templates should use {{LINKED_TICKETS}} / {{LINKED_DESCRIPTIONS}} instead.
        const primary = fetched.find((f) => f.data);
        if (primary?.data) {
          ticketData.jiraKey = primary.key;
          ticketData.source = 'both';
          ticketData.description = [prData.body, primary.data.description]
            .filter(Boolean)
            .join('\n\n---\n\n');
          ticketData.acceptanceCriteria = primary.data.acceptanceCriteria ?? [];
          ticketData.affectedArea = primary.data.affectedArea ?? '';
          ticketData.screenshots = primary.data.screenshots ?? [];
          ticketData.labels = primary.data.labels ?? [];
          ticketData.issueType = primary.data.issueType;
          if (primary.data.comments && primary.data.comments.length > 0) {
            ticketData.comments = primary.data.comments;
          }
        }
      }
    } catch (err) {
      console.warn(
        `[run-engine] linked ticket fetch failed (non-fatal): ${(err as Error).message}`,
      );
    }
  }

  // Extract PR number for githubIssue field
  const numMatch = prRef.match(/^(?:([^#]+)#)?(\d+)$/);
  if (numMatch) {
    ticketData.githubIssue = prRef;
  }

  updateRun(runId, {
    branch: prData.branch,
    ticketData,
  });
  await refreshRunLinks(runId);
  const linkedRefs = ticketData.linkedTickets?.map((t) => t.ref).join(',') || 'none';
  console.log(`[run-engine] PR data set: branch=${prData.branch}, linked=${linkedRefs}`);
  return prData;
}

// A Jira key names a real ticket: read it through the project's Jira source,
// or refuse. A key-only placeholder would reach the worker and the PR title.
async function fetchRequiredJiraIssue(
  run: Pick<Run, 'project' | 'ticketOrPr'> & { id?: string },
): Promise<Partial<RunTicketData>> {
  const key = run.ticketOrPr;
  const pv = await loadProjectVarsOrNull(run.project, 'ticket fetch', run.id);
  const pj: RawProjectJson | undefined = pv?.projectJson;
  if (!pj?.jira?.base_url) {
    throw new Error(
      `${key} is a Jira key, but project ${run.project} has no Jira source. Add jira.base_url and ` +
        `its credential env names to the project config, or create the work as a manual backlog item.`,
    );
  }
  const config: JiraConfig = {
    baseUrl: pj.jira.base_url,
    emailEnv: pj.jira.email_env,
    apiTokenEnv: pj.jira.api_token_env,
  };
  const auth = resolveJiraAuth(config);
  const missing = [!auth.email && auth.emailVar, !auth.token && auth.tokenVar].filter(Boolean);
  if (missing.length) {
    throw new Error(
      `Cannot read Jira ticket ${key} for project ${run.project}: the gateway has no ${missing.join(' or ')}.`,
    );
  }
  let issue: Partial<RunTicketData>;
  try {
    issue = await fetchJiraIssue(key, config);
  } catch (err) {
    throw new Error(
      `Cannot read Jira ticket ${key} for project ${run.project}: ${(err as Error).message}`,
    );
  }
  if (!issue.title?.trim()) {
    throw new Error(
      `Cannot read Jira ticket ${key} for project ${run.project}: it has no summary.`,
    );
  }
  return issue;
}

export async function fetchTicketData(
  run: Pick<Run, 'project' | 'ticketOrPr'> & { id?: string },
): Promise<RunTicketData | null> {
  const ticket = run.ticketOrPr;
  if (!ticket) return null;

  // Determine source: Jira key (PROJ-1234) or GitHub ref (owner/repo#123)
  const isJira = JIRA_KEY_RE.test(ticket.toUpperCase());
  const isGitHub = parseGitHubRef(ticket) !== null;

  const jiraData: Partial<RunTicketData> = isJira ? await fetchRequiredJiraIssue(run) : {};
  let githubData: Partial<RunTicketData> = {};

  if (isGitHub) {
    try {
      githubData = await fetchGitHubIssue(ticket);
    } catch (err) {
      console.warn(`[run-engine] GitHub fetch failed: ${(err as Error).message}`);
    }
  }

  // Merge: GitHub takes priority for title
  const mergedComments = [...(githubData.comments ?? []), ...(jiraData.comments ?? [])];
  const merged: RunTicketData = {
    source:
      jiraData.source && githubData.source
        ? 'both'
        : (jiraData.source ?? githubData.source ?? 'manual'),
    title: githubData.title ?? jiraData.title ?? ticket,
    description: [githubData.description, jiraData.description].filter(Boolean).join('\n\n---\n\n'),
    acceptanceCriteria: [
      ...(githubData.acceptanceCriteria ?? []),
      ...(jiraData.acceptanceCriteria ?? []),
    ],
    affectedArea: githubData.affectedArea ?? jiraData.affectedArea ?? '',
    stepsToReproduce: [
      ...(githubData.stepsToReproduce ?? []),
      ...(jiraData.stepsToReproduce ?? []),
    ],
    screenshots: [...(githubData.screenshots ?? []), ...(jiraData.screenshots ?? [])],
    labels: [...(githubData.labels ?? []), ...(jiraData.labels ?? [])],
    jiraKey: jiraData.jiraKey,
    githubIssue: githubData.githubIssue,
    issueType: jiraData.issueType,
    ...(mergedComments.length > 0 ? { comments: mergedComments } : {}),
  };

  // If nothing was fetched, return minimal data
  if (merged.source === 'manual') {
    merged.title = taskTitleText(ticket);
    if (!isJira && !isGitHub) merged.description = ticket;
  }

  return merged;
}
