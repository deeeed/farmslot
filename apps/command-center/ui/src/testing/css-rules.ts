/**
 * The declarations a flat stylesheet gives one exact selector, later rules winning, so a test can
 * assert on a rule without depending on how selectors are grouped. Text only: it applies no cascade
 * between different selectors.
 */
export function cssDeclarations(css: string, selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [, selectors, body] of css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some((part) => part.trim().replace(/\s+/g, ' ') === selector))
      continue;
    for (const declaration of body.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon > 0)
        found[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
    }
  }
  return found;
}
