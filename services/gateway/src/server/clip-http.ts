// clip-http.ts — authenticated, sandboxed HTTP endpoints for drop artifacts and browser viewer
// (serves /drops/* and /api/drops/*). The static review of an HTML drop is in drop-review.ts.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  DROP_GRANT_PARAM,
  DROP_LINKS_PARAM,
  type DropArtifactGrant,
  dropArtifactShortBadge,
  type DropItem,
  dropLinksUrl,
  dropViewerPath,
} from '@farmslot/protocol';

import {
  findDropByIdOrSlug,
  isValidDropLookupKey,
  readDropArtifactBytes,
} from '../methods/clip.js';
import { authorizeHttpRequest, type GatewayAuthRuntime } from '../security/auth.js';
import { allowedGatewayFrameAncestors } from '../security/origin.js';

import { withDropLinks } from './drop-links.js';
import {
  type DropReviewGrants,
  dropReviewGrants,
  renderDropReview,
  reviewParentOrigin,
} from './drop-review.js';
import { DropNestingError } from './drop-review-html.js';

const GRANT_LIFETIME_MS = 15 * 60 * 1000;
const GRANT_TOKEN_RE = /^(\d{1,16})\.([a-f0-9]{64})\.([\w-]{43})$/u;

const DROP_ARTIFACT_CONTENT_CSP_BASE =
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; script-src 'unsafe-inline'";

export function dropArtifactContentCsp(): string {
  return `${DROP_ARTIFACT_CONTENT_CSP_BASE}; frame-ancestors ${allowedGatewayFrameAncestors().join(' ')}`;
}

export const DROP_ARTIFACT_CONTENT_CSP = dropArtifactContentCsp();

export const DROP_ARTIFACT_VIEWER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

type DropGrantScope = 'content' | 'viewer';

export interface DropArtifactGrants {
  issueToken(dropId: string, sha256: string, scope: DropGrantScope): string;
  verifyToken(token: string, dropId: string, sha256: string, scope: DropGrantScope): boolean;
  issueGrantUrls(drop: DropItem): DropArtifactGrant;
}

export function createDropArtifactGrants(now = Date.now): DropArtifactGrants {
  const key = randomBytes(32);
  const sign = (scope: DropGrantScope, dropId: string, claims: string) =>
    createHmac('sha256', key).update(`${scope}\n${dropId}\n${claims}`).digest();

  const issueToken = (dropId: string, sha256: string, scope: DropGrantScope): string => {
    const claims = `${now() + GRANT_LIFETIME_MS}.${sha256}`;
    const mac = sign(scope, dropId, claims).toString('base64url');
    return `${claims}.${mac}`;
  };

  const verifyToken = (
    token: string,
    dropId: string,
    sha256: string,
    scope: DropGrantScope,
  ): boolean => {
    const match = GRANT_TOKEN_RE.exec(token);
    if (!match) return false;
    const [, expires, tokenSha, encodedMac] = match;
    if (Number(expires) <= now()) return false;
    if (tokenSha !== sha256) return false;
    const mac = Buffer.from(encodedMac!, 'base64url');
    if (mac.toString('base64url') !== encodedMac) return false;
    const expected = sign(scope, dropId, `${expires}.${sha256}`);
    return mac.length === expected.length && timingSafeEqual(expected, mac);
  };

  const issueGrantUrls = (drop: DropItem): DropArtifactGrant => {
    const sha256 = drop.artifact?.sha256;
    if (!sha256) throw new Error('Drop has no artifact');
    const contentToken = issueToken(drop.id, sha256, 'content');
    const viewerToken = issueToken(drop.id, sha256, 'viewer');
    return {
      contentUrl: `/api/drops/${encodeURIComponent(drop.id)}/content?${DROP_GRANT_PARAM}=${encodeURIComponent(contentToken)}`,
      viewerUrl: `${dropViewerPath(drop)}?${DROP_GRANT_PARAM}=${encodeURIComponent(viewerToken)}`,
    };
  };

  return { issueToken, verifyToken, issueGrantUrls };
}

