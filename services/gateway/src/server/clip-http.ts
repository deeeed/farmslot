// clip-http.ts — authenticated, sandboxed HTTP endpoints for clip artifacts and browser viewer.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  type Clip,
  CLIP_GRANT_PARAM,
  type ClipArtifactGrant,
  clipArtifactShortBadge,
  clipViewerPath,
} from '@farmslot/protocol';

import {
  findClipByIdOrSlug,
  isValidClipLookupKey,
  readClipArtifactBytes,
} from '../methods/clip.js';
import { authorizeHttpRequest, type GatewayAuthRuntime } from '../security/auth.js';

const GRANT_LIFETIME_MS = 15 * 60 * 1000;
const GRANT_TOKEN_RE = /^(\d{1,16})\.([a-f0-9]{64})\.([\w-]{43})$/u;

export const CLIP_ARTIFACT_CONTENT_CSP =
  "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; script-src 'unsafe-inline'; frame-ancestors 'self'";

export const CLIP_ARTIFACT_VIEWER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

type ClipGrantScope = 'content' | 'viewer';

export interface ClipArtifactGrants {
  issueToken(clipId: string, sha256: string, scope: ClipGrantScope): string;
  verifyToken(token: string, clipId: string, sha256: string, scope: ClipGrantScope): boolean;
  issueGrantUrls(clip: Clip): ClipArtifactGrant;
}

export function createClipArtifactGrants(now = Date.now): ClipArtifactGrants {
  const key = randomBytes(32);
  const sign = (scope: ClipGrantScope, clipId: string, claims: string) =>
    createHmac('sha256', key).update(`${scope}\n${clipId}\n${claims}`).digest();

  const issueToken = (clipId: string, sha256: string, scope: ClipGrantScope): string => {
    const claims = `${now() + GRANT_LIFETIME_MS}.${sha256}`;
    const mac = sign(scope, clipId, claims).toString('base64url');
    return `${claims}.${mac}`;
  };

  const verifyToken = (
    token: string,
    clipId: string,
    sha256: string,
    scope: ClipGrantScope,
  ): boolean => {
    const match = GRANT_TOKEN_RE.exec(token);
    if (!match) return false;
    const [, expires, tokenSha, encodedMac] = match;
    if (Number(expires) <= now()) return false;
    if (tokenSha !== sha256) return false;
    const mac = Buffer.from(encodedMac!, 'base64url');
    if (mac.toString('base64url') !== encodedMac) return false;
    const expected = sign(scope, clipId, `${expires}.${sha256}`);
    return mac.length === expected.length && timingSafeEqual(expected, mac);
  };

  const issueGrantUrls = (clip: Clip): ClipArtifactGrant => {
    const sha256 = clip.artifact?.sha256;
    if (!sha256) throw new Error('Clip has no artifact');
    const contentToken = issueToken(clip.id, sha256, 'content');
    const viewerToken = issueToken(clip.id, sha256, 'viewer');
    return {
      contentUrl: `/api/clips/${encodeURIComponent(clip.id)}/content?${CLIP_GRANT_PARAM}=${encodeURIComponent(contentToken)}`,
      viewerUrl: `${clipViewerPath(clip)}?${CLIP_GRANT_PARAM}=${encodeURIComponent(viewerToken)}`,
    };
  };

  return { issueToken, verifyToken, issueGrantUrls };
}

export const clipArtifactGrants = createClipArtifactGrants();

type ParsedClipRoute =
  | { kind: 'content'; rawKey: string }
  | { kind: 'grant'; rawKey: string }
  | { kind: 'viewer'; rawKey: string };

function parseClipRoute(reqUrl: string | undefined): ParsedClipRoute | undefined {
  if (!reqUrl) return undefined;
  const queryStart = reqUrl.indexOf('?');
  const pathname = queryStart >= 0 ? reqUrl.slice(0, queryStart) : reqUrl;
  const apiMatch = /^\/api\/clips\/([^/]+)\/(content|grant)$/u.exec(pathname);
  if (apiMatch) {
    return {
      kind: apiMatch[2] as 'content' | 'grant',
      rawKey: apiMatch[1]!,
    };
  }
  const viewerMatch = /^\/clips\/([^/]+)$/u.exec(pathname);
  if (viewerMatch) {
    return { kind: 'viewer', rawKey: viewerMatch[1]! };
  }
  return undefined;
}

