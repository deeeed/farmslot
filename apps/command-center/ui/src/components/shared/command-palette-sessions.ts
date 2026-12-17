// ADR-079 section 3: `Sessions & PRs` results for the Cmd+K palette. Loaded on the first typed
// query, so the cold-start bundle carries none of it.
import {
  Methods,
  type NativeSessionSearchHit,
  type NativeSessionSearchResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import type { CommandPaletteItem } from './command-palette-model.js';

/** `Sessions & PRs` rows and the exact query that produced them. */
export interface PaletteSessionResults {
  query: string;
  items: readonly CommandPaletteItem[];
}

export const PALETTE_SESSION_SEARCH_DEBOUNCE_MS = 150;
const PALETTE_SESSION_LIMIT = 8;

export interface PaletteSessionHost {
  sessionResults: PaletteSessionResults;
  requestUpdate(): void;
}

type SearchRequest = (query: string) => Promise<NativeSessionSearchResult>;

const defaultSearch: SearchRequest = (query) =>
  gateway.request<NativeSessionSearchResult>(Methods.NATIVE_SESSION_SEARCH, {
    query,
    limit: PALETTE_SESSION_LIMIT,
  });

type PendingSearch = { timer?: ReturnType<typeof setTimeout>; settle?: () => void };
const pending = new WeakMap<PaletteSessionHost, PendingSearch>();

function searchAllItem(query: string, title: string, subtitle?: string): CommandPaletteItem {
  return {
    id: `sessions-search:${query}`,
    category: 'Sessions & PRs',
    title,
    ...(subtitle ? { subtitle } : {}),
    icon: '⌕',
    keywords: [],
    href: `#sessions?sessionQuery=${encodeURIComponent(query)}`,
  };
}

export function sessionHitToPaletteItem(hit: NativeSessionSearchHit): CommandPaletteItem {
  return {
    id: `session:${hit.executionNodeId}/${hit.sessionId}`,
    category: 'Sessions & PRs',
    title: hit.title || hit.laneLabel || `Chat ${hit.sessionId.slice(0, 8)}`,
    subtitle: [hit.repo, hit.branch, `matched ${hit.matchReasons.join(', ')}`]
      .filter(Boolean)
      .join(' · '),
    icon: '◇',
    ...(hit.state
      ? {
          badge: hit.state,
          badgeTone: hit.state === 'active' ? ('ok' as const) : ('muted' as const),
        }
      : {}),
    keywords: [],
    href: `#native?sessionId=${encodeURIComponent(hit.sessionId)}&executionNodeId=${encodeURIComponent(hit.executionNodeId)}`,
  };
}

/** Debounced `native.session.search`; only the newest query's answer reaches the palette. */
export function searchPaletteSessions(
  host: PaletteSessionHost,
  raw: string,
  search: SearchRequest = defaultSearch,
  delayMs = PALETTE_SESSION_SEARCH_DEBOUNCE_MS,
): Promise<void> {
  const previous = pending.get(host);
  clearTimeout(previous?.timer);
  previous?.settle?.();
  const entry: PendingSearch = {};
  pending.set(host, entry);
  const query = raw.trim();
  if (!query) {
    host.sessionResults = { query: '', items: [] };
    host.requestUpdate();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    entry.settle = resolve;
    entry.timer = setTimeout(async () => {
      let items: CommandPaletteItem[];
      try {
        const result = await search(query);
        items = [
          ...result.hits.map(sessionHitToPaletteItem),
          searchAllItem(query, `Search all sessions for "${query}"`),
        ];
      } catch (error) {
        // Surface the rejection as a row that opens #sessions, where the same query shows it too.
        const message = error instanceof Error ? error.message : String(error);
        items = [searchAllItem(query, 'Session search failed', message)];
      }
      if (pending.get(host) === entry) {
        host.sessionResults = { query, items };
        host.requestUpdate();
      }
      resolve();
    }, delayMs);
  });
}
