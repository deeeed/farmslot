import { dropViewHash, extractDropKeyFromUrl } from '@farmslot/protocol';
import { sanitizeShareableViewRoute, validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import { uiUrl } from './ui-source.mjs';

const SAFE_CSP_HOSTNAME_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/iu;

function gatewayFrameOrigin(connection) {
  const raw = connection?.url;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    if (!SAFE_CSP_HOSTNAME_RE.test(parsed.hostname)) return null;
    parsed.protocol =
      parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:';
    return parsed.origin;
  } catch {
    return null;
  }
}

export function contentSecurityPolicyForConnection(connection = null) {
  const gatewayOrigin = gatewayFrameOrigin(connection);
  const frameSrc = gatewayOrigin ? `'self' ${gatewayOrigin}` : "'self'";
  return `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss: http: https:; img-src 'self' data: blob: http: https:; media-src 'self' blob: http: https:; font-src 'self' data:; worker-src 'self' blob:; frame-src ${frameSrc}; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/**
 * Reload the loaded UI document once a non-pending connection save changes the effective CSP
 * (e.g. pairing or switching gateways on the baked UI or dev UI), because `frame-src` is bound
 * to the document response headers.
 */
export function shouldReloadUiForCspChange({ isPending, previousCsp, nextCsp, isOnUiPage }) {
  return !isPending && isOnUiPage && Boolean(previousCsp) && previousCsp !== nextCsp;
}

export const CONTENT_SECURITY_POLICY = contentSecurityPolicyForConnection();

export function isUiPage(value, origin, developmentUrl = null) {
  try {
    const url = new URL(value);
    const target = new URL(uiUrl(origin, developmentUrl));
    return (
      !url.username &&
      !url.password &&
      url.origin === target.origin &&
      url.pathname === target.pathname
    );
  } catch {
    // Invalid URLs cannot identify a trusted app document.
    return false;
  }
}

export function isAppPage(value, origin, developmentUrl = null) {
  try {
    const url = new URL(value);
    return (
      (!url.username && !url.password && url.origin === origin && url.pathname === '/settings') ||
      isUiPage(value, origin, developmentUrl)
    );
  } catch {
    return false; // Invalid URLs are not trusted settings or UI documents.
  }
}

export function assertTrustedSender(event, window, origin, developmentUrl = null) {
  if (
    !window ||
    window.isDestroyed() ||
    event.sender !== window.webContents ||
    event.senderFrame !== window.webContents.mainFrame ||
    !isAppPage(event.senderFrame.url, origin, developmentUrl)
  ) {
    throw new Error('Untrusted desktop request.');
  }
}

/**
 * The view that an address of the connected gateway shows, `/#…` or `/drops/<key>`. The app opens it
 * signed in; a browser would ask for the gateway's credentials.
 */
export function gatewayViewRoute(value, connection) {
  const gateway = gatewayFrameOrigin(connection);
  if (!gateway || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.origin !== gateway || url.username || url.password) return null;
  const drop = extractDropKeyFromUrl(url.pathname);
  if (drop) return dropViewHash(drop);
  if (url.pathname !== '/' || url.search || !validViewRoute(url.hash)) return null;
  return sanitizeShareableViewRoute(url.hash);
}

export function linkAction(value, origin, connection, developmentUrl = null) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return 'deny'; // A malformed URL is never navigable.
  }
  if (isAppPage(value, origin, developmentUrl)) return 'internal';
  if (url.protocol === 'blob:' && url.origin === new URL(uiUrl(origin, developmentUrl)).origin)
    return 'download';
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return 'deny';
  if (url.origin === origin) return 'deny';
  if (gatewayViewRoute(value, connection)) return 'view';
  if (connection) {
    const gateway = new URL(connection.url);
    gateway.protocol = gateway.protocol === 'wss:' ? 'https:' : 'http:';
    if (url.origin === gateway.origin && url.pathname.startsWith('/api/')) return 'download';
  }
  return 'external';
}

const TRUSTED_PERMISSIONS = [
  'clipboard-read',
  'clipboard-sanitized-write',
  'deprecated-sync-clipboard-read',
  'notifications',
];

/** The microphone alone: Electron lists the types of a request, and names the one of a check. */
function isAudioOnly({ mediaTypes, mediaType }) {
  if (mediaTypes) return mediaTypes.length === 1 && mediaTypes[0] === 'audio';
  return mediaType === 'audio';
}

export function allowsPermission(
  window,
  contents,
  permission,
  details,
  origin,
  developmentUrl = null,
) {
  return Boolean(
    window &&
    !window.isDestroyed() &&
    contents === window.webContents &&
    details.isMainFrame &&
    isAppPage(details.requestingUrl, origin, developmentUrl) &&
    (TRUSTED_PERMISSIONS.includes(permission) || (permission === 'media' && isAudioOnly(details))),
  );
}
