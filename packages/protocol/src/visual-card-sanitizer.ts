const FULL_DOC_RE = /<!doctype\b|<html\b|<body\b/i;
const HEAD_BLOCK_RE = /<head\b[^>]*>([\s\S]*?)<\/head>/i;
const BODY_BLOCK_RE = /<body\b[^>]*>([\s\S]*?)<\/body>/i;
const STYLE_BLOCK_RE = /<style\b[^>]*>[\s\S]*?<\/style>/gi;

/** Elements whose entire subtree (content + tags) must be removed from authored visual HTML. */
export const DROP_WITH_CONTENT_TAGS = new Set(
  'script noscript iframe object embed applet frame frameset portal title textarea'.split(' '),
);

/** Allowlisted HTML and SVG presentation/diagram elements permitted inside visual cards. */
export const ALLOWED_VISUAL_TAGS = new Set(
  [
    // HTML layout, typography, tables, disclosure, media
    'a abbr article aside b blockquote br button caption cite code col colgroup data dd del',
    'details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins',
    'kbd label li main mark meter nav ol p pre progress q s samp section small span strong',
    'style sub summary sup table tbody td tfoot th thead time tr u ul var wbr',
    // SVG diagram primitives
    'circle clippath defs desc ellipse feblend fecolormatrix fecomponenttransfer fecomposite',
    'fedropshadow feflood fegaussianblur femerge femergenode feoffset filter g line',
    'lineargradient marker mask path pattern polygon polyline radialgradient rect stop svg',
    'symbol text textpath tspan use',
  ]
    .join(' ')
    .split(' '),
);

const DOCUMENT_WRAPPER_TAGS = new Set(['html', 'head', 'body']);
const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml);/i;
const DISALLOWED_CSS_IMPORT_RE = /@import\b/i;
const DISALLOWED_CSS_EXEC_RE = /expression\s*\(|javascript:|vbscript:/i;
const UNSAFE_DATA_SVG_RE = /<\s*script\b|javascript:|vbscript:|\bon[a-z]+\s*=/i;

export function isSafeFragmentRef(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('#') && !/[\r\n\s]/.test(trimmed);
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function findCssFunctionClose(source: string, openIndex: number): number {
  let quote: '"' | "'" | '' = '';
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ')') return i;
  }
  return -1;
}

function isSafeCssUrlTarget(rawArg: string): boolean {
  let inner = rawArg.trim();
  if (
    inner.length >= 2 &&
    ((inner[0] === '"' && inner[inner.length - 1] === '"') ||
      (inner[0] === "'" && inner[inner.length - 1] === "'"))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner) return false;
  if (isSafeFragmentRef(inner)) return true;
  return isSafeDataImageUri(inner);
}

function hasDisallowedCssUrl(cssOrValue: string): boolean {
  const re = /url\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssOrValue)) !== null) {
    const openEnd = match.index + match[0].length;
    const close = findCssFunctionClose(cssOrValue, openEnd);
    if (close === -1) return true;
    if (!isSafeCssUrlTarget(cssOrValue.slice(openEnd, close))) return true;
    re.lastIndex = close + 1;
  }
  return false;
}

function sanitizeCssUrls(cssText: string): string {
  const re = /url\s*\(/gi;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssText)) !== null) {
    const openEnd = match.index + match[0].length;
    const close = findCssFunctionClose(cssText, openEnd);
    if (close === -1) {
      out += cssText.slice(cursor, match.index) + 'none';
      return out;
    }
    const target = cssText.slice(openEnd, close);
    out += cssText.slice(cursor, match.index);
    out += isSafeCssUrlTarget(target) ? cssText.slice(match.index, close + 1) : 'none';
    cursor = close + 1;
    re.lastIndex = cursor;
  }
  return out + cssText.slice(cursor);
}

export function sanitizeStyleContent(cssText: string): string {
  return sanitizeCssUrls(cssText.replace(/<\/style/gi, '').replace(/@import\b[^;]*(?:;|$)/gi, ''));
}

export interface ParsedHtmlTag {
  endIndex: number;
  isClosing: boolean;
  isSelfClosing: boolean;
  tagName: string;
  attrs: Array<{ name: string; value?: string }>;
}

function readHtmlAttrValue(
  source: string,
  startIndex: number,
): { value: string; nextIndex: number } {
  const len = source.length;
  let i = startIndex;
  const quote = source[i];
  if (quote === '"' || quote === "'") {
    i += 1;
    const valStart = i;
    while (i < len && source[i] !== quote) i += 1;
    const value = source.slice(valStart, i);
    return { value, nextIndex: i < len && source[i] === quote ? i + 1 : i };
  }
  const valStart = i;
  while (i < len && !/[\s>]/.test(source[i]!)) i += 1;
  return { value: source.slice(valStart, i), nextIndex: i };
}

function skipWhitespace(source: string, startIndex: number): number {
  let i = startIndex;
  while (i < source.length && /\s/.test(source[i]!)) i += 1;
  return i;
}

