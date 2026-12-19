const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml);/i;
const UNSAFE_DATA_SVG_RE = /<\s*script\b|javascript:|vbscript:|\bon[a-z]+\s*=/i;
const DISALLOWED_CSS_AT_RULE_RE = /@(?:import|font-face|namespace)\b/i;
const DISALLOWED_CSS_EXEC_RE =
  /expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding\s*:/i;

const CSS_RESOURCE_STRING_FUNCTIONS = new Set([
  'image-set',
  '-webkit-image-set',
  'image',
  'cross-fade',
]);

export function isSafeFragmentRef(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('#') && !/[\r\n\s]/.test(trimmed);
}

export function isSafeDataImageUri(value: string): boolean {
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

/** Decode CSS backslash escapes (hex `\XXXXXX ` and single-char `\x`) so obfuscated tokens cannot evade checks. */
function decodeCssEscapes(source: string): string {
  return source.replace(
    /\\(?:([0-9a-fA-F]{1,6})\s?|([^\r\n\f]))/g,
    (_m, hex?: string, ch?: string) => {
      if (hex) {
        const code = Number.parseInt(hex, 16);
        if (!Number.isFinite(code) || code === 0 || code > 0x10ffff) return '\uFFFD';
        return String.fromCodePoint(code);
      }
      return ch ?? '';
    },
  );
}

function stripCssComments(source: string): { ok: boolean; text: string } {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '' = '';
  while (i < source.length) {
    const ch = source[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return { ok: false, text: out };
      out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { ok: true, text: out };
}

function findBalancedParenClose(source: string, openIndex: number): number {
  let quote: '"' | "'" | '' = '';
  let depth = 1;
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
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function isSafeCssUrlTarget(rawArg: string): boolean {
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

/** Extract top-level CSS string literals inside functions like `image-set("https://..." 1x)`. */
function extractTopLevelCssStrings(args: string): string[] {
  const strings: string[] = [];
  let depth = 0;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i]!;
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if ((ch === '"' || ch === "'") && depth === 0) {
      const quote = ch;
      let j = i + 1;
      let buf = '';
      while (j < args.length && args[j] !== quote) {
        if (args[j] === '\\' && j + 1 < args.length) {
          buf += args[j + 1]!;
          j += 2;
          continue;
        }
        buf += args[j]!;
        j += 1;
      }
      strings.push(buf);
      i = j;
    }
  }
  return strings;
}

/**
 * Parse CSS functions (`url()`, `src()`, `image-set()`, `-webkit-image-set()`, `image()`,
 * `cross-fade()`) in normalized CSS text or attribute values and report the first unsafe target.
 */
export function findUnsafeCssReference(rawCssOrValue: string): string | null {
  const comments = stripCssComments(rawCssOrValue);
  if (!comments.ok) return 'Visual card CSS contains an unterminated comment';
  const normalized = decodeCssEscapes(comments.text);
  if (DISALLOWED_CSS_AT_RULE_RE.test(normalized)) {
    return 'Visual card CSS disallows @import, @font-face, and @namespace rules';
  }
  if (DISALLOWED_CSS_EXEC_RE.test(normalized)) {
    return 'Visual card CSS must not contain script or binding expressions';
  }

  const fnRe = /([a-zA-Z_-][a-zA-Z0-9_-]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(normalized)) !== null) {
    const fnName = match[1]!.toLowerCase();
    const openEnd = match.index + match[0].length;
    if (fnName === 'url' || fnName === 'src') {
      const close = findBalancedParenClose(normalized, openEnd);
      if (close === -1) return `Visual card CSS contains an unterminated ${fnName}()`;
      if (!isSafeCssUrlTarget(normalized.slice(openEnd, close))) {
        return `Visual card CSS ${fnName}() must reference only inline data:image/* or #fragment targets`;
      }
      fnRe.lastIndex = close + 1;
      continue;
    }
    if (CSS_RESOURCE_STRING_FUNCTIONS.has(fnName)) {
      const close = findBalancedParenClose(normalized, openEnd);
      if (close === -1) return `Visual card CSS contains an unterminated ${fnName}()`;
      const args = normalized.slice(openEnd, close);
      for (const literal of extractTopLevelCssStrings(args)) {
        if (!isSafeCssUrlTarget(literal)) {
          return `Visual card CSS ${fnName}() must reference only inline data:image/* or #fragment targets`;
        }
      }
      const nestedErr = findUnsafeCssReference(args);
      if (nestedErr) return nestedErr;
      fnRe.lastIndex = close + 1;
    }
  }
  return null;
}

function skipForbiddenCssAtRule(source: string, atIndex: number): number | null {
  const rest = source.slice(atIndex);
  if (/^@(?:import|namespace)\b/i.test(rest)) {
    let quote: '"' | "'" | '' = '';
    for (let i = atIndex; i < source.length; i += 1) {
      const ch = source[i]!;
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ';') return i + 1;
    }
    return source.length;
  }
  if (/^@font-face\b/i.test(rest)) {
    const close = source.indexOf('}', atIndex);
    return close === -1 ? source.length : close + 1;
  }
  return null;
}

export function sanitizeStyleContent(cssText: string): string {
  const source = cssText.replace(/<\/style/gi, '');
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '' = '';
  while (i < source.length) {
    const ch = source[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      out += source.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (ch === '@') {
      const skipped = skipForbiddenCssAtRule(source, i);
      if (skipped !== null) {
        i = skipped;
        continue;
      }
    }
    const fnMatch = /^((?:\\.|[a-zA-Z_-])(?:\\.|[a-zA-Z0-9_-])*)\s*\(/.exec(source.slice(i));
    if (fnMatch) {
      const fnName = decodeCssEscapes(fnMatch[1]!).toLowerCase();
      const openEnd = i + fnMatch[0].length;
      if (fnName === 'url' || fnName === 'src' || CSS_RESOURCE_STRING_FUNCTIONS.has(fnName)) {
        const close = findBalancedParenClose(source, openEnd);
        if (close === -1) {
          out += 'none';
          break;
        }
        const rawCall = source.slice(i, close + 1);
        const strippedArg = stripCssComments(source.slice(openEnd, close));
        const safe =
          fnName === 'url' || fnName === 'src'
            ? strippedArg.ok && isSafeCssUrlTarget(decodeCssEscapes(strippedArg.text))
            : findUnsafeCssReference(rawCall) === null;
        out += safe ? rawCall : 'none';
        i = close + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}
