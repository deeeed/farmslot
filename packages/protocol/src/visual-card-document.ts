export const VISUAL_CARD_CSP_BASE =
  "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

export const STANDALONE_HTML_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none';";

export const STANDALONE_HTML_HTTP_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'";

export function buildVisualCardCsp(scriptNonce: string): string {
  return `default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; img-src data:; font-src data:;`;
}

export const VISUAL_CARD_MIN_VIEWPORT_HEIGHT = 180;
export const VISUAL_CARD_MAX_VIEWPORT_HEIGHT = 720;
export const VISUAL_CARD_DEFAULT_HEIGHT = 360;
const MAX_TEXT_SNIPPET_CHARS = 120;
const MAX_SELECTOR_CHARS = 300;
const MAX_TAG_NAME_CHARS = 64;
const MAX_CARD_ID_CHARS = 240;

export type VisualCardTheme = 'dark' | 'light';

export interface BuildVisualCardSrcDocInput {
  html: string;
  theme?: VisualCardTheme;
  cardId: string;
  annotatable?: boolean;
  /** Optional deterministic nonce for testing; defaults to a fresh cryptographic 128-bit hex nonce. */
  nonce?: string;
}

export interface BuildStandaloneHtmlSandboxSrcDocInput {
  html: string;
  title?: string;
  theme?: VisualCardTheme;
}

export interface VisualCardAnnotation {
  selector: string;
  tagName?: string;
  textSnippet?: string;
  note: string;
}

export interface VisualCardPin {
  selector: string;
  index: number;
}

export interface FormatVisualAnnotationsPromptInput {
  title: string;
  annotations: readonly VisualCardAnnotation[];
}

export type VisualBridgeHostMessage =
  | { type: 'farmslot-visual:set-annotate'; enabled: boolean }
  | { type: 'farmslot-visual:sync-pins'; pins: readonly VisualCardPin[] }
  | { type: 'farmslot-visual:clear-pins' };

export type VisualBridgeFrameMessage =
  | { type: 'farmslot-visual:height'; cardId: string; height: number }
  | {
      type: 'farmslot-visual:select';
      cardId: string;
      selector: string;
      tagName: string;
      textSnippet: string;
    };

const SAFE_NONCE_RE = /^[a-zA-Z0-9_-]{16,128}$/;
const FULL_DOC_RE = /<!doctype\b|<html\b|<body\b/i;
const HEAD_BLOCK_RE = /<head\b[^>]*>([\s\S]*?)<\/head>/i;
const BODY_BLOCK_RE = /<body\b[^>]*>([\s\S]*?)<\/body>/i;
const STYLE_BLOCK_RE = /<style\b[^>]*>[\s\S]*?<\/style>/gi;

/** Elements whose entire subtree (content + tags) must be removed from authored visual HTML. */
const DROP_WITH_CONTENT_TAGS = new Set([
  'script',
  'noscript',
  'iframe',
  'object',
  'embed',
  'applet',
  'frame',
  'frameset',
  'portal',
  'title',
  'textarea',
]);

/** Allowlisted HTML and SVG presentation/diagram elements permitted inside visual cards. */
const ALLOWED_VISUAL_TAGS = new Set([
  // HTML layout, typography, tables, disclosure, media
  'a',
  'abbr',
  'article',
  'aside',
  'b',
  'blockquote',
  'br',
  'button',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'label',
  'li',
  'main',
  'mark',
  'meter',
  'nav',
  'ol',
  'p',
  'pre',
  'progress',
  'q',
  's',
  'samp',
  'section',
  'small',
  'span',
  'strong',
  'style',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'u',
  'ul',
  'var',
  'wbr',
  // SVG diagram primitives
  'circle',
  'clippath',
  'defs',
  'desc',
  'ellipse',
  'feblend',
  'fecolormatrix',
  'fecomponenttransfer',
  'fecomposite',
  'fedropshadow',
  'feflood',
  'fegaussianblur',
  'femerge',
  'femergenode',
  'feoffset',
  'filter',
  'g',
  'line',
  'lineargradient',
  'marker',
  'mask',
  'path',
  'pattern',
  'polygon',
  'polyline',
  'radialgradient',
  'rect',
  'stop',
  'svg',
  'symbol',
  'text',
  'textpath',
  'tspan',
  'use',
]);

const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml);/i;

