import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { viewTextField } from '@farmslot/protocol';

import { buildHash, navigateHash, parseHashRoute } from '../../utils/url-state.js';

const DROPS_SEARCH_FIELD = viewTextField('q', '');
const SEARCH_DEBOUNCE_MS = 150;

export function isDropsRoute(route: string): boolean {
  return route === 'drops' || route === 'clipboard';
}

export function dropsSearchFromHash(
  hash: string = typeof location !== 'undefined' ? location.hash : '',
): string {
  const { route, params } = parseHashRoute(hash);
  return isDropsRoute(route) ? DROPS_SEARCH_FIELD.read(params) : '';
}

export function dropsSearchHash(
  search: string,
  hash: string = typeof location !== 'undefined' ? location.hash : '',
): string | null {
  const { route, params } = parseHashRoute(hash);
  if (!isDropsRoute(route)) return null;
  DROPS_SEARCH_FIELD.write(params, search.trim() ? search : '');
  return buildHash(route, params);
}

/** Syncs Drops search query with URL param `q` via replaceState without spamming history. */
export class DropsSearchUrlController implements ReactiveController {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly onHashChange = () => {
    this.clearTimer();
    this.apply(dropsSearchFromHash());
  };

  constructor(
    host: ReactiveControllerHost,
    private readonly apply: (search: string) => void,
    private readonly debounceMs = SEARCH_DEBOUNCE_MS,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.apply(dropsSearchFromHash());
    if (typeof window !== 'undefined') window.addEventListener('hashchange', this.onHashChange);
  }

  hostDisconnected(): void {
    this.clearTimer();
    if (typeof window !== 'undefined') window.removeEventListener('hashchange', this.onHashChange);
  }

  sync(search: string): void {
    this.clearTimer();
    const write = () => {
      const next = dropsSearchHash(search);
      if (next && typeof location !== 'undefined' && location.hash !== next) {
        navigateHash(next, 'replace');
      }
    };
    if (!search.trim() || this.debounceMs <= 0) {
      write();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      write();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