export function isClipHttpRoute(reqUrl: string | undefined): boolean {
  return parseClipRoute(reqUrl) !== undefined;
}

function decodeLookupKey(rawKey: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey);
  } catch {
    return undefined;
  }
  return isValidClipLookupKey(decoded) ? decoded : undefined;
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

function renderViewerHtml(clip: Clip, contentSrc: string, markdownText?: string): string {
  const artifact = clip.artifact!;
  const title = clip.label ?? artifact.fileName ?? 'Clip Artifact';
  const badge = clipArtifactShortBadge(artifact.contentType);
  const sourceParts = [clip.source ?? clip.principalId, clip.sourceKind].filter(Boolean);
  const metaParts = [
    sourceParts.join(' · '),
    formatByteSize(artifact.byteLength),
    clip.slug ? `/${clip.slug}` : undefined,
    new Date(clip.updatedAt ?? clip.createdAt).toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
  ].filter(Boolean);
  const tagsHtml = (clip.tags ?? [])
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
    bodyHtml = `<iframe class="frame" sandbox="allow-scripts" src="${escapeHtml(contentSrc)}" title="${escapeHtml(title)}"></iframe>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · Farmslot Clip</title>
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

export async function serveClipHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  grants: ClipArtifactGrants = clipArtifactGrants,
): Promise<void> {
  const route = parseClipRoute(req.url);
  if (!route) {
    sendPlain(res, 404, 'Not found');
    return;
  }

  const lookupKey = decodeLookupKey(route.rawKey);
  if (!lookupKey) {
    sendPlain(res, 400, 'Invalid clip identifier');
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
    const clip = findClipByIdOrSlug(lookupKey);
    if (!clip?.artifact) {
      sendPlain(res, 404, 'Clip artifact not found');
      return;
    }
    const grant = grants.issueGrantUrls(clip);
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

  const grantValues = url.searchParams.getAll(CLIP_GRANT_PARAM);
  const hasGrant = grantValues.length > 0;
  let clip: Clip | undefined;

  if (hasGrant) {
    clip = findClipByIdOrSlug(lookupKey);
    const grantToken = grantValues.length === 1 ? grantValues[0]! : '';
    const scope: ClipGrantScope = route.kind === 'content' ? 'content' : 'viewer';
    if (!clip?.artifact || !grants.verifyToken(grantToken, clip.id, clip.artifact.sha256, scope)) {
      sendPlain(res, 401, 'Clip artifact link is invalid or expired');
      return;
    }
  } else {
    if (!(await authorizeHttpRequest({ runtime, req, res, resource: 'clip' }))) {
      return;
    }
    clip = findClipByIdOrSlug(lookupKey);
  }

  if (!clip?.artifact) {
    sendPlain(res, 404, 'Clip artifact not found');
    return;
  }

  const bytes = await readClipArtifactBytes(clip);
  if (!bytes) {
    sendPlain(res, 404, 'Clip artifact content missing');
    return;
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== clip.artifact.sha256) {
    sendPlain(res, 500, 'Clip artifact integrity mismatch');
    return;
  }

  if (route.kind === 'content') {
    res.writeHead(200, {
      'Content-Type': responseContentType(clip.artifact.contentType),
      'Content-Length': String(bytes.byteLength),
      'Content-Security-Policy': CLIP_ARTIFACT_CONTENT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      ETag: `"${clip.artifact.sha256}"`,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(bytes);
    return;
  }

  // Viewer shell route (`/clips/:idOrSlug`): issue a fresh short-lived content grant
  // so the sandboxed `<iframe sandbox="allow-scripts">` (opaque origin) can load its bytes.
  const contentToken = grants.issueToken(clip.id, clip.artifact.sha256, 'content');
  const contentSrc = `/api/clips/${encodeURIComponent(clip.id)}/content?${CLIP_GRANT_PARAM}=${encodeURIComponent(contentToken)}`;
  const markdownText =
    clip.artifact.contentType === 'text/markdown' ? bytes.toString('utf8') : undefined;
  const html = renderViewerHtml(clip, contentSrc, markdownText);
  const htmlBytes = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(htmlBytes.byteLength),
    'Content-Security-Policy': CLIP_ARTIFACT_VIEWER_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(htmlBytes);
}
