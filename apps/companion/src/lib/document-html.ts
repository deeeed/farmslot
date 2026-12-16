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

/**
 * A session HTML file in the native file viewer, behind the same isolation as a report. A tap
 * on a `farmslot://`, web, `file://` or relative link hands back the href for the screen's link
 * opener; relative links arrive under the document base and return as written. Anything not
 * tapped, and any other scheme, stays blocked.
 */
export function nativeHtmlNavigation(url: string, userInitiated: boolean): NativeHtmlNavigation {
  const [target] = url.split('#');
  if (target === REPORT_DOCUMENT_BASE || target === 'about:blank') return { kind: 'document' };
  if (!userInitiated) return { kind: 'blocked' };
  if (url.startsWith(REPORT_DOCUMENT_BASE)) {
    const href = decodeArtifactLink(url.slice(REPORT_DOCUMENT_BASE.length));
    return href ? { kind: 'open', href } : { kind: 'blocked' };
  }
  if (url.startsWith(REPORT_ORIGIN)) return { kind: 'blocked' };
  if (/^(?:farmslot|file):\/\//i.test(url) || isExternalWebLink(url))
    return { kind: 'open', href: url };
  return { kind: 'blocked' };
}