/**
 * Quote-aware HTML/SVG tag scanner. Unlike regex matching (`<[^>]*>`), this properly tracks
 * single- and double-quoted attribute values containing `>` so authored markup cannot split
 * tags or smuggle navigation/script attributes past sanitization.
 */
export function scanHtmlTag(source: string, startIndex: number): ParsedHtmlTag | null {
  const len = source.length;
  let i = startIndex + 1;
  if (i >= len) return null;

  const isClosing = source[i] === '/';
  if (isClosing) i += 1;

  const nameStart = i;
  while (i < len && /[a-zA-Z0-9:-]/.test(source[i]!)) i += 1;
  const tagName = source.slice(nameStart, i);
  if (!tagName || !/^[a-zA-Z]/.test(tagName)) return null;

  const attrs: Array<{ name: string; value?: string }> = [];
  while (i < len) {
    i = skipWhitespace(source, i);
    if (i >= len) return null;
    if (source[i] === '>') {
      return { endIndex: i + 1, isClosing, isSelfClosing: false, tagName, attrs };
    }
    if (source[i] === '/' && source[i + 1] === '>') {
      return { endIndex: i + 2, isClosing, isSelfClosing: true, tagName, attrs };
    }

    const attrStart = i;
    while (i < len && !/[\s=/>"'<]/.test(source[i]!)) i += 1;
    const attrName = source.slice(attrStart, i);
    if (!attrName) {
      i += 1;
      continue;
    }

    i = skipWhitespace(source, i);
    if (source[i] !== '=') {
      attrs.push({ name: attrName });
      continue;
    }
    i = skipWhitespace(source, i + 1);
    const parsedVal = readHtmlAttrValue(source, i);
    i = parsedVal.nextIndex;
    attrs.push({ name: attrName, value: parsedVal.value });
  }

  return null;
}

function isSafeDataImageUri(value: string): boolean {
  const trimmed = value.trim();
  if (!SAFE_DATA_IMAGE_URI_RE.test(trimmed)) return false;
  if (/^data:image\/svg\+xml/i.test(trimmed)) {
    const comma = trimmed.indexOf(',');
    if (comma === -1) return false;
    const header = trimmed.slice(0, comma);
    const payload = trimmed.slice(comma + 1);
    let decoded: string;
    try {
      decoded = /;base64/i.test(header)
        ? globalThis.atob(payload.replace(/\s+/g, ''))
        : decodeURIComponent(payload);
    } catch {
      return false;
    }
    if (UNSAFE_DATA_SVG_RE.test(decoded)) return false;
  }
  return true;
}

export function isAllowedVisualAttribute(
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
    return lowerTag === 'img' && value !== undefined && isSafeDataImageUri(value);
  }
  if (value !== undefined) {
    if (hasDisallowedCssUrl(value)) return false;
    if (DISALLOWED_CSS_EXEC_RE.test(value)) return false;
  }
  return true;
}

function validateStyleBlock(cssText: string): string | null {
  if (DISALLOWED_CSS_IMPORT_RE.test(cssText)) {
    return 'Visual card CSS must not contain @import rules';
  }
  if (hasDisallowedCssUrl(cssText)) {
    return 'Visual card CSS url() must reference only inline data:image/* or #fragment targets';
  }
  if (DISALLOWED_CSS_EXEC_RE.test(cssText)) {
    return 'Visual card CSS must not contain script expressions';
  }
  return null;
}

function validateTagAttributes(
  lowerTag: string,
  attrs: readonly { name: string; value?: string }[],
): string | null {
  for (const attr of attrs) {
    const lower = attr.name.toLowerCase();
    // Standard inline SVG namespace attribute is harmless on <svg> and stripped during srcdoc rendering.
    if (
      lowerTag === 'svg' &&
      lower === 'xmlns' &&
      attr.value?.trim() === 'http://www.w3.org/2000/svg'
    ) {
      continue;
    }
    if (lower.startsWith('on')) {
      return `Visual card disallows inline event handler attribute "${attr.name}"`;
    }
    if (lower === 'href' || lower === 'xlink:href') {
      if (attr.value === undefined || !isSafeFragmentRef(attr.value)) {
        return `Visual card "${attr.name}" must be an internal #fragment ref (external URLs are disallowed)`;
      }
      continue;
    }
    if (lower === 'src') {
      if (lowerTag !== 'img' || attr.value === undefined || !isSafeDataImageUri(attr.value)) {
        return 'Visual card "src" is only allowed on <img> with a safe inline data:image/* URI';
      }
      continue;
    }
    if (!isAllowedVisualAttribute(lowerTag, attr.name, attr.value)) {
      return `Visual card disallows attribute "${attr.name}" on <${lowerTag}>`;
    }
  }
  return null;
}

/**
 * Strict fail-closed validator for persisted `visual` card HTML (e.g. Plan Lead custom cards).
 * Unlike Chat's silent render-time sanitizer, this rejects disallowed elements (`<script>`,
 * `<iframe>`, `<object>`, `<link>`, `<base>`, `<meta>`, `<form>`, etc.), inline event handlers,
 * external URLs, and unsafe CSS rules before persistence.
 */
export function validateVisualCardHtml(
  rawHtml: string,
): { ok: true } | { ok: false; error: string } {
  const len = rawHtml.length;
  let i = 0;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) break;

    if (rawHtml.startsWith('<!--', lt)) {
      const commentEnd = rawHtml.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }

    if (rawHtml[lt + 1] === '!') {
      const declEnd = rawHtml.indexOf('>', lt + 2);
      if (declEnd === -1) {
        return { ok: false, error: 'Visual card contains an unterminated HTML declaration' };
      }
      const decl = rawHtml.slice(lt, declEnd + 1);
      if (!/^<!doctype\s+html\s*>$/i.test(decl)) {
        return { ok: false, error: 'Visual card disallows non-HTML declarations' };
      }
      i = declEnd + 1;
      continue;
    }

    if (rawHtml[lt + 1] === '?') {
      return { ok: false, error: 'Visual card disallows XML processing instructions' };
    }

    const parsed = scanHtmlTag(rawHtml, lt);
    if (!parsed) {
      if (
        /^<\/?(?:script|iframe|object|embed|applet|frame|frameset|portal|form|meta|base|link)\b/i.test(
          rawHtml.slice(lt),
        )
      ) {
        return { ok: false, error: 'Visual card contains a malformed disallowed HTML element' };
      }
      i = lt + 1;
      continue;
    }

    const lowerTag = parsed.tagName.toLowerCase();
    i = parsed.endIndex;

    if (DROP_WITH_CONTENT_TAGS.has(lowerTag)) {
      return { ok: false, error: `Visual card disallows <${lowerTag}> elements` };
    }

    if (!ALLOWED_VISUAL_TAGS.has(lowerTag) && !DOCUMENT_WRAPPER_TAGS.has(lowerTag)) {
      return { ok: false, error: `Visual card disallows <${lowerTag}> elements` };
    }

    if (!parsed.isClosing) {
      const attrError = validateTagAttributes(lowerTag, parsed.attrs);
      if (attrError) return { ok: false, error: attrError };
    }

    if (lowerTag === 'style' && !parsed.isClosing && !parsed.isSelfClosing) {
      const closeRe = /<\/style\s*>/gi;
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(rawHtml);
      const cssEnd = closeMatch ? closeMatch.index : len;
      const cssError = validateStyleBlock(rawHtml.slice(i, cssEnd));
      if (cssError) return { ok: false, error: cssError };
      i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
    }
  }

  return { ok: true };
}

