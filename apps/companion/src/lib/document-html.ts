/**
 * A retained HTML report renders in a WebView, isolated the way Command Center isolates it:
 * the shared artifact CSP, no scripts, and every navigation decided here. Relative links
 * open the retained artifact they name, web links open outside the app on a tap, and
 * nothing else loads.
 */
import {
  ARTIFACT_HTML_CSP,
  buildArtifactUrlResolver,
  decodeArtifactLink,
  isExternalWebLink,
  reportVideoLinks,
} from '@farmslot/review-dispatch';

/** The page's own origin: unreachable, so a relative link arrives as a URL that maps back. */
const REPORT_ORIGIN = 'https://farmslot-report.invalid/';
export const REPORT_DOCUMENT_BASE = `${REPORT_ORIGIN}document/`;

const META_TAG = /<meta\b[^>]*>/gi;

/**
 * The report behind the shared CSP. Every authored meta tag goes, as Command Center's
 * sanitizer drops them: a refresh could leave the page unasked, however its value is
 * encoded. Removal repeats so that it cannot join the pieces of a new tag.
 */
export function isolatedReportHtml(
  html: string,
  resolveArtifact?: (relativeHref: string) => string | null,
): string {
  let stripped = html;
  for (let previous = ''; previous !== stripped; ) {
    previous = stripped;
    stripped = stripped.replace(META_TAG, '');
  }
  stripped = reportVideoLinks(stripped, (path) => Boolean(resolveArtifact?.(path)));
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP}">`;
  return /<head\b[^>]*>/i.test(stripped)
    ? stripped.replace(/<head\b[^>]*>/i, (tag) => `${tag}${head}`)
    : `${head}${stripped}`;
}

/** Report links resolve to retained artifacts exactly as Command Center resolves them. */
export function reportArtifactResolver(
  artifactPaths: Iterable<string>,
  reportPath: string,
): (relativeHref: string) => string | null {
  return buildArtifactUrlResolver(artifactPaths, (path) => path, reportPath);
}

/**
 * Whether a WebView navigation came from a tap. Android passes neither the frame nor the
 * navigation type; with scripts off and authored meta tags removed, a page navigation there
 * comes from a tap.
 */
export function webViewTapped(
  request: { isTopFrame?: boolean; navigationType?: string },
  os: string,
): boolean {
  return request.isTopFrame !== false && (os === 'android' || request.navigationType === 'click');
}

export type ReportNavigation =
  | { kind: 'document' }
  | { kind: 'artifact'; path: string }
  | { kind: 'external'; url: string }
  | { kind: 'blocked' };

export function reportNavigation(
  url: string,
  resolveArtifact: (relativeHref: string) => string | null,
  userInitiated: boolean,
): ReportNavigation {
  const [target] = url.split('#');
  // The initial load and in-page anchors stay in the report.
  if (target === REPORT_DOCUMENT_BASE || target === 'about:blank') return { kind: 'document' };
  if (!userInitiated) return { kind: 'blocked' };
  if (target.startsWith(REPORT_DOCUMENT_BASE)) {
    const href = decodeArtifactLink(target.slice(REPORT_DOCUMENT_BASE.length));
    const path = href === null ? null : resolveArtifact(href);
    return path ? { kind: 'artifact', path } : { kind: 'blocked' };
  }
  if (!url.startsWith(REPORT_ORIGIN) && isExternalWebLink(url)) return { kind: 'external', url };
  return { kind: 'blocked' };
}

export type NativeHtmlNavigation =
  | { kind: 'document' }
  | { kind: 'open'; href: string }
  | { kind: 'blocked' };

const WORKSPACE_ROOT = '__workspace__/__root__/';
const HOME_ROOT = '__home__/__root__/';
const encodeFolder = (folder: string) => folder.split('/').map(encodeURIComponent).join('/');

/**
 * The page URL a session HTML file renders at: its own folder under the report origin, so
 * the WebView resolves `../` links the way a browser would against the real file. Workspace
 * and home files sit under a marker root; a link that leaves it, including a `/` path that
 * cannot be told apart from a deep climb, is blocked.
 */
export function nativeHtmlDocumentBase(filePath: string): string {
  const folder = filePath.slice(0, filePath.lastIndexOf('/') + 1);
  if (folder.startsWith('~/'))
    return `${REPORT_ORIGIN}${HOME_ROOT}${encodeFolder(folder.slice(2))}`;
  if (folder.startsWith('/')) return `${REPORT_ORIGIN}${encodeFolder(folder.slice(1))}`;
  return `${REPORT_ORIGIN}${WORKSPACE_ROOT}${encodeFolder(folder)}`;
}

/** A resolved page URL back as a file href the screen's link opener reads. */
function nativeHtmlFileHref(url: string, baseUrl: string): string | null {
  const rest = url.slice(REPORT_ORIGIN.length);
  const end = rest.search(/[?#]/);
  const suffix = end < 0 ? '' : rest.slice(end);
  const path = decodeArtifactLink(end < 0 ? rest : rest.slice(0, end));
  if (path === null || path.includes('\0')) return null;
  // An authored `~/` link resolves under the page's folder; it names the home folder.
  const home = `/${path}`.lastIndexOf('/~/');
  if (home >= 0) return `${path.slice(home)}${suffix}`;
  const base = baseUrl.slice(REPORT_ORIGIN.length);
  // From a workspace or home page, anything outside its marker root climbed out of it.
  if (base.startsWith(HOME_ROOT))
    return path.startsWith(HOME_ROOT) ? `~/${path.slice(HOME_ROOT.length)}${suffix}` : null;
  if (!base.startsWith(WORKSPACE_ROOT))
    return /^__(?:home|workspace)__\//.test(path) ? null : `/${path}${suffix}`;
  if (!path.startsWith(WORKSPACE_ROOT)) return null;
  // Relative to the opened file's folder, as the opener resolves workspace links.
  const from = decodeURIComponent(base.slice(WORKSPACE_ROOT.length)).split('/').slice(0, -1);
  const to = path.slice(WORKSPACE_ROOT.length).split('/');
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++;
  return `${'../'.repeat(from.length - shared)}${to.slice(shared).join('/')}${suffix}`;
}

/**
 * A session HTML file in the native file viewer, behind the same isolation as a report. A tap
 * on a `farmslot://`, web, `file://` or local file link hands back the href for the screen's
 * link opener. Anything not tapped, and any other scheme, stays blocked.
 */
export function nativeHtmlNavigation(
  url: string,
  userInitiated: boolean,
  baseUrl: string,
): NativeHtmlNavigation {
  const [target] = url.split('#');
  if (target === baseUrl || target === 'about:blank') return { kind: 'document' };
  if (!userInitiated) return { kind: 'blocked' };
  if (url.startsWith(REPORT_ORIGIN)) {
    const href = nativeHtmlFileHref(url, baseUrl);
    return href ? { kind: 'open', href } : { kind: 'blocked' };
  }
  if (/^(?:farmslot|file):\/\//i.test(url) || isExternalWebLink(url))
    return { kind: 'open', href: url };
  return { kind: 'blocked' };
}
