// clip-http.ts — authenticated, sandboxed HTTP endpoints for drop artifacts and browser viewer
// (serves canonical /drops/* & /api/drops/* and backwards-compatible /clips/* & /api/clips/*).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  CLIP_GRANT_PARAM,
  DROP_GRANT_PARAM,
  type DropArtifactGrant,
  dropArtifactShortBadge,
  type DropItem,
  dropViewerPath,
} from '@farmslot/protocol';

import {
  findDropByIdOrSlug,
  isValidDropLookupKey,
  readDropArtifactBytes,
} from '../methods/clip.js';
import { authorizeHttpRequest, type GatewayAuthRuntime } from '../security/auth.js';
import { allowedGatewayFrameAncestors } from '../security/origin.js';

const GRANT_LIFETIME_MS = 15 * 60 * 1000;
const GRANT_TOKEN_RE = /^(\d{1,16})\.([a-f0-9]{64})\.([\w-]{43})$/u;

const DROP_ARTIFACT_CONTENT_CSP_BASE =
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; script-src 'unsafe-inline'";

export function dropArtifactContentCsp(): string {
  return `${DROP_ARTIFACT_CONTENT_CSP_BASE}; frame-ancestors ${allowedGatewayFrameAncestors().join(' ')}`;
}
export const clipArtifactContentCsp = dropArtifactContentCsp;

export const DROP_ARTIFACT_CONTENT_CSP = dropArtifactContentCsp();
export const CLIP_ARTIFACT_CONTENT_CSP = DROP_ARTIFACT_CONTENT_CSP;

export const DROP_ARTIFACT_VIEWER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
export const CLIP_ARTIFACT_VIEWER_CSP = DROP_ARTIFACT_VIEWER_CSP;

type DropGrantScope = 'content' | 'viewer';
type DropRouteNamespace = 'drops' | 'clips';

export interface DropArtifactGrants {
  issueToken(dropId: string, sha256: string, scope: DropGrantScope): string;
  verifyToken(token: string, dropId: string, sha256: string, scope: DropGrantScope): boolean;
  issueGrantUrls(drop: DropItem, namespace?: DropRouteNamespace): DropArtifactGrant;
}
export type ClipArtifactGrants = DropArtifactGrants;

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

  const issueGrantUrls = (
    drop: DropItem,
    namespace: DropRouteNamespace = 'drops',
  ): DropArtifactGrant => {
    const sha256 = drop.artifact?.sha256;
    if (!sha256) throw new Error('Drop has no artifact');
    const contentToken = issueToken(drop.id, sha256, 'content');
    const viewerToken = issueToken(drop.id, sha256, 'viewer');
    const grantParam = namespace === 'clips' ? CLIP_GRANT_PARAM : DROP_GRANT_PARAM;
    const viewerPath =
      namespace === 'clips'
        ? `/clips/${encodeURIComponent(drop.slug ?? drop.id)}`
        : dropViewerPath(drop);
    return {
      contentUrl: `/api/${namespace}/${encodeURIComponent(drop.id)}/content?${grantParam}=${encodeURIComponent(contentToken)}`,
      viewerUrl: `${viewerPath}?${grantParam}=${encodeURIComponent(viewerToken)}`,
    };
  };

  return { issueToken, verifyToken, issueGrantUrls };
}
export const createClipArtifactGrants = createDropArtifactGrants;

export const dropArtifactGrants = createDropArtifactGrants();
export const clipArtifactGrants = dropArtifactGrants;

type ParsedDropRoute =
  | { kind: 'content'; namespace: DropRouteNamespace; rawKey: string }
  | { kind: 'grant'; namespace: DropRouteNamespace; rawKey: string }
  | { kind: 'viewer'; namespace: DropRouteNamespace; rawKey: string };

function parseDropRoute(reqUrl: string | undefined): ParsedDropRoute | undefined {
  if (!reqUrl) return undefined;
  const queryStart = reqUrl.indexOf('?');
  const pathname = queryStart >= 0 ? reqUrl.slice(0, queryStart) : reqUrl;
  const apiMatch = /^\/api\/(drops|clips)\/([^/]+)\/(content|grant)$/u.exec(pathname);
  if (apiMatch) {
    return {
      kind: apiMatch[3] as 'content' | 'grant',
      namespace: apiMatch[1] as DropRouteNamespace,
      rawKey: apiMatch[2]!,
    };
  }
  const viewerMatch = /^\/(drops|clips)\/([^/]+)$/u.exec(pathname);
  if (viewerMatch) {
    return {
      kind: 'viewer',
      namespace: viewerMatch[1] as DropRouteNamespace,
      rawKey: viewerMatch[2]!,
    };
  }
  return undefined;
}

export function isDropHttpRoute(reqUrl: string | undefined): boolean {
  return parseDropRoute(reqUrl) !== undefined;
}
export const isClipHttpRoute = isDropHttpRoute;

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
    bodyHtml = `<iframe class="frame" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="${escapeHtml(contentSrc)}" title="${escapeHtml(title)}"></iframe>`;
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
  namespace: DropRouteNamespace,
  grants: DropArtifactGrants,
): void {
  const artifact = drop.artifact!;
  const contentToken = grants.issueToken(drop.id, artifact.sha256, 'content');
  const grantParam = namespace === 'clips' ? CLIP_GRANT_PARAM : DROP_GRANT_PARAM;
  const contentSrc = `/api/${namespace}/${encodeURIComponent(drop.id)}/content?${grantParam}=${encodeURIComponent(contentToken)}`;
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

export async function serveDropHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  grants: DropArtifactGrants = dropArtifactGrants,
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

  const url = new URL(req.url!, 'http://gateway');

  if (route.kind === 'grant') {
    if (req.method !== 'POST') {
      sendPlain(res, 405, 'Method not allowed');
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (
      !(await authorizeHttpRequest({
        runtime,
        req,
        res,
        resource: 'clip',
        headerOnly: true,
      }))
    ) {
      return;
    }
    const drop = findDropByIdOrSlug(lookupKey);
    if (!drop?.artifact) {
      sendPlain(res, 404, 'Drop artifact not found');
      return;
    }
    const grant = grants.issueGrantUrls(drop, route.namespace);
    res.writeHead(201, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(grant));
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPlain(res, 405, 'Method not allowed');
    return;
  }

  const grantValues = [
    ...url.searchParams.getAll(DROP_GRANT_PARAM),
    ...url.searchParams.getAll(CLIP_GRANT_PARAM),
  ];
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

  const bytes = await readDropArtifactBytes(drop);
  if (!bytes) {
    sendPlain(res, 404, 'Drop artifact content missing');
    return;
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== drop.artifact.sha256) {
    sendPlain(res, 500, 'Drop artifact integrity mismatch');
    return;
  }

  if (route.kind === 'content') {
    res.writeHead(200, {
      'Content-Type': responseContentType(drop.artifact.contentType),
      'Content-Length': String(bytes.byteLength),
      'Content-Security-Policy': dropArtifactContentCsp(),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      ETag: `"${drop.artifact.sha256}"`,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(bytes);
    return;
  }

  // Viewer shell route (`/drops/:idOrSlug` or legacy `/clips/:idOrSlug`): issue a fresh
  // short-lived content grant so the sandboxed
  // `<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox">` can load its bytes.
  sendDropViewerShell(req, res, drop, bytes, route.namespace, grants);
}
export const serveClipHttpRequest = serveDropHttpRequest;
