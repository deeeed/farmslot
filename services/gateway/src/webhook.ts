// webhook.ts — HTTP webhook handlers for GitHub and Jira
// Parses incoming webhooks, matches to projects, queues dispatches via dispatch-queue

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { FlowType, MonitoredPRIdentity, ProjectConfig } from '@farmslot/protocol';

import { addItem } from './backlog/dispatch-queue.js';
import { loadProjectConfigs } from './fleet/state.js';
import { isAdminPrincipal } from './security/authorization.js';
import {
  generationMismatchMessage,
  type PrincipalResolution,
} from './security/principal-resolver.js';
import { principalWorkOriginator, type WorkOriginator } from './security/work-originator.js';

export type WebhookProvider = 'github' | 'jira';
export type WebhookPrincipalResolver = (principalId: string) => PrincipalResolution;

type GitHubRuleEventRouter = (pr: MonitoredPRIdentity) => Promise<'rules' | 'legacy' | 'unknown'>;
let routeGitHubRuleEvent: GitHubRuleEventRouter | undefined;
export function setGitHubRuleEventRouter(router: GitHubRuleEventRouter | undefined): void {
  routeGitHubRuleEvent = router;
}

export type WebhookAuthorityResolution =
  | { ok: true; originator: WorkOriginator }
  | { ok: false; message: string };

export function resolveWebhookWorkOriginator(
  project: ProjectConfig,
  provider: WebhookProvider,
  resolvePrincipal: WebhookPrincipalResolver,
): WebhookAuthorityResolution {
  const principalId =
    provider === 'github'
      ? project.webhooks?.github_principal_id?.trim()
      : project.webhooks?.jira_principal_id?.trim();
  const configKey = `webhooks.${provider}_principal_id`;
  if (!principalId) {
    return {
      ok: false,
      message: `${configKey} must name a stored admin service principal before ${provider} webhook work can be queued`,
    };
  }
  const resolution = resolvePrincipal(principalId);
  if (!resolution.ok) {
    return {
      ok: false,
      // Admin-authored config binds generation zero, so a reused id never inherits it.
      message:
        resolution.reason === 'generation_mismatch'
          ? generationMismatchMessage(
              principalId,
              `point ${configKey} at another service principal`,
            )
          : `${configKey} names missing principal '${principalId}'`,
    };
  }
  const principal = resolution.principal;
  if (principal.subject.type !== 'service' || !isAdminPrincipal(principal)) {
    return {
      ok: false,
      message: `${configKey} must name a service principal with admin/global authority`,
    };
  }
  return { ok: true, originator: principalWorkOriginator(principal) };
}

function webhookOriginatorOrReject(
  project: ProjectConfig,
  provider: WebhookProvider,
  resolvePrincipal: WebhookPrincipalResolver,
  res: ServerResponse,
): WorkOriginator | null {
  const authority = resolveWebhookWorkOriginator(project, provider, resolvePrincipal);
  if (authority.ok) return authority.originator;
  console.warn(`[webhook/${provider}] refusing queue persistence: ${authority.message}`);
  json(res, 503, {
    error: 'Webhook service authority is not configured',
    detail: authority.message,
  });
  return null;
}