function skipDroppedSubtree(rawHtml: string, lowerTag: string, afterOpen: number): number {
  const closeRe = new RegExp(`</${lowerTag}\\s*>`, 'gi');
  closeRe.lastIndex = afterOpen;
  const closeMatch = closeRe.exec(rawHtml);
  return closeMatch ? closeMatch.index + closeMatch[0].length : rawHtml.length;
}

function formatSanitizedTag(parsed: ParsedHtmlTag, lowerTag: string): string {
  if (parsed.isClosing) return `</${parsed.tagName}>`;
  const safeAttrs: string[] = [];
  for (const attr of parsed.attrs) {
    if (!isAllowedVisualAttribute(lowerTag, attr.name, attr.value)) continue;
    safeAttrs.push(
      attr.value === undefined ? attr.name : `${attr.name}="${escapeHtmlAttr(attr.value)}"`,
    );
  }
  const attrPart = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
  const selfClose = parsed.isSelfClosing ? ' /' : '';
  return `<${parsed.tagName}${attrPart}${selfClose}>`;
}

/**
 * Quote-aware allowlist sanitizer for authored visual HTML/SVG/CSS.
 * Strips disallowed elements (scripts, iframes, forms, meta/base/link, embeds) and all
 * external navigation or inline-script attributes while keeping safe diagrams and `#fragment` refs.
 */
export function sanitizeVisualFragment(rawHtml: string): string {
  const out: string[] = [];
  const len = rawHtml.length;
  let i = 0;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      out.push(rawHtml.slice(i));
      break;
    }
    if (lt > i) out.push(rawHtml.slice(i, lt));

    if (rawHtml.startsWith('<!--', lt)) {
      const commentEnd = rawHtml.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }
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
        i = skipDroppedSubtree(rawHtml, lowerTag, i);
      }
      continue;
    }

    if (lowerTag === 'style') {
      if (parsed.isClosing || parsed.isSelfClosing) continue;
      const closeRe = /<\/style\s*>/gi;
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(rawHtml);
      const cssEnd = closeMatch ? closeMatch.index : len;
      out.push(`<style>${sanitizeStyleContent(rawHtml.slice(i, cssEnd))}</style>`);
      i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      continue;
    }

    if (!ALLOWED_VISUAL_TAGS.has(lowerTag)) continue;
    out.push(formatSanitizedTag(parsed, lowerTag));
  }

  return out.join('');
}

export function extractVisualHtmlParts(rawHtml: string): { headStyles: string; bodyHtml: string } {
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
