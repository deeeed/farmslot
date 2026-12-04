import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  buildContainedStandaloneHtmlFrameSrcDoc,
  buildVisualCardSrcDoc,
  STANDALONE_HTML_HTTP_CSP,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeHttpRequest, type GatewayAuthRuntime } from '../security/auth.js';

import { type CopilotRuntimeController, getCopilotRuntime } from './controller.js';

const SAFE_ARTIFACT_ID_RE = /^[a-f0-9-]{36}$/i;

function applySandboxSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', STANDALONE_HTML_HTTP_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * Authenticated read-only HTTP delivery for persisted visual and standalone `.html` artifacts:
 * `GET /api/copilot-artifact?id=<opaque-id>`.
 *
 * Enforces opaque ID lookup (never raw host paths), sandboxed CSP without `allow-same-origin`,
 * and `X-Content-Type-Options: nosniff`.
 */
export async function serveCopilotArtifactRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  controller: Pick<CopilotRuntimeController, 'getArtifact'> = getCopilotRuntime(),
): Promise<void> {
  applySandboxSecurityHeaders(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return;
  }

  const authorized = await authorizeHttpRequest({
    runtime,
    req,
    res,
    resource: 'copilot-artifact',
  });
  if (!authorized) return;

  const url = new URL(req.url ?? '/api/copilot-artifact', 'http://gateway');
  if (url.searchParams.has('path') || url.searchParams.has('filePath')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Raw filesystem paths are not accepted; specify an opaque artifact id.');
    return;
  }

  const id = url.searchParams.get('id')?.trim() ?? '';
  if (!SAFE_ARTIFACT_ID_RE.test(id)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Missing or invalid artifact id');
    return;
  }

  try {
    const { artifact } = await controller.getArtifact({ id });
    const documentHtml =
      artifact.kind === 'visual'
        ? buildVisualCardSrcDoc({
            html: artifact.html,
            cardId: artifact.cardId ?? artifact.id,
            annotatable: false,
          })
        : buildContainedStandaloneHtmlFrameSrcDoc({
            html: artifact.html,
            title: artifact.title,
          });
    const body = Buffer.from(documentHtml, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(body.byteLength),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(body);
  } catch (error) {
    if (error instanceof GatewayMethodError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'INVALID_PARAMS' ? 400 : 500;
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(error.message);
      return;
    }
    throw error;
  }
}