export const dropArtifactGrants = createDropArtifactGrants();

type ParsedDropRoute = { kind: 'content' | 'grant' | 'review' | 'viewer'; rawKey: string };

function parseDropRoute(reqUrl: string | undefined): ParsedDropRoute | undefined {
  if (!reqUrl) return undefined;
  const queryStart = reqUrl.indexOf('?');
  const pathname = queryStart >= 0 ? reqUrl.slice(0, queryStart) : reqUrl;
  const apiMatch = /^\/api\/drops\/([^/]+)\/(content|grant|review)$/u.exec(pathname);
  if (apiMatch)
    return { kind: apiMatch[2] as 'content' | 'grant' | 'review', rawKey: apiMatch[1]! };
  const viewerMatch = /^\/drops\/([^/]+)$/u.exec(pathname);
  if (viewerMatch) return { kind: 'viewer', rawKey: viewerMatch[1]! };
  return undefined;
}

export function isDropHttpRoute(reqUrl: string | undefined): boolean {
  return parseDropRoute(reqUrl) !== undefined;
}

function decodeLookupKey(rawKey: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey);
  } catch {
    return undefined;
  }
  return isValidDropLookupKey(decoded) ? decoded : undefined;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function responseContentType(contentType: string): string {
  if (contentType === 'text/html') return 'text/html; charset=utf-8';
  if (contentType === 'text/markdown') return 'text/markdown; charset=utf-8';
  return contentType;
}

