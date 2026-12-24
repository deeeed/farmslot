// The two HTTP routes GitHub itself reaches: the sign-in callback and the App's webhook (ADR-084).
import type { IncomingMessage, ServerResponse } from 'node:http';

import { readGitHubAppSecret } from '@farmslot/credential-store';
import { GITHUB_APP_WEBHOOK_PATH, GITHUB_CALLBACK_PATH, isRecord } from '@farmslot/protocol';

import type { GatewayAuthRuntime } from '../security/auth.js';
import { readWebhookJson, sendWebhookJson, verifyGitHubSignature } from '../webhook.js';

import { reportCheckFailure } from './service.js';

const PRIVATE_PAGE = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const;

export function isGitHubIdentityRoute(req: IncomingMessage): boolean {
  const path = req.url?.split('?', 1)[0];
  return (
    (req.method === 'GET' && path === GITHUB_CALLBACK_PATH) ||
    (req.method === 'POST' && path === GITHUB_APP_WEBHOOK_PATH)
  );
}

export async function serveGitHubIdentityRoute(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
): Promise<void> {
  if (!runtime.github.organization()) {
    res.writeHead(404);
    res.end();
  } else if (req.method === 'POST') await receiveAppWebhook(req, res, runtime);
  else await finishSignIn(req, res, runtime);
}

async function finishSignIn(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
): Promise<void> {
  const query = new URL(req.url ?? '', 'http://gateway').searchParams;
  const location = await runtime.github.attempts.finish(query);
  if (location) {
    res.writeHead(302, { ...PRIVATE_PAGE, Location: location });
    res.end();
    return;
  }
  res.writeHead(400, { ...PRIVATE_PAGE, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(
    'This GitHub sign-in has expired or was already used. Go back to Farmslot and start again.',
  );
}

/**
 * `member_removed` only asks for a check now: the answer comes from GitHub, so a replayed or
 * out-of-order event cannot suspend a member. Uninstalling the App suspends nobody.
 */
async function receiveAppWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
): Promise<void> {
  const parsed = await readWebhookJson(req, res);
  if (!parsed) return;
  const { body, payload } = parsed;
  const signature = req.headers['x-hub-signature-256'];
  const { id, app } = runtime.github.requireOrganization();
  const secret = readGitHubAppSecret(app.keySet, 'webhookSecret', runtime.store.env);
  if (typeof signature !== 'string' || !verifyGitHubSignature(body, secret, signature)) {
    sendWebhookJson(res, 401, { error: 'Invalid signature' });
    return;
  }
  const { organization, installation, membership, action } = payload;
  if (!isRecord(installation) || installation.id !== app.installationId) {
    sendWebhookJson(res, 202, { ignored: true });
    return;
  }
  const event = req.headers['x-github-event'];
  if (
    event === 'organization' &&
    action === 'member_removed' &&
    isRecord(organization) &&
    organization.id === id &&
    isRecord(membership) &&
    isRecord(membership.user) &&
    typeof membership.user.id === 'number'
  ) {
    // GitHub gives up on slow webhooks, so the reply does not wait for the check.
    void runtime.github.checkUser(membership.user.id).catch(reportCheckFailure);
    sendWebhookJson(res, 202, { accepted: true });
    return;
  }
  if (event === 'installation')
    console.warn(
      `[github] App installation ${String(action)}: membership is unknown until it is back`,
    );
  sendWebhookJson(res, 202, { ignored: true });
}