// ─── Helpers ───

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function constantTimeEqualStrings(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

function verifyGitHubSignature(body: Buffer, secret: string, signature: string): boolean {
  const expected = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return constantTimeEqualStrings(expected, signature);
}

interface GitHubPullRequestPayload {
  number?: number;
  title?: string;
  head?: {
    ref?: string;
    repo?: { full_name?: string } | null;
  };
}

function isExternalForkPR(pr: GitHubPullRequestPayload, repoFullName: string): boolean {
  const headRepo = pr.head?.repo;
  if (headRepo === null) return true;
  if (headRepo === undefined) return false;
  const headRepoFullName = headRepo.full_name;
  if (typeof headRepoFullName !== 'string') return true;
  return headRepoFullName.toLowerCase() !== repoFullName.toLowerCase();
}

// ─── Project matching ───

function matchProjectByRepo(projects: ProjectConfig[], repoFullName: string): ProjectConfig | null {
  return projects.find((p) => p.ci.repo === repoFullName) ?? null;
}

function matchProjectByJiraKey(projects: ProjectConfig[], issueKey: string): ProjectConfig | null {
  const prefix = issueKey.split('-')[0];
  return projects.find((p) => p.jira.project === prefix) ?? null;
}

// ─── GitHub webhook ───

export async function handleGitHubWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  resolvePrincipal: WebhookPrincipalResolver,
): Promise<void> {
  const body = await readBody(req);
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body.toString());
  } catch {
    json(res, 400, { error: 'Invalid JSON' });
    return;
  }

  // Match project by repo
  const repoObj = payload.repository as { full_name?: string } | undefined;
  const repoFullName = repoObj?.full_name;
  if (!repoFullName) {
    json(res, 400, { error: 'Missing repository.full_name' });
    return;
  }

  const projects = await loadProjectConfigs();
  const project = matchProjectByRepo(projects, repoFullName);
  if (!project) {
    console.log(`[webhook/github] no project matches repo ${repoFullName}`);
    json(res, 200, { ignored: true, reason: `no project for repo ${repoFullName}` });
    return;
  }

  // Fail closed unless a GitHub webhook secret is configured for the matched project.
  const secret = project.webhooks?.github_secret;
  if (!secret || secret.trim().length === 0) {
    console.warn(`[webhook/github] github_secret not configured for ${project.name}`);
    json(res, 401, { error: 'Webhook secret not configured' });
    return;
  }
  const sigHeader = req.headers['x-hub-signature-256'];
  if (typeof sigHeader !== 'string' || !verifyGitHubSignature(body, secret, sigHeader)) {
    console.warn(`[webhook/github] signature verification failed for ${repoFullName}`);
    json(res, 401, { error: 'Invalid signature' });
    return;
  }

  // Accelerate initial PR intake only. Synchronize, labels, reviews and Project
  // field changes are discovered by durable rule/monitor polling.
  const action = payload.action as string;
  const pr = payload.pull_request as GitHubPullRequestPayload | undefined;

  if (!pr || !['opened', 'reopened', 'ready_for_review'].includes(action)) {
    json(res, 200, { ignored: true, reason: `unhandled action: ${action}` });
    return;
  }

  const prNumber = pr.number;
  if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    json(res, 400, { error: 'Invalid pull_request.number' });
    return;
  }
  const prTitle = pr.title || '';
  const headBranch = pr.head?.ref || '';

  console.log(
    `[webhook/github] PR #${prNumber} ${action} on ${repoFullName} (branch: ${headBranch}, title: ${prTitle})`,
  );

  // Enabled rules own their sources, including held/nonmatching work. A legacy
  // queue entry here would bypass matching and produce another review later.
  const route = await routeGitHubRuleEvent?.({
    host: 'github.com',
    repo: repoFullName,
    number: prNumber,
  });
  if (route === 'rules') {
    json(res, 200, { routed: 'rules', repository: repoFullName });
    return;
  }
  if (route === 'unknown') {
    res.setHeader('Retry-After', '60');
    json(res, 503, { error: 'Rule source membership is unavailable', retry: true });
    return;
  }

  // Check auto_dispatch (default true) for sources still using legacy dispatch.
  if (project.webhooks?.auto_dispatch === false) {
    console.log(`[webhook/github] auto_dispatch disabled for ${project.name}, skipping queue`);
    json(res, 200, { ignored: true, reason: 'auto_dispatch disabled' });
    return;
  }

  // Legacy auto_dispatch blindly queues review-pr without rule predicates;
  // ignore external or deleted fork PRs unless explicitly opted in.
  if (project.webhooks?.allow_fork_prs !== true && isExternalForkPR(pr, repoFullName)) {
    console.log(
      `[webhook/github] ignoring external fork PR #${prNumber} on ${repoFullName} (allow_fork_prs not enabled)`,
    );
    json(res, 200, { ignored: true, reason: 'external fork PRs are disabled' });
    return;
  }
  const originator = webhookOriginatorOrReject(project, 'github', resolvePrincipal, res);
  if (!originator) return;

  const flowType: FlowType = 'review-pr';
  const ticketOrPr = `${repoFullName}#${prNumber}`;

  const item = addItem(
    {
      flowType,
      project: project.name,
      ticketOrPr,
      priority: 10,
    },
    originator,
  );

  console.log(
    `[webhook/github] queued ${flowType} for ${ticketOrPr} (queue item ${item.id.slice(0, 8)})`,
  );
  json(res, 200, { queued: true, itemId: item.id, flowType, project: project.name, ticketOrPr });
}

