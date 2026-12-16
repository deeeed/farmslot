import DOMPurify, { type Config as DOMPurifyConfig } from 'dompurify';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';

declare const SAFE_HTML_BRAND: unique symbol;

/** Branded HTML string guaranteed to have passed through `sanitizeHtml()`. */
export type SafeHtml = string & { readonly [SAFE_HTML_BRAND]: true };

/**
 * DOMPurify's default safe URI allowlist extended with `blob:` strictly for callers
 * (such as authenticated gateway media documents) that rewrite verified media to local object URLs.
 * Note: `-` is placed at the end of character classes so it matches a literal hyphen, not a range.
 */
export const SAFE_MEDIA_URI_REGEXP =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;

export interface SafeHtmlOptions {
  /** Allow `blob:` URIs (for authenticated inline media object URLs). Defaults to `false`. */
  allowBlobUrls?: boolean;
  /** Preserve `target` attribute on links (e.g. `target="_blank"`). Defaults to `false`. */
  allowTargetAttr?: boolean;
  /** Tags to drop on top of DOMPurify's defaults, e.g. SVG `image` that loads its `href`. */
  forbidTags?: readonly string[];
}

function escapeHtmlFallback(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripAsciiControlAndSpace(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x20) out += value[i];
  }
  return out;
}

/**
 * Minimal deterministic sanitizer used only when running inside a headless Node.js unit-test
 * runtime where no DOM exists (`typeof document === 'undefined'`), so DOMPurify cannot initialize.
 * Browser runtimes always have `document` and either run DOMPurify or fail closed via escaping.
 */
function sanitizeWithoutDom(
  raw: string,
  allowBlobUrls: boolean,
  forbidTags: readonly string[] = [],
): string {
  // Self-closing first, so an earlier `<image/>` never pairs with a later `</image>`.
  const withoutForbidden = forbidTags.reduce((html, tag) => {
    const open = `<\\s*${tag}\\b[^>]*`;
    return html.replace(
      new RegExp(`${open}\\/\\s*>|${open}>[\\s\\S]*?<\\s*\\/\\s*${tag}\\s*>|${open}>`, 'gi'),
      '',
    );
  }, raw);
  const withoutDangerousTags = withoutForbidden
    .replace(
      /<\s*(script|iframe|object|embed|applet|base|meta)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      '',
    )
    .replace(/<\s*(script|iframe|object|embed|applet|base|meta)\b[^>]*\/?>/gi, '');
  const withoutEventHandlers = withoutDangerousTags.replace(
    /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    '',
  );
  const blockedScheme = allowBlobUrls
    ? /(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/i
    : /(?:javascript|vbscript|blob|data\s*:\s*text\/html)\s*:/i;
  return withoutEventHandlers.replace(
    /\s+(href|src|xlink:href|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, _attr: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const value = stripAsciiControlAndSpace(doubleQuoted ?? singleQuoted ?? bare ?? '');
      return blockedScheme.test(value) ? '' : match;
    },
  );
}

function buildDomPurifyConfig(options?: SafeHtmlOptions): DOMPurifyConfig {
  const base: DOMPurifyConfig = {
    RETURN_DOM: false,
    RETURN_DOM_FRAGMENT: false,
  };
  if (options?.allowBlobUrls) {
    base.ALLOWED_URI_REGEXP = SAFE_MEDIA_URI_REGEXP;
  }
  if (options?.allowTargetAttr) {
    base.ADD_ATTR = ['target'];
  }
  if (options?.forbidTags) {
    base.FORBID_TAGS = [...options.forbidTags];
  }
  return base;
}

/**
 * Sanitize untrusted or library-generated HTML through DOMPurify and return a branded `SafeHtml`
 * string. Fails closed (HTML-entity escaping) if a DOM runtime exists without DOMPurify support.
 */
export function sanitizeHtml(raw: string, options?: SafeHtmlOptions): SafeHtml {
  if (!raw) return '' as SafeHtml;
  if (typeof DOMPurify.sanitize === 'function') {
    const sanitized = DOMPurify.sanitize(raw, buildDomPurifyConfig(options));
    return String(sanitized) as SafeHtml;
  }
  if (typeof document !== 'undefined') {
    return escapeHtmlFallback(raw) as SafeHtml;
  }
  return sanitizeWithoutDom(raw, options?.allowBlobUrls === true, options?.forbidTags) as SafeHtml;
}

/**
 * Render an already-sanitized branded `SafeHtml` string via Lit's `unsafeHTML` directive.
 * Useful when callers memoize `sanitizeHtml()` across renders.
 */
export function renderSanitizedHtml(html: SafeHtml) {
  return unsafeHTML(html);
}

/**
 * Sanitize HTML via `sanitizeHtml()` and wrap it in Lit's `unsafeHTML` directive.
 * Prefer this helper over importing `unsafeHTML` directly in UI components.
 */
export function renderSafeHtml(raw: string, options?: SafeHtmlOptions) {
  return renderSanitizedHtml(sanitizeHtml(raw, options));
}
