// Static review of an HTML drop: a grant for one load, and the inspector page it opens
// (POST and GET /api/drops/:id/review). Raw content, the live preview and the viewer are served
// by clip-http.ts and share nothing with this but the stored bytes.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';

import {
  DROP_GRANT_PARAM,
  DROP_REVIEW_BLANKS,
  DROP_REVIEW_LIMITS,
  DROP_REVIEW_READY,
  DROP_REVIEW_SANDBOX,
  DROP_REVIEW_VERSION,
  type DropReviewGrant,
} from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { allowedGatewayFrameAncestors, isGatewayOriginAllowed } from '../security/origin.js';

import { DROP_FORM_IMAGE, staticReviewHtml } from './drop-review-html.js';

/** Long enough to load one frame, not to pass a link around. */
const REVIEW_LIFETIME_MS = 60 * 1000;
const TOKEN = /^([\w-]{1,2048})\.([\w-]{43})$/u;

/** What one review load is bound to. */
export interface DropReviewClaims {
  dropId: string;
  sha256: string;
  nonce: string;
  parentOrigin: string;
}

export interface DropReviewGrants {
  issue(drop: { id: string; sha256: string }, parentOrigin: string): DropReviewGrant;
  verify(token: string, drop: { id: string; sha256: string }): DropReviewClaims | undefined;
}

export function createDropReviewGrants(now = Date.now): DropReviewGrants {
  const key = randomBytes(32);
  const sign = (payload: string) => createHmac('sha256', key).update(`review\n${payload}`).digest();

  return {
    issue({ id, sha256 }, parentOrigin) {
      const nonce = randomBytes(24).toString('base64url');
      const claims = [now() + REVIEW_LIFETIME_MS, id, sha256, nonce, parentOrigin];
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const token = `${payload}.${sign(payload).toString('base64url')}`;
      const path = `/api/drops/${encodeURIComponent(id)}/review`;
      return {
        reviewUrl: `${path}?${DROP_GRANT_PARAM}=${encodeURIComponent(token)}`,
        dropId: id,
        sha256,
        nonce,
        parentOrigin,
      };
    },
    verify(token, drop) {
      const match = TOKEN.exec(token);
      if (!match) return undefined;
      const [, payload, encodedMac] = match;
      const mac = Buffer.from(encodedMac!, 'base64url');
      const expected = sign(payload!);
      if (mac.toString('base64url') !== encodedMac || mac.length !== expected.length)
        return undefined;
      if (!timingSafeEqual(expected, mac)) return undefined;
      // Signed above, so this is what `issue` wrote.
      const claims: unknown = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
      if (!Array.isArray(claims)) return undefined;
      const [expires, dropId, sha256, nonce, parentOrigin] = claims;
      if (typeof expires !== 'number' || expires <= now()) return undefined;
      if (dropId !== drop.id || sha256 !== drop.sha256) return undefined;
      if (typeof nonce !== 'string' || typeof parentOrigin !== 'string') return undefined;
      return { dropId, sha256, nonce, parentOrigin };
    },
  };
}

export const dropReviewGrants = createDropReviewGrants();

/** The page that asked, as its browser states it: the only origin its review frame reports to. */
export function reviewParentOrigin(req: IncomingMessage): string | undefined {
  const { origin, host } = req.headers;
  if (!origin || !URL.canParse(origin)) return undefined;
  const parsed = new URL(origin);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.origin !== origin || !isGatewayOriginAllowed(origin, host)) return undefined;
  // The shared check takes any name that starts with `127.` for this machine.
  const { hostname } = parsed;
  const named = parsed.host === host || allowedGatewayFrameAncestors().includes(origin);
  if (hostname.startsWith('127.') && !isLoopbackHost(hostname) && !named) return undefined;
  return origin;
}

/** Only the inspector runs. No `<base>`, forms, frames, popups or requests, and an opaque origin. */
export function dropReviewCsp(scriptHash: string): string {
  // CSP has no syntax for IPv6 hosts: browsers ignore those sources and log an error for each.
  const ancestors = allowedGatewayFrameAncestors().filter((source) => !source.includes('['));
  return [
    `sandbox ${DROP_REVIEW_SANDBOX}`,
    "default-src 'none'",
    "style-src 'unsafe-inline' data:",
    'img-src data: blob:',
    'font-src data:',
    `script-src 'sha256-${scriptHash}'`,
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors.join(' ')}`,
  ].join('; ');
}

const INSPECTOR_FILES = ['drop-review-dom.js', 'drop-review-audit.js', 'drop-review-frame.js'];
let inspectorSource: string | undefined;

function inspectorScript(claims: DropReviewClaims): string {
  // Each file is a block: they share only `inspector`.
  inspectorSource ??= INSPECTOR_FILES.map(
    (file) => `{\n${readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')}}\n`,
  ).join('');
  const { parentOrigin, nonce, dropId, sha256 } = claims;
  const config = {
    parentOrigin,
    ready: { type: DROP_REVIEW_READY, v: DROP_REVIEW_VERSION, nonce, dropId, sha256 },
    limits: DROP_REVIEW_LIMITS,
    blanks: DROP_REVIEW_BLANKS,
    formImage: DROP_FORM_IMAGE,
  };
  // `<` never appears in the inlined values, so none of them can end the script element.
  const json = JSON.stringify(config).replaceAll('<', '\\u003c');
  return `(() => {\n'use strict';\nconst inspector = { config: ${json} };\n${inspectorSource}})();`;
}

/** The review page for verified drop bytes, and the policy it must be served with. */
export async function renderDropReview(
  bytes: Buffer,
  claims: DropReviewClaims,
): Promise<{ html: Buffer; csp: string }> {
  const copy = await staticReviewHtml(bytes.toString('utf8').replace(/^\ufeff/u, ''));
  const script = inspectorScript(claims);
  const hash = createHash('sha256').update(script).digest('base64');
  // First in the document, before any author markup can change how it is parsed.
  const html = `${copy.doctype}<script>${script}</script>${copy.html}`;
  return { html: Buffer.from(html, 'utf8'), csp: dropReviewCsp(hash) };
}
