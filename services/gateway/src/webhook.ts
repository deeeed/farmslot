// webhook.ts — HTTP webhook handlers for GitHub and Jira
// Parses incoming webhooks, matches to projects, queues dispatches via dispatch-queue

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { FlowType, MonitoredPRIdentity, ProjectConfig } from '@farmslot/protocol';

import { addItem } from './backlog/dispatch-queue.js';
import { loadProjectConfigs } from './fleet/state.js';
import { queueTransportDefault } from './runs/worker-transport-default.js';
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
  sendWebhookJson(res, 503, {
    error: 'Webhook service authority is not configured',
    detail: authority.message,
  });
  return null;
}

// ─── Helpers ───

export const MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Webhook body exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export interface WebhookBodyReadable {
  headers: IncomingMessage['headers'];
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'end' | 'aborted', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'end' | 'aborted', listener: () => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  pause(): unknown;
}

export function readBody(
  req: WebhookBodyReadable,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES,
): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim() !== '') {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.pause();
      return Promise.reject(new PayloadTooLargeError(maxBytes));
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(error);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(new Error('Request aborted before body completed'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

async function readWebhookBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES,
): Promise<Buffer | null> {
  try {
    return await readBody(req, maxBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'Payload too large',
          maxBytes: error.maxBytes,
        }),
      );
      // Drain unread kernel bytes without buffering so TCP close does not RST
      // before the client reads the 413 body, bounded by a hard destroy backstop.
      req.resume();
      const destroyTimer = setTimeout(() => req.destroy(), 250);
      destroyTimer.unref();
      req.once('end', () => {
        clearTimeout(destroyTimer);
        res.socket?.end();
      });
      return null;
    }
    throw error;
  }
}

export async function readWebhookJson(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES,
): Promise<{ body: Buffer; payload: Record<string, unknown> } | null> {
  const body = await readWebhookBody(req, res, maxBytes);
  if (!body) return null;
  try {
    return { body, payload: JSON.parse(body.toString()) };
  } catch {
    sendWebhookJson(res, 400, { error: 'Invalid JSON' });
    return null;
  }
}

