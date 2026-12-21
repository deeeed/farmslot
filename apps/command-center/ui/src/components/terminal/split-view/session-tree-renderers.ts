// ADR-079 sections 3 and 4: `#sessions` list URL state, rollup text, and the server-side
// `native.session.search` behind its search box.
import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionSearchResult,
  SESSION_GROUP_FIELD,
  SESSION_SEARCH_FIELD,
  type SessionRollup,
  type SessionSearchAnswer,
  sessionSearchAnswer,
  sessionSearchRequest,
} from '@farmslot/protocol';

import { browserViewState, viewBinding, type ViewStateBinding } from '../../../utils/view-state.js';

import type { SessionAttentionStatus } from './attention-model.js';
import type { TerminalSplitViewHost } from './types.js';

export const SESSION_SEARCH_HINT =
  'Free text matches titles, lanes, branches, links and card details. Qualifiers: pr: ticket: branch: repo: run: artifact: parent: prompt: state:active|closed. prompt: searches opening prompts. state:closed finds closed and failed sessions while they are hidden.';

/** `sessionGroup` and `sessionQuery` restore before first paint and omit their defaults. */
export function sessionListViewBindings(host: TerminalSplitViewHost): ViewStateBinding[] {
  return [
    viewBinding(
      SESSION_GROUP_FIELD,
      () => host._sessionGroup,
      (value) => {
        host._sessionGroup = value;
      },
    ),
    {
      restore: (values) => {
        const query = values.get(SESSION_SEARCH_FIELD);
        if (query === host._workerSearch) return false;
        host._workerSearch = query;
        return true;
      },
      // `persistSessionQuery` writes typing with replace, so Back never steps one character at a time.
      persist: () => undefined,
    },
  ];
}

export function persistSessionQuery(host: Pick<TerminalSplitViewHost, '_workerSearch'>): void {
  browserViewState.set(SESSION_SEARCH_FIELD, host._workerSearch, 'replace');
}

export interface NativeSessionMatch {
  session: NativeSessionInfo;
  attention: SessionAttentionStatus;
  /** Why the session matched the search when its title does not show it. */
  cue?: string;
}

export function sessionRollupText(rollup: SessionRollup): string {
  const parts = [`${rollup.active}/${rollup.total} active`];
  if (rollup.attention) parts.push(`${rollup.attention} need input`);
  return parts.join(' · ');
}

export const SESSION_SEARCH_DEBOUNCE_MS = 200;

type SearchRequest = (query: string) => Promise<NativeSessionSearchResult>;

/**
 * Keeps the newest `native.session.search` answer. `sync` runs before every render and drops the
 * old answer as soon as the request changes, so the list falls back to local text until it lands.
 */
export class SessionSearchController {
  answer: SessionSearchAnswer | null = null;
  error = '';
  private request = '';
  private seq = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly host: { requestUpdate(): void },
    private readonly search: SearchRequest,
    private readonly delayMs = SESSION_SEARCH_DEBOUNCE_MS,
  ) {}

  sync(raw: string, showClosed: boolean): void {
    const request = sessionSearchRequest(raw, showClosed);
    if (request === this.request) return;
    this.request = request;
    clearTimeout(this.timer);
    const seq = ++this.seq;
    this.answer = null;
    this.error = '';
    if (request) this.timer = setTimeout(() => void this.run(request, seq), this.delayMs);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.seq++;
  }

  private async run(request: string, seq: number): Promise<void> {
    try {
      const result = await this.search(request);
      if (seq !== this.seq) return;
      this.answer = sessionSearchAnswer(request, result);
    } catch (error) {
      if (seq !== this.seq) return;
      // A rejected query (bad qualifier) or an older gateway keeps local text matching usable.
      this.error = error instanceof Error ? error.message : String(error);
    }
    this.host.requestUpdate();
  }
}

export function gatewaySessionSearch(gateway: {
  request<T>(method: string, params?: unknown): Promise<T>;
}): SearchRequest {
  return (query) =>
    gateway.request<NativeSessionSearchResult>(Methods.NATIVE_SESSION_SEARCH, {
      query,
      limit: 100,
    });
}