function generateBridgeNonce(override?: string): string {
  if (override && SAFE_NONCE_RE.test(override)) return override;
  const bytes = new Uint8Array(16);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isSafeFragmentRef(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('#') && !/[\r\n\s]/.test(trimmed);
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeStyleContent(cssText: string): string {
  return cssText
    .replace(/<\/style/gi, '')
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    .replace(/url\(\s*(['"]?)\s*(?!data:image\/|#)[^)]*\1\s*\)/gi, 'none');
}

interface ParsedTagResult {
  endIndex: number;
  isClosing: boolean;
  isSelfClosing: boolean;
  tagName: string;
  attrs: Array<{ name: string; value?: string }>;
}

/**
 * Quote-aware HTML/SVG tag scanner. Unlike regex matching (`<[^>]*>`), this properly tracks
 * single- and double-quoted attribute values containing `>` so authored markup cannot split
 * tags or smuggle navigation/script attributes past sanitization.
 */
function scanHtmlTag(source: string, startIndex: number): ParsedTagResult | null {
  const len = source.length;
  let i = startIndex + 1;
  if (i >= len) return null;

  let isClosing = false;
  if (source[i] === '/') {
    isClosing = true;
    i += 1;
  }

  const nameStart = i;
  while (i < len && /[a-zA-Z0-9:-]/.test(source[i]!)) {
    i += 1;
  }
  const tagName = source.slice(nameStart, i);
  if (!tagName || !/^[a-zA-Z]/.test(tagName)) return null;

  const attrs: Array<{ name: string; value?: string }> = [];
  let isSelfClosing = false;

  while (i < len) {
    while (i < len && /\s/.test(source[i]!)) i += 1;
    if (i >= len) return null;
    if (source[i] === '>') {
      return { endIndex: i + 1, isClosing, isSelfClosing, tagName, attrs };
    }
    if (source[i] === '/' && source[i + 1] === '>') {
      isSelfClosing = true;
      return { endIndex: i + 2, isClosing, isSelfClosing, tagName, attrs };
    }

    const attrStart = i;
    while (i < len && !/[\s=/>"'<]/.test(source[i]!)) i += 1;
    const attrName = source.slice(attrStart, i);
    if (!attrName) {
      i += 1;
      continue;
    }

    while (i < len && /\s/.test(source[i]!)) i += 1;
    if (source[i] !== '=') {
      attrs.push({ name: attrName });
      continue;
    }
    i += 1;
    while (i < len && /\s/.test(source[i]!)) i += 1;

    let value = '';
    const quote = source[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valStart = i;
      while (i < len && source[i] !== quote) i += 1;
      value = source.slice(valStart, i);
      if (i < len && source[i] === quote) i += 1;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(source[i]!)) i += 1;
      value = source.slice(valStart, i);
    }
    attrs.push({ name: attrName, value });
  }

  return null;
}

function isAllowedVisualAttribute(
  lowerTag: string,
  attrName: string,
  value: string | undefined,
): boolean {
  const lower = attrName.toLowerCase();
  if (!/^[a-z][a-z0-9_.:-]*$/.test(lower)) return false;
  if (lower.startsWith('on')) return false;
  if (
    lower === 'target' ||
    lower === 'action' ||
    lower === 'formaction' ||
    lower === 'srcdoc' ||
    lower === 'ping' ||
    lower === 'xmlns' ||
    lower === 'srcset' ||
    lower === 'poster' ||
    lower === 'background'
  ) {
    return false;
  }
  if (lower === 'href' || lower === 'xlink:href') {
    return value !== undefined && isSafeFragmentRef(value);
  }
  if (lower === 'src') {
    return lowerTag === 'img' && value !== undefined && SAFE_DATA_IMAGE_URI_RE.test(value.trim());
  }
  if (lower === 'style' && value !== undefined) {
    if (/url\s*\(\s*(['"]?)\s*(?!data:image\/|#)/i.test(value)) return false;
    if (/expression\s*\(|javascript:/i.test(value)) return false;
  }
  return true;
}

/**
 * Quote-aware allowlist sanitizer for authored visual HTML/SVG/CSS.
 * Strips disallowed elements (scripts, iframes, forms, meta/base/link, embeds) and all
 * external navigation or inline-script attributes while keeping safe diagrams and `#fragment` refs.
 */
function sanitizeVisualFragment(rawHtml: string): string {
  const out: string[] = [];
  const len = rawHtml.length;
  let i = 0;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      out.push(rawHtml.slice(i));
      break;
    }
    if (lt > i) {
      out.push(rawHtml.slice(i, lt));
    }

    // Strip HTML comments completely.
    if (rawHtml.startsWith('<!--', lt)) {
      const commentEnd = rawHtml.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }

    // Strip doctype / processing instructions / CDATA declarations.
    if (rawHtml[lt + 1] === '!' || rawHtml[lt + 1] === '?') {
      const declEnd = rawHtml.indexOf('>', lt + 2);
      i = declEnd === -1 ? len : declEnd + 1;
      continue;
    }

    const parsed = scanHtmlTag(rawHtml, lt);
    if (!parsed) {
      out.push('&lt;');
      i = lt + 1;
      continue;
    }

    const lowerTag = parsed.tagName.toLowerCase();
    i = parsed.endIndex;

    if (DROP_WITH_CONTENT_TAGS.has(lowerTag)) {
      if (!parsed.isClosing && !parsed.isSelfClosing) {
        const closeRe = new RegExp(`</${lowerTag}\\s*>`, 'gi');
        closeRe.lastIndex = i;
        const closeMatch = closeRe.exec(rawHtml);
        i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      }
      continue;
    }

    if (lowerTag === 'style') {
      if (parsed.isClosing || parsed.isSelfClosing) continue;
      const closeRe = /<\/style\s*>/gi;
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(rawHtml);
      const cssEnd = closeMatch ? closeMatch.index : len;
      const safeCss = sanitizeStyleContent(rawHtml.slice(i, cssEnd));
      out.push(`<style>${safeCss}</style>`);
      i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      continue;
    }

    if (!ALLOWED_VISUAL_TAGS.has(lowerTag)) {
      continue;
    }

    if (parsed.isClosing) {
      out.push(`</${parsed.tagName}>`);
      continue;
    }

    const safeAttrs: string[] = [];
    for (const attr of parsed.attrs) {
      if (!isAllowedVisualAttribute(lowerTag, attr.name, attr.value)) continue;
      if (attr.value === undefined) {
        safeAttrs.push(attr.name);
      } else {
        safeAttrs.push(`${attr.name}="${escapeHtmlAttr(attr.value)}"`);
      }
    }
    const attrPart = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
    const selfClose = parsed.isSelfClosing ? ' /' : '';
    out.push(`<${parsed.tagName}${attrPart}${selfClose}>`);
  }

  return out.join('');
}

function extractVisualHtmlParts(rawHtml: string): { headStyles: string; bodyHtml: string } {
  const trimmed = rawHtml.trim();
  if (!FULL_DOC_RE.test(trimmed)) {
    return { headStyles: '', bodyHtml: sanitizeVisualFragment(trimmed) };
  }

  const headMatch = HEAD_BLOCK_RE.exec(trimmed);
  const rawHeadStyles = headMatch ? (headMatch[1]?.match(STYLE_BLOCK_RE) ?? []).join('\n') : '';
  const headStyles = rawHeadStyles ? sanitizeVisualFragment(rawHeadStyles) : '';

  const bodyMatch = BODY_BLOCK_RE.exec(trimmed);
  if (bodyMatch) {
    return { headStyles, bodyHtml: sanitizeVisualFragment((bodyMatch[1] ?? '').trim()) };
  }

  const withoutOuter = trimmed
    .replace(/<!doctype\b[^>]*>/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '')
    .replace(HEAD_BLOCK_RE, '')
    .replace(/<\/?body\b[^>]*>/gi, '')
    .trim();
  return { headStyles, bodyHtml: sanitizeVisualFragment(withoutOuter) };
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function themeCssVariables(theme: VisualCardTheme): string {
  if (theme === 'light') {
    return `:root {
  color-scheme: light;
  --fs-bg: #f8fafc;
  --fs-surface: #ffffff;
  --fs-surface-2: #f1f5f9;
  --fs-text: #0f172a;
  --fs-muted: #475569;
  --fs-border: #cbd5e1;
  --fs-accent: #4f46e5;
  --fs-success: #059669;
  --fs-warning: #d97706;
  --fs-danger: #dc2626;
}`;
  }
  return `:root {
  color-scheme: dark;
  --fs-bg: #0a0a0f;
  --fs-surface: #12121a;
  --fs-surface-2: #1a1a2e;
  --fs-text: #e0e0e8;
  --fs-muted: #8888a0;
  --fs-border: #2a2a44;
  --fs-accent: #6366f1;
  --fs-success: #00ff88;
  --fs-warning: #f59e0b;
  --fs-danger: #ff4466;
}`;
}

const BASE_VISUAL_STYLES = `
*, *::before, *::after {
  box-sizing: border-box;
}
html, body {
  margin: 0;
  padding: 0;
  background: var(--fs-bg);
  color: var(--fs-text);
  font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  overflow-x: auto;
}
#__fs-visual-root {
  padding: 16px;
  position: relative;
}
h1, h2, h3, h4 {
  margin: 0 0 10px;
  line-height: 1.28;
  color: var(--fs-text);
  font-weight: 700;
}
h1 { font-size: 1.3rem; }
h2 { font-size: 1.1rem; }
h3 { font-size: 0.98rem; }
h4 { font-size: 0.9rem; }
p {
  margin: 0 0 10px;
  color: var(--fs-text);
}
small, .muted {
  color: var(--fs-muted);
}
a {
  color: var(--fs-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
code, pre {
  font-family: 'SF Mono', 'Cascadia Code', 'Fira Code', 'JetBrains Mono', ui-monospace, monospace;
}
code {
  background: var(--fs-surface-2);
  border: 1px solid var(--fs-border);
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 0.86em;
}
pre {
  background: var(--fs-surface);
  border: 1px solid var(--fs-border);
  border-radius: 8px;
  padding: 12px;
  overflow-x: auto;
  margin: 0 0 12px;
  font-size: 0.84em;
  line-height: 1.45;
}
pre code {
  background: transparent;
  border: 0;
  padding: 0;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 0 0 12px;
  background: var(--fs-surface);
  border: 1px solid var(--fs-border);
  border-radius: 8px;
  overflow: hidden;
  font-size: 0.9em;
}
th, td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--fs-border);
  vertical-align: top;
}
th {
  background: var(--fs-surface-2);
  color: var(--fs-text);
  font-weight: 700;
  font-size: 0.82em;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
tr:last-child td {
  border-bottom: 0;
}
svg {
  max-width: 100%;
  height: auto;
  display: block;
}
.card, .panel, .box {
  background: var(--fs-surface);
  border: 1px solid var(--fs-border);
  border-radius: 10px;
  padding: 12px 14px;
}
html[data-fs-annotate="on"],
html[data-fs-annotate="on"] * {
  cursor: crosshair !important;
}
.__fs-visual-hover {
  outline: 2px dashed var(--fs-accent) !important;
  outline-offset: 2px !important;
}
.__fs-visual-pinned {
  outline: 2px solid var(--fs-accent) !important;
  outline-offset: 2px !important;
}
#__fs-visual-pin-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483647;
  overflow: visible;
}
.__fs-visual-badge {
  position: fixed;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--fs-accent);
  color: #ffffff;
  border: 2px solid var(--fs-bg);
  font-family: -apple-system, BlinkMacSystemFont, sans-serif;
  font-size: 11px;
  font-weight: 700;
  line-height: 16px;
  text-align: center;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
  pointer-events: none;
  transform: translate(-40%, -40%);
}
`;

function buildBridgeScript(cardId: string, annotatable: boolean): string {
  const safeCardId = safeInlineJson(cardId);
  const safeAnnotatable = annotatable ? 'true' : 'false';
  return `(function () {
  var CARD_ID = ${safeCardId};
  var ANNOTATABLE = ${safeAnnotatable};
  var annotateEnabled = false;
  var hoveredEl = null;
  var savedPins = [];
  var draftPin = null;
  var lastReportedHeight = 0;
  var rafHeight = 0;

  function postToHost(payload) {
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      } else if (window.parent && window.parent !== window) {
        window.parent.postMessage(payload, '*');
      }
    } catch (_err) {}
  }

  function escapeIdent(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return String(value).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  }

  function escapeAttr(value) {
    return String(value).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  }

  function elementTagSelector(el) {
    if (el.localName) return el.localName;
    return (el.tagName || 'div').toLowerCase();
  }

  function isIgnoredTarget(el) {
    if (!el || el.nodeType !== 1) return true;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'html' || tag === 'body') return true;
    if (el.id === '__fs-visual-root' || el.id === '__fs-visual-pin-layer') return true;
    if (el.closest && el.closest('#__fs-visual-pin-layer')) return true;
    return false;
  }

  function isUniqueSelector(selector, target) {
    if (!selector || selector.length > ${MAX_SELECTOR_CHARS}) return false;
    try {
      var matches = document.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === target;
    } catch (_e) {
      return false;
    }
  }

  function segmentForElement(current, includeClasses) {
    var tag = elementTagSelector(current);
    var part = escapeIdent(tag);
    if (includeClasses) {
      var rawClass = typeof current.className === 'string'
        ? current.className
        : (current.className && typeof current.className.baseVal === 'string' ? current.className.baseVal : '');
      var classes = rawClass.trim().split(/\\s+/).filter(function (c) {
        return c && c.indexOf('__fs-visual-') !== 0;
      }).slice(0, 2);
      if (classes.length > 0) {
        part += '.' + classes.map(escapeIdent).join('.');
      }
    }
    var parent = current.parentElement;
    if (parent) {
      var sameTag = [];
      for (var i = 0; i < parent.children.length; i += 1) {
        if (elementTagSelector(parent.children[i]) === tag) {
          sameTag.push(parent.children[i]);
        }
      }
      if (sameTag.length > 1) {
        var idx = sameTag.indexOf(current);
        if (idx >= 0) part += ':nth-of-type(' + (idx + 1) + ')';
      }
    }
    return part;
  }

  function computeSelector(el) {
    if (!el || isIgnoredTarget(el)) return '';
    if (el.id && el.id.indexOf('__fs-visual') !== 0) {
      var byId = '#' + escapeIdent(el.id);
      if (isUniqueSelector(byId, el)) return byId;
    }
    var testId = el.getAttribute && el.getAttribute('data-testid');
    if (testId) {
      var byTestId = '[data-testid="' + escapeAttr(testId) + '"]';
      if (isUniqueSelector(byTestId, el)) return byTestId;
    }

    var segments = [];
    var current = el;
    while (current && !isIgnoredTarget(current)) {
      if (current.id && current.id.indexOf('__fs-visual') !== 0) {
        var idAnchor = '#' + escapeIdent(current.id);
        var withId = segments.length > 0 ? idAnchor + ' > ' + segments.join(' > ') : idAnchor;
        if (isUniqueSelector(withId, el)) return withId;
      }
      var curTestId = current.getAttribute && current.getAttribute('data-testid');
      if (curTestId) {
        var tidAnchor = '[data-testid="' + escapeAttr(curTestId) + '"]';
        var withTid = segments.length > 0 ? tidAnchor + ' > ' + segments.join(' > ') : tidAnchor;
        if (isUniqueSelector(withTid, el)) return withTid;
      }
      segments.unshift(segmentForElement(current, true));
      var candidate = segments.join(' > ');
      if (isUniqueSelector(candidate, el)) return candidate;
      current = current.parentElement;
    }

    var anchored = [];
    var cursor = el;
    while (cursor && !isIgnoredTarget(cursor)) {
      anchored.unshift(segmentForElement(cursor, false));
      cursor = cursor.parentElement;
    }
    var rootCandidate = '#__fs-visual-root > ' + anchored.join(' > ');
    if (isUniqueSelector(rootCandidate, el)) return rootCandidate;
    return '';
  }

  function extractTextSnippet(el) {
    var raw = (el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!raw && el.getAttribute) {
      raw = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '')
        .replace(/\\s+/g, ' ')
        .trim();
    }
    if (raw.length > ${MAX_TEXT_SNIPPET_CHARS}) {
      return raw.slice(0, ${MAX_TEXT_SNIPPET_CHARS - 1}) + '\\u2026';
    }
    return raw;
  }

  function renderPinBadges() {
    var layer = document.getElementById('__fs-visual-pin-layer');
    if (!layer) return;
    layer.innerHTML = '';
    var highlighted = document.querySelectorAll('.__fs-visual-pinned');
    for (var i = 0; i < highlighted.length; i += 1) {
      highlighted[i].classList.remove('__fs-visual-pinned');
    }
    var allEntries = savedPins.slice();
    if (draftPin) {
      allEntries.push({
        selector: draftPin.selector,
        index: savedPins.length + 1,
        el: draftPin.el
      });
    }
    for (var j = 0; j < allEntries.length; j += 1) {
      var entry = allEntries[j];
      var target = entry.el;
      if (!target || !document.contains(target)) {
        try { target = document.querySelector(entry.selector); } catch (_e) { target = null; }
        entry.el = target;
      }
      if (!target || typeof target.getBoundingClientRect !== 'function') continue;
      target.classList.add('__fs-visual-pinned');
      var rect = target.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      var badge = document.createElement('div');
      badge.className = '__fs-visual-badge';
      badge.textContent = String(entry.index);
      badge.style.left = Math.max(10, Math.round(rect.left)) + 'px';
      badge.style.top = Math.max(10, Math.round(rect.top)) + 'px';
      layer.appendChild(badge);
    }
  }

  function clearHover() {
    if (hoveredEl && hoveredEl.classList) {
      hoveredEl.classList.remove('__fs-visual-hover');
    }
    hoveredEl = null;
  }

  function setAnnotate(enabled) {
    annotateEnabled = Boolean(ANNOTATABLE && enabled);
    if (document.documentElement) {
      document.documentElement.setAttribute('data-fs-annotate', annotateEnabled ? 'on' : 'off');
    }
    if (!annotateEnabled) {
      clearHover();
      draftPin = null;
    }
    renderPinBadges();
  }

  function clearPins() {
    savedPins = [];
    draftPin = null;
    renderPinBadges();
  }

  function syncPins(pins) {
    savedPins = [];
    draftPin = null;
    if (Array.isArray(pins)) {
      for (var i = 0; i < pins.length; i += 1) {
        var item = pins[i];
        if (!item || typeof item.selector !== 'string' || !item.selector) continue;
        var num = typeof item.index === 'number' && item.index > 0 ? Math.floor(item.index) : i + 1;
        var target = null;
        try { target = document.querySelector(item.selector); } catch (_e) { target = null; }
        savedPins.push({ selector: item.selector, index: num, el: target });
      }
    }
    renderPinBadges();
  }

  function measureHeight() {
    if (rafHeight) cancelAnimationFrame(rafHeight);
    rafHeight = requestAnimationFrame(function () {
      rafHeight = 0;
      var root = document.getElementById('__fs-visual-root');
      if (!root) return;
      var rect = typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
      var h = Math.ceil(Math.max(root.scrollHeight || 0, rect ? rect.height : 0));
      if (h > 0 && Math.abs(h - lastReportedHeight) >= 1) {
        lastReportedHeight = h;
        postToHost({ type: 'farmslot-visual:height', cardId: CARD_ID, height: h });
      }
      renderPinBadges();
    });
  }

  function scrollToFragment(href) {
    var rawId = href.slice(1);
    if (!rawId) return;
    var decoded = rawId;
    try { decoded = decodeURIComponent(rawId); } catch (_e) {}
    var dest = document.getElementById(decoded);
    if (!dest) {
      try { dest = document.querySelector('[name="' + escapeAttr(decoded) + '"]'); } catch (_e) {}
    }
    if (dest && typeof dest.scrollIntoView === 'function') {
      dest.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function handleIncomingMessage(event) {
    var data = event && event.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (_e) { return; }
    }
    if (!data || typeof data !== 'object') return;
    if (data.type === 'farmslot-visual:set-annotate') {
      setAnnotate(Boolean(data.enabled));
    } else if (data.type === 'farmslot-visual:sync-pins') {
      syncPins(data.pins);
    } else if (data.type === 'farmslot-visual:clear-pins') {
      clearPins();
    }
  }

  window.addEventListener('message', handleIncomingMessage);
  document.addEventListener('message', handleIncomingMessage);

  document.addEventListener('submit', function (event) {
    event.preventDefault();
    event.stopPropagation();
  }, true);

  document.addEventListener('mouseover', function (event) {
    if (!annotateEnabled) return;
    var target = event.target;
    if (isIgnoredTarget(target)) {
      clearHover();
      return;
    }
    if (hoveredEl !== target) {
      clearHover();
      hoveredEl = target;
      if (hoveredEl.classList) hoveredEl.classList.add('__fs-visual-hover');
    }
  }, true);

  document.addEventListener('mouseout', function (event) {
    if (!annotateEnabled) return;
    if (hoveredEl && event.target === hoveredEl) {
      clearHover();
    }
  }, true);

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!annotateEnabled) {
      var navEl = target && target.closest ? target.closest('a, area, [href], [xlink\\\\:href]') : null;
      if (navEl) {
        var href = (navEl.getAttribute('href') || navEl.getAttribute('xlink:href') || '').trim();
        event.preventDefault();
        event.stopPropagation();
        if (href.startsWith('#')) {
          scrollToFragment(href);
        }
      }
      return;
    }
    if (isIgnoredTarget(target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    var selector = computeSelector(target);
    if (!selector) return;
    var tagName = elementTagSelector(target);
    var textSnippet = extractTextSnippet(target);
    draftPin = { selector: selector, el: target };
    renderPinBadges();
    postToHost({
      type: 'farmslot-visual:select',
      cardId: CARD_ID,
      selector: selector,
      tagName: tagName,
      textSnippet: textSnippet
    });
  }, true);

  window.addEventListener('scroll', renderPinBadges, true);
  window.addEventListener('resize', measureHeight);

  function installObservers() {
    var root = document.getElementById('__fs-visual-root');
    if (typeof ResizeObserver === 'function' && root) {
      var ro = new ResizeObserver(measureHeight);
      ro.observe(root);
    }
    measureHeight();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installObservers);
  } else {
    installObservers();
  }
  window.addEventListener('load', measureHeight);

  window.__fsVisualBridge = {
    setAnnotate: setAnnotate,
    clearPins: clearPins,
    syncPins: syncPins,
    measureHeight: measureHeight
  };
})();`;
}

/** Clamp a visual card frame height into the allowed viewport bounds. */
export function clampVisualCardHeight(
  height: number,
  min = VISUAL_CARD_MIN_VIEWPORT_HEIGHT,
  max = VISUAL_CARD_MAX_VIEWPORT_HEIGHT,
): number {
  if (!Number.isFinite(height)) return VISUAL_CARD_DEFAULT_HEIGHT;
  return Math.round(Math.min(max, Math.max(min, height)));
}

/**
 * Strip `<base>` and `<meta http-equiv="Content-Security-Policy|Refresh">` directives from
 * standalone HTML while preserving inline `<script>` and `<style>` blocks verbatim.
 */
const STANDALONE_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp']);

const STANDALONE_NAVIGATION_GUARD_SCRIPT = `<script>(function(){var h=function(v){return typeof v==='string'&&v.trim().charAt(0)==='#';};var stop=function(e){e.preventDefault();if(typeof e.stopImmediatePropagation==='function')e.stopImmediatePropagation();};document.addEventListener('click',function(e){var t=e.target;var el=t&&typeof t.closest==='function'?t.closest('a[href],area[href]'):null;if(!el)return;var href=el.getAttribute('href');if(href!==null&&!h(href))stop(e);},true);document.addEventListener('submit',stop,true);if(window.navigation&&typeof window.navigation.addEventListener==='function'){window.navigation.addEventListener('navigate',function(e){if(!e.hashChange&&e.cancelable)e.preventDefault();});}var protoClick=window.HTMLAnchorElement&&window.HTMLAnchorElement.prototype&&window.HTMLAnchorElement.prototype.click;if(typeof protoClick==='function'){Object.defineProperty(window.HTMLAnchorElement.prototype,'click',{configurable:false,writable:false,value:function(){var href=this.getAttribute('href');if(href!==null&&!h(href))return;return protoClick.apply(this,arguments);}});}try{Object.defineProperty(window,'open',{configurable:false,writable:false,value:function(){return null;}});}catch(_e){/* Browser marks window.open non-configurable in some engines; sandbox already blocks popups. */}try{var lp=window.Location&&window.Location.prototype;if(lp){['assign','replace','reload'].forEach(function(m){if(typeof lp[m]==='function'){Object.defineProperty(lp,m,{configurable:false,writable:false,value:function(){}});}});}}catch(_e){/* Browser marks Location.prototype non-configurable in some engines; navigation listener handles it. */}})();</script>`;

interface StandaloneScanResult {
  html: string;
  hasCharset: boolean;
  hasViewport: boolean;
  hasDocumentShell: boolean;
}

function decodeHtmlCharRefs(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-fA-F]+);?|#([0-9]+);?|(amp|lt|gt|quot|apos);)/gi,
    (match, hex?: string, dec?: string, named?: string) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      switch (named?.toLowerCase()) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          return match;
      }
    },
  );
}

/**
 * Strip `<base>`, `<!doctype>`, and `<meta http-equiv="Content-Security-Policy|Refresh">` tags
 * from standalone HTML while preserving raw-text blocks (`<script>`, `<style>`, `<textarea>`,
 * `<title>`, `<xmp>`) verbatim. Decodes HTML character references when inspecting attribute values
 * and detects whether the author already declared a document shell, `<meta charset>`, or
 * `<meta name="viewport">`.
 */
function stripStandaloneUnsafeHeadTags(rawHtml: string): StandaloneScanResult {
  const input = rawHtml.startsWith('\uFEFF') ? rawHtml.slice(1) : rawHtml;
  const out: string[] = [];
  const len = input.length;
  let hasCharset = false;
  let hasViewport = false;
  let hasDocumentShell = false;
  let i = 0;

  while (i < len) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      out.push(input.slice(i));
      break;
    }
    if (lt > i) {
      out.push(input.slice(i, lt));
    }

    if (input.startsWith('<!--', lt)) {
      const commentEnd = input.indexOf('-->', lt + 4);
      const end = commentEnd === -1 ? len : commentEnd + 3;
      out.push(input.slice(lt, end));
      i = end;
      continue;
    }

    if (input[lt + 1] === '!' || input[lt + 1] === '?') {
      const declEnd = input.indexOf('>', lt + 2);
      const end = declEnd === -1 ? len : declEnd + 1;
      const decl = input.slice(lt, end);
      if (/^<!doctype\b/i.test(decl)) {
        hasDocumentShell = true;
        i = end;
        continue;
      }
      out.push(decl);
      i = end;
      continue;
    }

    const parsed = scanHtmlTag(input, lt);
    if (!parsed) {
      out.push('<');
      i = lt + 1;
      continue;
    }

    const lowerTag = parsed.tagName.toLowerCase();
    // Preserve raw-text elements verbatim so JS/CSS/textarea content containing `<head>`, `<base>`,
    // or `<meta>` is never rewritten or misparsed as document structure.
    if (STANDALONE_RAW_TEXT_TAGS.has(lowerTag) && !parsed.isClosing && !parsed.isSelfClosing) {
      const closeRe = new RegExp(`</${lowerTag}\\s*>`, 'gi');
      closeRe.lastIndex = parsed.endIndex;
      const closeMatch = closeRe.exec(input);
      const end = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      out.push(input.slice(lt, end));
      i = end;
      continue;
    }

    if (lowerTag === 'html' || lowerTag === 'head' || lowerTag === 'body') {
      hasDocumentShell = true;
    }

    if (lowerTag === 'base') {
      i = parsed.endIndex;
      continue;
    }

    if (lowerTag === 'meta' && !parsed.isClosing) {
      const hasCharsetAttr = parsed.attrs.some((attr) => attr.name.toLowerCase() === 'charset');
      const rawHttpEquiv = parsed.attrs.find(
        (attr) => attr.name.toLowerCase() === 'http-equiv',
      )?.value;
      const httpEquiv = rawHttpEquiv
        ? decodeHtmlCharRefs(rawHttpEquiv).trim().toLowerCase()
        : undefined;
      if (
        httpEquiv === 'content-security-policy' ||
        httpEquiv === 'content-security-policy-report-only' ||
        httpEquiv === 'refresh'
      ) {
        i = parsed.endIndex;
        continue;
      }
      if (hasCharsetAttr) {
        hasCharset = true;
      } else if (httpEquiv === 'content-type') {
        const rawContent = parsed.attrs.find(
          (attr) => attr.name.toLowerCase() === 'content',
        )?.value;
        const contentVal = rawContent ? decodeHtmlCharRefs(rawContent).toLowerCase() : undefined;
        if (contentVal && /\bcharset\s*=/.test(contentVal)) {
          hasCharset = true;
        }
      }
      const rawName = parsed.attrs.find((attr) => attr.name.toLowerCase() === 'name')?.value;
      if (rawName && decodeHtmlCharRefs(rawName).trim().toLowerCase() === 'viewport') {
        hasViewport = true;
      }
    }

    out.push(input.slice(lt, parsed.endIndex));
    i = parsed.endIndex;
  }

  return {
    html: out.join('').trim(),
    hasCharset,
    hasViewport,
    hasDocumentShell,
  };
}

/**
 * Wrap a standalone `.html` viewer document (such as an eval comparison `report.html` or visual
 * board) for offline fullscreen preview inside an opaque-origin `<iframe sandbox="allow-scripts">`
 * or native WebView. Always emits `<meta http-equiv="Content-Security-Policy">` as the very first
 * element immediately after `<!DOCTYPE html>` (before any author markup, scripts, or `<textarea>`
 * content), enforces inline-only JS/CSS with zero network access (`default-src 'none'`,
 * `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-src 'none'`), preserves
 * mobile viewport scaling, installs a top-of-document navigation-containment guard, and never
 * enables `allow-same-origin`.
 */
export function buildStandaloneHtmlSandboxSrcDoc(
  input: BuildStandaloneHtmlSandboxSrcDocInput,
): string {
  const theme: VisualCardTheme = input.theme === 'light' ? 'light' : 'dark';
  const scanned = stripStandaloneUnsafeHeadTags(input.html);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_SANDBOX_CSP}">`;
  const titleTag = input.title
    ? `<title>${escapeHtmlAttr(sanitizeSingleLine(input.title))}</title>`
    : '';
  const charsetLine = scanned.hasCharset ? [] : ['<meta charset="utf-8">'];
  const viewportLine = scanned.hasViewport
    ? []
    : ['<meta name="viewport" content="width=device-width,initial-scale=1">'];

  if (scanned.hasDocumentShell) {
    return [
      '<!DOCTYPE html>',
      cspMeta,
      ...charsetLine,
      ...viewportLine,
      STANDALONE_NAVIGATION_GUARD_SCRIPT,
      scanned.html,
    ].join('\n');
  }

  return [
    '<!DOCTYPE html>',
    cspMeta,
    ...charsetLine,
    STANDALONE_NAVIGATION_GUARD_SCRIPT,
    `<html lang="en" data-fs-theme="${theme}">`,
    '<head>',
    ...viewportLine,
    ...(titleTag ? [titleTag] : []),
    `<style>${themeCssVariables(theme)}\n${BASE_VISUAL_STYLES}</style>`,
    '</head>',
    '<body>',
    scanned.html,
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * Wrap a standalone `.html` sandbox `srcdoc` inside a parent `srcdoc` shell that enforces
 * `frame-src 'none'`. Because CSP3 permits `srcdoc` child frames under `frame-src 'none'` while
 * blocking any network navigation of that child frame (`window.location = 'https://...'`,
 * `location.assign`, `<a href="https://...">`), the browser blocks self-navigation at the network
 * layer for both Command Center modals and direct `/api/copilot-artifact` HTTP loads without
 * restricting unrelated iframes on the host page.
 */
export function buildContainedStandaloneHtmlFrameSrcDoc(
  input: BuildStandaloneHtmlSandboxSrcDocInput,
): string {
  const innerSrcDoc = buildStandaloneHtmlSandboxSrcDoc(input);
  const escapedInner = innerSrcDoc.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const safeTitle = input.title ? escapeHtmlAttr(sanitizeSingleLine(input.title)) : 'HTML Artifact';
  return [
    '<!DOCTYPE html>',
    `<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_SANDBOX_CSP}">`,
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${safeTitle}</title>`,
    '<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden;}</style>',
    `<iframe title="${safeTitle}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapedInner}"></iframe>`,
  ].join('\n');
}

/**
 * Wrap agent-provided HTML/SVG/CSS into a self-contained, offline-only sandboxed HTML5 document
 * with a per-document script nonce CSP, quote-aware allowlist sanitization, Farmslot theme CSS
 * variables, and the Lavish click-to-annotate + ResizeObserver bridge.
 */
export function buildVisualCardSrcDoc(input: BuildVisualCardSrcDocInput): string {
  const theme: VisualCardTheme = input.theme === 'light' ? 'light' : 'dark';
  const annotatable = input.annotatable !== false;
  const nonce = generateBridgeNonce(input.nonce);
  const csp = buildVisualCardCsp(nonce);
  const { headStyles, bodyHtml } = extractVisualHtmlParts(input.html);
  const bridgeScript = buildBridgeScript(input.cardId, annotatable);

  return [
    '<!DOCTYPE html>',
    `<html lang="en" data-fs-theme="${theme}" data-fs-annotate="off">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<style>${themeCssVariables(theme)}\n${BASE_VISUAL_STYLES}</style>`,
    ...(headStyles ? [headStyles] : []),
    `<script nonce="${nonce}">${bridgeScript}</script>`,
    '</head>',
    '<body>',
    '<div id="__fs-visual-pin-layer" aria-hidden="true"></div>',
    `<div id="__fs-visual-root">${bodyHtml}</div>`,
    '</body>',
    '</html>',
  ].join('\n');
}

/** Validate and parse an incoming message from the visual card bridge (iframe or React Native WebView). */
export function parseVisualBridgeMessage(raw: unknown): VisualBridgeFrameMessage | null {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw || raw.length > 16_384) return null;
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  const record = candidate as Record<string, unknown>;
  const type = record.type;
  const cardId = record.cardId;
  if (typeof cardId !== 'string') return null;
  const trimmedCardId = cardId.trim();
  if (!trimmedCardId || trimmedCardId.length > MAX_CARD_ID_CHARS) return null;

  if (type === 'farmslot-visual:height') {
    const height = record.height;
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
    return {
      type: 'farmslot-visual:height',
      cardId: trimmedCardId,
      height: Math.ceil(height),
    };
  }

  if (type === 'farmslot-visual:select') {
    const selector = record.selector;
    const tagName = record.tagName;
    const textSnippet = record.textSnippet;
    if (typeof selector !== 'string' || typeof tagName !== 'string') return null;
    const cleanSelector = sanitizeSingleLine(selector);
    const cleanTag = sanitizeSingleLine(tagName);
    if (!cleanSelector || cleanSelector.length > MAX_SELECTOR_CHARS) return null;
    if (!cleanTag || cleanTag.length > MAX_TAG_NAME_CHARS) return null;
    const cleanSnippet =
      typeof textSnippet === 'string'
        ? truncateText(sanitizeSingleLine(textSnippet), MAX_TEXT_SNIPPET_CHARS)
        : '';
    return {
      type: 'farmslot-visual:select',
      cardId: trimmedCardId,
      selector: cleanSelector,
      tagName: cleanTag,
      textSnippet: cleanSnippet,
    };
  }

  return null;
}

/** Format pinned visual annotations into the canonical structured prompt sent back to the agent. */
export function formatVisualAnnotationsPrompt(input: FormatVisualAnnotationsPromptInput): string {
  const title = sanitizeSingleLine(input.title) || 'Visual explainer';
  const cleaned = input.annotations
    .map((entry) => ({
      selector: sanitizeSingleLine(entry.selector),
      tagName: entry.tagName ? sanitizeSingleLine(entry.tagName) : undefined,
      textSnippet: entry.textSnippet
        ? truncateText(sanitizeSingleLine(entry.textSnippet), MAX_TEXT_SNIPPET_CHARS)
        : undefined,
      note: entry.note.trim(),
    }))
    .filter((entry) => entry.selector.length > 0 && entry.note.length > 0);

  if (cleaned.length === 0) {
    return `Visual feedback — ${title}`;
  }

  const lines: string[] = [`Visual feedback — ${title}`, ''];
  cleaned.forEach((entry, index) => {
    const tagPart = entry.tagName ? ` (${entry.tagName})` : '';
    const snippetPart = entry.textSnippet ? ` — "${entry.textSnippet}"` : '';
    lines.push(`${index + 1}. \`${entry.selector}\`${tagPart}${snippetPart}`);
    const noteLines = entry.note.replace(/\r\n?/g, '\n').split('\n');
    lines.push(`   Note: ${noteLines[0] ?? ''}`);
    for (const extraLine of noteLines.slice(1)) {
      lines.push(`   ${extraLine}`);
    }
  });
  return lines.join('\n');
}

/** Concise one-line receipt summary for sent visual annotations. */
export function summarizeVisualAnnotations(annotations: readonly VisualCardAnnotation[]): string {
  const count = annotations.filter((item) => item.selector.trim() && item.note.trim()).length;
  if (count <= 0) return 'Visual feedback sent';
  return count === 1 ? '1 annotation' : `${count} annotations`;
}
