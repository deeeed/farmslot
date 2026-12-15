import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { type DropItem, viewTextField } from '@farmslot/protocol';

import { buildHash, navigateHash, parseHashRoute } from '../../utils/url-state.js';

const DROPS_SEARCH_FIELD = viewTextField('q', '');
const DROP_FIELD = viewTextField('drop', '');

export function dropsSelectionFromHash(
  hash = typeof location !== 'undefined' ? location.hash : '',
) {
  const { route, params } = parseHashRoute(hash);
  return isDropsRoute(route) ? DROP_FIELD.read(params) : '';
}

export function selectedDrop(drops: readonly DropItem[], key: string) {
  return key ? drops.find((item) => item.id === key || item.slug === key) : drops[0];
}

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
    this.apply(dropsSearchFromHash(), dropsSelectionFromHash(), true);
  };

  constructor(
    host: ReactiveControllerHost,
    private readonly apply: (search: string, drop: string, restore?: boolean) => void,
    private readonly debounceMs = SEARCH_DEBOUNCE_MS,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.onHashChange();
    if (typeof window !== 'undefined') window.addEventListener('hashchange', this.onHashChange);
  }

  hostDisconnected(): void {
    this.clearTimer();
    if (typeof window !== 'undefined') window.removeEventListener('hashchange', this.onHashChange);
  }

  select(drop: string, search = dropsSearchFromHash()): void {
    this.clearTimer();
    const next = dropsSearchHash(search);
    if (!next) return;
    const { route, params } = parseHashRoute(next);
    DROP_FIELD.write(params, drop);
    navigateHash(buildHash(route, params), 'replace');
    this.apply(search, drop);
  }

  sync(search: string): void {
    if (dropsSelectionFromHash()) return this.select('', search);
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
