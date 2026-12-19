/**
 * The browser globals the gateway client reads when it loads, for tests that import a component
 * and the real modules behind it. Import this before them. Lit loads first and keeps its own
 * Node document.
 */
import 'lit';

export const PAGE_ORIGIN = 'https://farm.test';

const location = new URL(PAGE_ORIGIN);
const storage = { getItem: () => null, setItem() {}, removeItem() {} };

/** The tests' `window`; set `navigation` or `history` on it to give the page a past. */
export const pageWindow = Object.assign(new EventTarget(), {
  location,
  history: { length: 1, back() {} },
  navigation: undefined as { canGoBack: boolean; back(): void } | undefined,
});

for (const [name, value] of Object.entries({
  window: pageWindow,
  document: new EventTarget(),
  location,
  localStorage: storage,
  sessionStorage: storage,
}))
  Object.defineProperty(globalThis, name, { configurable: true, value });
