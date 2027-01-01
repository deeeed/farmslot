// Requests other services send here: GitHub and Jira webhooks, and the GitHub App's own two routes.
// Also the key-bound sign-in routes, which clients call before they hold a socket.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { isGitHubIdentityRoute, serveGitHubIdentityRoute } from '../github-identity/http.js';
import type { GatewayHttpMethod } from '../observability/performance.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { isDpopRoute, serveDpopRoute } from '../security/dpop-http.js';
import { handleGitHubWebhook, handleJiraWebhook } from '../webhook.js';

import { isRunBundleImportHttpRoute, serveRunBundleImportHttpRequest } from './run-bundle-http.js';

export interface InboundRoute {
  metric: GatewayHttpMethod;
  label: string;
  serve: () => Promise<void>;
}

export function inboundRoute(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
): InboundRoute | undefined {
  const resolvePrincipal = (principalId: string) =>
    runtime.resolver.resolvePrincipalId(principalId);
  if (isGitHubIdentityRoute(req))
    return {
      metric: 'http.github-identity',
      label: 'github-identity',
      serve: () => serveGitHubIdentityRoute(req, res, runtime),
    };
  if (isDpopRoute(req, runtime))
    return {
      metric: 'http.auth-session',
      label: 'auth-session',
      serve: () => serveDpopRoute(req, res, runtime),
    };
  if (isRunBundleImportHttpRoute(req.url))
    return {
      metric: 'http.run-bundle-import',
      label: 'run-bundle-import',
      serve: () => serveRunBundleImportHttpRequest(req, res, runtime),
    };
  if (req.method !== 'POST') return undefined;
  if (req.url === '/webhook/github')
    return {
      metric: 'http.webhook-github',
      label: 'webhook/github',
      serve: () => handleGitHubWebhook(req, res, resolvePrincipal),
    };
  if (req.url === '/webhook/jira')
    return {
      metric: 'http.webhook-jira',
      label: 'webhook/jira',
      serve: () => handleJiraWebhook(req, res, resolvePrincipal),
    };
  return undefined;
}
