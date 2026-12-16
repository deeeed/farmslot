// Mermaid source a chat message may not draw: it makes the browser load a resource while mermaid
// renders, before anything sanitizes the output. Audited against mermaid 12.4.1: image nodes
// (`@{ img: }`, `shape: image`), sequence actor icons, CSS `url()` / `@import` (style, classDef,
// themeCSS) and raw loading tags in labels. Links only navigate on a click, so they stay.

const LOADING_SYNTAX: readonly RegExp[] = [
  /\bimg\s*:/i,
  /\bshape\s*:\s*["']?image\b/i,
  /["']?\bicon["']?\s*:/i,
  /\burl\s*\(/i,
  /@import\b/i,
  /<\s*(?:img|image|use|svg|iframe|frame|object|embed|link|style|script|video|audio|source|picture|input|track|feimage)\b/i,
  /\b(?:src|srcset|xlink:href|background)\s*=/i,
];

/** Whether drawing `source` could load a resource; such a block shows as source with an error. */
export function mermaidLoadsResources(source: string): boolean {
  return LOADING_SYNTAX.some((pattern) => pattern.test(source));
}

export const EXTERNAL_RESOURCES_ERROR = 'Mermaid external images are disabled';