// ─── Jira webhook ───

export async function handleJiraWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  resolvePrincipal: WebhookPrincipalResolver,
): Promise<void> {
  const body = await readBody(req);
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body.toString());
  } catch {
    json(res, 400, { error: 'Invalid JSON' });
    return;
  }

  // Extract issue data
  const issue = payload.issue as
    | { key?: string; fields?: { issuetype?: { name?: string }; summary?: string } }
    | undefined;
  if (!issue?.key) {
    json(res, 400, { error: 'Missing issue.key' });
    return;
  }

  const issueKey = issue.key;
  const issueType = issue.fields?.issuetype?.name || '';
  const summary = issue.fields?.summary || '';

  // Match project by Jira key prefix
  const projects = await loadProjectConfigs();
  const project = matchProjectByJiraKey(projects, issueKey);
  if (!project) {
    console.log(`[webhook/jira] no project matches issue ${issueKey}`);
    json(res, 200, { ignored: true, reason: `no project for issue ${issueKey}` });
    return;
  }

  // Fail closed unless a Jira webhook secret is configured for the matched project.
  const secret = project.webhooks?.jira_secret;
  if (!secret || secret.trim().length === 0) {
    console.warn(`[webhook/jira] jira_secret not configured for ${project.name}`);
    json(res, 401, { error: 'Webhook secret not configured' });
    return;
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader !== 'string' || !constantTimeEqualStrings(`Bearer ${secret}`, authHeader)) {
    console.warn(`[webhook/jira] auth failed for ${issueKey}`);
    json(res, 401, { error: 'Invalid authorization' });
    return;
  }

  // Check for status transition to "Ready for Dev" (or similar)
  const changelog = payload.changelog as
    | { items?: Array<{ field?: string; toString?: string }> }
    | undefined;
  const statusChange = changelog?.items?.find((item) => item.field === 'status');
  if (!statusChange) {
    json(res, 200, { ignored: true, reason: 'no status change' });
    return;
  }

  const newStatus = statusChange.toString || '';
  console.log(
    `[webhook/jira] ${issueKey} (${issueType}) status -> "${newStatus}" (summary: ${summary})`,
  );

  // Only dispatch for Bug issue types
  if (issueType !== 'Bug') {
    json(res, 200, { ignored: true, reason: `issue type "${issueType}" is not Bug` });
    return;
  }

  // Check auto_dispatch (default true)
  if (project.webhooks?.auto_dispatch === false) {
    console.log(`[webhook/jira] auto_dispatch disabled for ${project.name}, skipping queue`);
    json(res, 200, { ignored: true, reason: 'auto_dispatch disabled' });
    return;
  }
  const originator = webhookOriginatorOrReject(project, 'jira', resolvePrincipal, res);
  if (!originator) return;

  const flowType: FlowType = 'fix-bug';
  const item = addItem(
    {
      flowType,
      project: project.name,
      ticketOrPr: issueKey,
      priority: 10,
    },
    originator,
  );

  console.log(
    `[webhook/jira] queued ${flowType} for ${issueKey} (queue item ${item.id.slice(0, 8)})`,
  );
  json(res, 200, {
    queued: true,
    itemId: item.id,
    flowType,
    project: project.name,
    ticketOrPr: issueKey,
  });
}
