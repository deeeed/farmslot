/** The part of the browser's Navigation API used here; the DOM typings do not include it yet. */
interface PageNavigation {
  canGoBack: boolean;
  back(): unknown;
}

export interface PageBackSource {
  navigation?: unknown;
  history: Pick<History, 'length' | 'back'>;
}

function isPageNavigation(value: unknown): value is PageNavigation {
  return (
    typeof value === 'object' &&
    value !== null &&
    'canGoBack' in value &&
    typeof value.canGoBack === 'boolean' &&
    'back' in value &&
    typeof value.back === 'function'
  );
}

/**
 * Returns to the previous Command Center view, or undefined when this tab has none.
 *
 * The Navigation API walks this page's own entries only, so anchors and pages visited inside a
 * sandboxed frame do not use up the click the way they do with `history.back()`.
 */
export function pageBackAction(source: PageBackSource = window): (() => void) | undefined {
  const { navigation, history } = source;
  if (isPageNavigation(navigation))
    return navigation.canGoBack ? () => void navigation.back() : undefined;
  return history.length > 1 ? () => history.back() : undefined;
}