function renderViewerHtml(drop: DropItem, contentSrc: string, markdownText?: string): string {
  const artifact = drop.artifact!;
  const title = drop.label ?? artifact.fileName ?? 'Drop Artifact';
  const badge = dropArtifactShortBadge(artifact.contentType);
  const sourceParts = [drop.source ?? drop.principalId, drop.sourceKind].filter(Boolean);
  const metaParts = [
    sourceParts.join(' · '),
    formatByteSize(artifact.byteLength),
    drop.slug ? `/${drop.slug}` : undefined,
    new Date(drop.updatedAt ?? drop.createdAt).toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
  ].filter(Boolean);
  const tagsHtml = (drop.tags ?? [])
    .map((tag) => `<span class="tag">#${escapeHtml(tag)}</span>`)
    .join('');

  let bodyHtml: string;
  if (artifact.contentType === 'text/markdown') {
    bodyHtml = `<main class="md-wrap"><pre class="md-pre">${escapeHtml(markdownText ?? '')}</pre></main>`;
  } else if (
    artifact.contentType === 'image/png' ||
    artifact.contentType === 'image/jpeg' ||
    artifact.contentType === 'image/webp'
  ) {
    bodyHtml = `<main class="img-wrap"><img class="img-view" src="${escapeHtml(contentSrc)}" alt="${escapeHtml(title)}" /></main>`;
  } else {
    bodyHtml = `<iframe class="frame" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="${escapeHtml(dropLinksUrl(contentSrc))}" title="${escapeHtml(title)}"></iframe>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · Farmslot Drop</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: #0d1017; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { display: flex; flex-direction: column; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 10px 16px; background: #141923; border-bottom: 1px solid #242c3c; }
  .badge { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; padding: 3px 7px; border-radius: 5px; background: #1f6feb2e; color: #79c0ff; border: 1px solid #388bfd55; }
  .title { font-size: 14px; font-weight: 700; color: #f0f6fc; margin-right: auto; }
  .meta { font-size: 12px; color: #8b949e; }
  .tags { display: flex; flex-wrap: wrap; gap: 6px; }
  .tag { font-size: 11px; color: #a5d6ff; background: #1c2433; border: 1px solid #2d384d; border-radius: 999px; padding: 2px 8px; }
  .raw { font-size: 12px; font-weight: 600; color: #79c0ff; text-decoration: none; padding: 4px 10px; border-radius: 6px; border: 1px solid #30363d; background: #161b22; }
  .raw:hover { background: #1f2630; }
  .frame { flex: 1; width: 100%; border: 0; background: #ffffff; }
  .img-wrap { flex: 1; display: flex; align-items: center; justify-content: center; padding: 24px; overflow: auto; }
  .img-view { max-width: 100%; max-height: 100%; border-radius: 8px; box-shadow: 0 8px 32px rgba(0,0,0,0.45); }
  .md-wrap { flex: 1; overflow: auto; padding: 24px; max-width: 960px; width: 100%; margin: 0 auto; }
  .md-pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 13.5px; line-height: 1.6; background: #141923; border: 1px solid #242c3c; border-radius: 10px; padding: 20px; color: #e6edf3; }
</style>
</head>
<body>
  <header class="bar">
    <span class="badge">${escapeHtml(badge)}</span>
    <span class="title">${escapeHtml(title)}</span>
    ${tagsHtml ? `<div class="tags">${tagsHtml}</div>` : ''}
    <span class="meta">${escapeHtml(metaParts.join(' · '))}</span>
    <a class="raw" href="${escapeHtml(contentSrc)}" target="_blank" rel="noopener noreferrer">Raw</a>
  </header>
  ${bodyHtml}
</body>
</html>`;
}

function sendPlain(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(message);
}

function sendDropViewerShell(
  req: IncomingMessage,
  res: ServerResponse,
  drop: DropItem,
  bytes: Buffer,
  grants: DropArtifactGrants,
): void {
  const artifact = drop.artifact!;
  const contentToken = grants.issueToken(drop.id, artifact.sha256, 'content');
  const contentSrc = `/api/drops/${encodeURIComponent(drop.id)}/content?${DROP_GRANT_PARAM}=${encodeURIComponent(contentToken)}`;
  const markdownText =
    artifact.contentType === 'text/markdown' ? bytes.toString('utf8') : undefined;
  const htmlBytes = Buffer.from(renderViewerHtml(drop, contentSrc, markdownText), 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(htmlBytes.byteLength),
    'Content-Security-Policy': DROP_ARTIFACT_VIEWER_CSP,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(htmlBytes);
}

/** The stored bytes when they still match the drop's hash; otherwise the error is sent. */
async function readVerifiedDrop(res: ServerResponse, drop: DropItem): Promise<Buffer | undefined> {
  const bytes = await readDropArtifactBytes(drop);
  if (!bytes) {
    sendPlain(res, 404, 'Drop artifact content missing');
    return undefined;
  }
  if (createHash('sha256').update(bytes).digest('hex') !== drop.artifact!.sha256) {
    sendPlain(res, 500, 'Drop artifact integrity mismatch');
    return undefined;
  }
  return bytes;
}

function sendGrant(res: ServerResponse, grant: object): void {
  res.writeHead(201, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(grant));
}

/** `POST /api/drops/:id/(grant|review)`: signed URLs, for a caller that authenticates by header. */
async function serveDropGrant(
  { req, res, runtime, lookupKey }: DropRequest,
  issue: (drop: DropItem) => void,
): Promise<void> {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!(await authorizeHttpRequest({ runtime, req, res, resource: 'clip', headerOnly: true })))
    return;
  const drop = findDropByIdOrSlug(lookupKey);
  if (!drop?.artifact) sendPlain(res, 404, 'Drop artifact not found');
  else issue(drop);
}

interface DropRequest {
  req: IncomingMessage;
  res: ServerResponse;
  runtime: GatewayAuthRuntime;
  lookupKey: string;
}

/** The static review of an HTML drop. It opens with a review grant only, never a credential. */
async function serveDropReview(request: DropRequest, grants: DropReviewGrants): Promise<void> {
  const { req, res, lookupKey } = request;
  if (req.method === 'POST') {
    await serveDropGrant(request, (drop) => {
      const artifact = drop.artifact!;
      const parentOrigin = reviewParentOrigin(req);
      if (artifact.contentType !== 'text/html')
        sendPlain(res, 415, 'Only HTML drops have a static review');
      else if (!parentOrigin) sendPlain(res, 400, 'A static review needs an allowed page origin');
      else sendGrant(res, grants.issue({ id: drop.id, sha256: artifact.sha256 }, parentOrigin));
    });
    return;
  }
  if (req.method !== 'GET') {
    sendPlain(res, 405, 'Method not allowed');
    return;
  }
  const tokens = new URL(req.url!, 'http://gateway').searchParams.getAll(DROP_GRANT_PARAM);
  const drop = findDropByIdOrSlug(lookupKey);
  const claims =
    drop?.artifact && tokens.length === 1
      ? grants.verify(tokens[0]!, { id: drop.id, sha256: drop.artifact.sha256 })
      : undefined;
  if (!drop || !claims) {
    sendPlain(res, 401, 'Drop review link is invalid or expired');
    return;
  }
  const bytes = await readVerifiedDrop(res, drop);
  if (!bytes) return;
  let page: Awaited<ReturnType<typeof renderDropReview>>;
  try {
    page = await renderDropReview(bytes, claims);
  } catch (error) {
    if (!(error instanceof DropNestingError)) throw error;
    // The page's own shape, not a fault here: the host says the copy could not be opened.
    sendPlain(res, 422, error.message);
    return;
  }
  const { html, csp } = page;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(html.byteLength),
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(html);
}

export async function serveDropHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  grants: DropArtifactGrants = dropArtifactGrants,
  reviewGrants: DropReviewGrants = dropReviewGrants,
): Promise<void> {
  const route = parseDropRoute(req.url);
  if (!route) {
    sendPlain(res, 404, 'Not found');
    return;
  }

  const lookupKey = decodeLookupKey(route.rawKey);
  if (!lookupKey) {
    sendPlain(res, 400, 'Invalid drop identifier');
    return;
  }

  const request: DropRequest = { req, res, runtime, lookupKey };
  if (route.kind === 'review') {
    await serveDropReview(request, reviewGrants);
    return;
  }
  if (route.kind === 'grant') {
    if (req.method !== 'POST') {
      sendPlain(res, 405, 'Method not allowed');
      return;
    }
    await serveDropGrant(request, (drop) => sendGrant(res, grants.issueGrantUrls(drop)));
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPlain(res, 405, 'Method not allowed');
    return;
  }

  const { searchParams } = new URL(req.url!, 'http://gateway');
  const grantValues = searchParams.getAll(DROP_GRANT_PARAM);
  const hasGrant = grantValues.length > 0;
  let drop: DropItem | undefined;

  if (hasGrant) {
    drop = findDropByIdOrSlug(lookupKey);
    const grantToken = grantValues.length === 1 ? grantValues[0]! : '';
    const scope: DropGrantScope = route.kind === 'content' ? 'content' : 'viewer';
    if (!drop?.artifact || !grants.verifyToken(grantToken, drop.id, drop.artifact.sha256, scope)) {
      sendPlain(res, 401, 'Drop artifact link is invalid or expired');
      return;
    }
  } else {
    if (!(await authorizeHttpRequest({ runtime, req, res, resource: 'clip' }))) {
      return;
    }
    drop = findDropByIdOrSlug(lookupKey);
  }

  if (!drop?.artifact) {
    sendPlain(res, 404, 'Drop artifact not found');
    return;
  }

  const bytes = await readVerifiedDrop(res, drop);
  if (!bytes) return;

  if (route.kind === 'content') {
    // Only a preview frame asks for the link script; every other reader gets the exact bytes.
    const linked =
      drop.artifact.contentType === 'text/html' && searchParams.get(DROP_LINKS_PARAM) === '1';
    const body = linked ? withDropLinks(bytes) : bytes;
    res.writeHead(200, {
      'Content-Type': responseContentType(drop.artifact.contentType),
      'Content-Length': String(body.byteLength),
      'Content-Security-Policy': dropArtifactContentCsp(),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      ...(linked ? {} : { ETag: `"${drop.artifact.sha256}"` }),
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
    return;
  }

  // Viewer shell route (`/drops/:idOrSlug`): issue a fresh
  // short-lived content grant so the sandboxed
  // `<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox">` can load its bytes.
  sendDropViewerShell(req, res, drop, bytes, grants);
}
