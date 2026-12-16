// Mermaid source that makes the browser load a resource while mermaid 12.4.1 renders, before
// anything sanitizes the output: image nodes, actor icons, CSS `url()` / `@import`, loading tags.

const LOADING_SYNTAX: readonly RegExp[] = [
  // `properties` is JSON: a backslash escape can spell any key, so none is allowed there.
  /^\s*properties\b.*(?:\\|\bicon\b|\bimg\b)/im,
  /\burl\s*\(/i,
  /@import\b/i,
  /<\s*(?:img|image|use|svg|iframe|frame|object|embed|link|style|script|video|audio|source|picture|input|track|feimage)\b/i,
  /\b(?:src|srcset|xlink:href|background)\s*=/i,
];

/**
 * The bodies of `@{ ... }` shape data, cut where mermaid's lexer cuts them: a `"` opens or closes
 * a string (no escapes) and a `}` outside one ends the block. `null` when a block never closes.
 */
function shapeDataBlocks(source: string): string[] | null {
  const blocks: string[] = [];
  for (let start = source.indexOf('@{'); start !== -1; ) {
    let inString = false;
    let end = start + 2;
    for (; end < source.length; end++) {
      if (source[end] === '"') inString = !inString;
      else if (source[end] === '}' && !inString) break;
    }
    if (end >= source.length) return null;
    blocks.push(source.slice(start + 2, end));
    start = source.indexOf('@{', end + 1);
  }
  return blocks;
}

// At a YAML node start: an anchor, alias or tag can build a key, and js-yaml turns a one-item
// sequence key such as `[img]` into the string `img`.
const INDICATOR = /\s*[&*!?|>%@`[]/y;
const SCALAR = /\s*(?:"([^"]*)"|'((?:[^']|'')*)'|([^,{}[\]:\n]*))[ \t]*/y;

/**
 * Whether YAML shape data names an image or icon. Keys count only in key position, so a label such
 * as "Clear icon cache" stays; a backslash escape can spell any key, so none is allowed.
 */
function shapeDataLoads(body: string): boolean {
  if (body.includes('\\')) return true;
  let key: string | undefined;
  for (let i = 0; i < body.length; i++) {
    INDICATOR.lastIndex = SCALAR.lastIndex = i;
    if (INDICATOR.test(body)) return true;
    const [, double, single, plain] = SCALAR.exec(body) ?? [];
    i = SCALAR.lastIndex;
    const name = (double ?? single ?? plain ?? '').trim().toLowerCase();
    if (body[i] === ':') {
      if (name === 'img' || name === 'icon') return true;
      key = name;
    } else {
      if (key === 'shape' && name === 'image') return true;
      key = undefined;
    }
  }
  return false;
}

/** Whether drawing `source` could load a resource; such a block shows as source with an error. */
export function mermaidLoadsResources(source: string): boolean {
  if (LOADING_SYNTAX.some((pattern) => pattern.test(source))) return true;
  const blocks = shapeDataBlocks(source);
  return blocks === null || blocks.some(shapeDataLoads);
}

export const EXTERNAL_RESOURCES_ERROR = 'Mermaid external images are disabled';