export function sendWebhookJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function constantTimeEqualStrings(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

export function verifyGitHubSignature(body: Buffer, secret: string, signature: string): boolean {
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
  const parsed = await readWebhookJson(req, res);
  if (!parsed) return;
  const { body, payload } = parsed;

  // Match project by repo
  const repoFullName = (payload.repository as { full_name?: string } | undefined)?.full_name;
  if (!repoFullName) {
    sendWebhookJson(res, 400, { error: 'Missing repository.full_name' });
    return;
  }

  const projects = await loadProjectConfigs();
  const project = matchProjectByRepo(projects, repoFullName);
  if (!project) {
    console.log(`[webhook/github] no project matches repo ${repoFullName}`);
    sendWebhookJson(res, 200, { ignored: true, reason: `no project for repo ${repoFullName}` });
    return;
  }

  // Fail closed unless a GitHub webhook secret is configured for the matched project.
  const secret = project.webhooks?.github_secret;
  if (!secret || secret.trim().length === 0) {
    console.warn(`[webhook/github] github_secret not configured for ${project.name}`);
    sendWebhookJson(res, 401, { error: 'Webhook secret not configured' });
    return;
  }
  const sigHeader = req.headers['x-hub-signature-256'];
  if (typeof sigHeader !== 'string' || !verifyGitHubSignature(body, secret, sigHeader)) {
    console.warn(`[webhook/github] signature verification failed for ${repoFullName}`);
    sendWebhookJson(res, 401, { error: 'Invalid signature' });
    return;
  }

  // Accelerate initial PR intake only. Synchronize, labels, reviews and Project
  // field changes are discovered by durable rule/monitor polling.
  const action = payload.action as string;
  const pr = payload.pull_request as GitHubPullRequestPayload | undefined;

  if (!pr || !['opened', 'reopened', 'ready_for_review'].includes(action)) {
    sendWebhookJson(res, 200, { ignored: true, reason: `unhandled action: ${action}` });
    return;
  }

  const prNumber = pr.number;
  if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    sendWebhookJson(res, 400, { error: 'Invalid pull_request.number' });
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
    sendWebhookJson(res, 200, { routed: 'rules', repository: repoFullName });
    return;
  }
  if (route === 'unknown') {
    res.setHeader('Retry-After', '60');
    sendWebhookJson(res, 503, { error: 'Rule source membership is unavailable', retry: true });
    return;
  }

  // Check auto_dispatch (default true) for sources still using legacy dispatch.
  if (project.webhooks?.auto_dispatch === false) {
    console.log(`[webhook/github] auto_dispatch disabled for ${project.name}, skipping queue`);
    sendWebhookJson(res, 200, { ignored: true, reason: 'auto_dispatch disabled' });
    return;
  }

  // Legacy auto_dispatch blindly queues review-pr without rule predicates;
  // ignore external or deleted fork PRs unless explicitly opted in.
  if (project.webhooks?.allow_fork_prs !== true && isExternalForkPR(pr, repoFullName)) {
    console.log(
      `[webhook/github] ignoring external fork PR #${prNumber} on ${repoFullName} (allow_fork_prs not enabled)`,
    );
    sendWebhookJson(res, 200, { ignored: true, reason: 'external fork PRs are disabled' });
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
  sendWebhookJson(res, 200, {
    queued: true,
    itemId: item.id,
    flowType,
    project: project.name,
    ticketOrPr,
  });
}

// ─── Jira webhook ───

export async function handleJiraWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  resolvePrincipal: WebhookPrincipalResolver,
): Promise<void> {
  const parsed = await readWebhookJson(req, res);
  if (!parsed) return;
  const { payload } = parsed;

  // Extract issue data
  const issue = payload.issue as
    | { key?: string; fields?: { issuetype?: { name?: string }; summary?: string } }
    | undefined;
  if (!issue?.key) {
    sendWebhookJson(res, 400, { error: 'Missing issue.key' });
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
    sendWebhookJson(res, 200, { ignored: true, reason: `no project for issue ${issueKey}` });
    return;
  }

  // Fail closed unless a Jira webhook secret is configured for the matched project.
  const secret = project.webhooks?.jira_secret;
  if (!secret || secret.trim().length === 0) {
    console.warn(`[webhook/jira] jira_secret not configured for ${project.name}`);
    sendWebhookJson(res, 401, { error: 'Webhook secret not configured' });
    return;
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader !== 'string' || !constantTimeEqualStrings(`Bearer ${secret}`, authHeader)) {
    console.warn(`[webhook/jira] auth failed for ${issueKey}`);
    sendWebhookJson(res, 401, { error: 'Invalid authorization' });
    return;
  }

  // Check for status transition to "Ready for Dev" (or similar)
  const changelog = payload.changelog as
    | { items?: Array<{ field?: string; toString?: string }> }
    | undefined;
  const statusChange = changelog?.items?.find((item) => item.field === 'status');
  if (!statusChange) {
    sendWebhookJson(res, 200, { ignored: true, reason: 'no status change' });
    return;
  }

  const newStatus = statusChange.toString || '';
  console.log(
    `[webhook/jira] ${issueKey} (${issueType}) status -> "${newStatus}" (summary: ${summary})`,
  );

  // Only dispatch for Bug issue types
  if (issueType !== 'Bug') {
    sendWebhookJson(res, 200, { ignored: true, reason: `issue type "${issueType}" is not Bug` });
    return;
  }

  // Check auto_dispatch (default true)
  if (project.webhooks?.auto_dispatch === false) {
    console.log(`[webhook/jira] auto_dispatch disabled for ${project.name}, skipping queue`);
    sendWebhookJson(res, 200, { ignored: true, reason: 'auto_dispatch disabled' });
    return;
  }
  const originator = webhookOriginatorOrReject(project, 'jira', resolvePrincipal, res);
  if (!originator) return;

  const flowType: FlowType = 'fix-bug';
  const params = { flowType, project: project.name, ticketOrPr: issueKey, priority: 10 };
  const item = addItem(params, originator, {
    transportDefault: await queueTransportDefault(params),
  });

  console.log(
    `[webhook/jira] queued ${flowType} for ${issueKey} (queue item ${item.id.slice(0, 8)})`,
  );
  sendWebhookJson(res, 200, {
    queued: true,
    itemId: item.id,
    flowType,
    project: project.name,
    ticketOrPr: issueKey,
  });
}
