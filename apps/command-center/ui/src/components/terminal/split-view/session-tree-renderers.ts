// ADR-079 sections 3 and 4: the `#sessions` Chat list as the shared grouped session tree, plus
// the server-side `native.session.search` behind its search box.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  buildSessionControlPlaneView,
  currentSessionSearchKeys,
  Methods,
  type NativeSessionInfo,
  type NativeSessionSearchResult,
  SESSION_GROUP_FIELD,
  SESSION_GROUP_LABELS,
  SESSION_GROUP_MODES,
  SESSION_SEARCH_FIELD,
  sessionControlPlaneKey,
  type SessionRollup,
  type SessionSearchAnswer,
  sessionSearchAnswer,
  type SessionTreeNode,
} from '@farmslot/protocol';

import { colors } from '../../../styles/theme-tokens.js';
import { browserViewState, viewBinding, type ViewStateBinding } from '../../../utils/view-state.js';

import type { SessionAttentionStatus } from './attention-model.js';
import type { TerminalSplitViewHost } from './types.js';
import { renderNativeSessionCard } from './worker-card-renderers.js';

export const SESSION_SEARCH_HINT =
  'Free text plus pr: ticket: branch: repo: artifact: parent: state:active|closed. state: is the last state the gateway observed.';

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
}

export function flattenSessionTree<T extends NativeSessionInfo>(
  nodes: readonly SessionTreeNode<T>[],
): SessionTreeNode<T>[] {
  return nodes.flatMap((node) => [node, ...flattenSessionTree(node.children)]);
}

export function sessionRollupText(rollup: SessionRollup): string {
  const parts = [`${rollup.active}/${rollup.total} active`];
  if (rollup.attention) parts.push(`${rollup.attention} need input`);
  return parts.join(' · ');
}

export function renderSessionGroupPicker(host: TerminalSplitViewHost) {
  return html`<div class="worker-filter-row" role="group" aria-label="Group Chat sessions">
    ${SESSION_GROUP_MODES.map(
      (mode) =>
        html`<button
          type="button"
          class="worker-filter-btn ${host._sessionGroup === mode ? 'active' : ''}"
          aria-pressed=${host._sessionGroup === mode ? 'true' : 'false'}
          data-testid=${`sessions-group-${mode}`}
          @click=${() => {
            host._sessionGroup = mode;
          }}
        >
          ${SESSION_GROUP_LABELS[mode]}
        </button>`,
    )}
    ${host._sessionSearch.errorFor(host._workerSearch)
      ? html`<span class="worker-error" role="alert" data-testid="sessions-search-error"
          >${host._sessionSearch.errorFor(host._workerSearch)}</span
        >`
      : nothing}
  </div>`;
}

function renderTreeRow(
  host: TerminalSplitViewHost,
  node: SessionTreeNode<NativeSessionInfo>,
  attention: ReadonlyMap<string, SessionAttentionStatus>,
) {
  const lanes = node.children.length;
  return html`<div
    class="session-tree-row"
    data-session-key=${node.key}
    data-session-depth=${node.depth}
    data-promoted-from=${node.promotedFrom ?? nothing}
    style=${`display:grid;gap:2px;min-width:0;${node.depth ? `margin-left:${Math.min(node.depth, 4) * 14}px;padding-left:6px;border-left:2px solid #1e1e36` : ''}`}
  >
    ${lanes
      ? html`<span
          class="session-tree-rollup"
          style=${`font-size:10px;color:${node.rollup.attention ? colors.statusWarn : colors.textSecondary}`}
          data-testid="session-tree-rollup"
          title=${sessionRollupText(node.rollup)}
          >${lanes} ${lanes === 1 ? 'lane' : 'lanes'} · ${sessionRollupText(node.rollup)}</span
        >`
      : nothing}
    ${renderNativeSessionCard(host, node.session, attention.get(node.key))}
  </div>`;
}

export function renderNativeSessionTree(
  host: TerminalSplitViewHost,
  matches: readonly NativeSessionMatch[],
) {
  const attention = new Map(
    matches.map(({ session, attention: status }) => [
      sessionControlPlaneKey(session.executionNodeId, session.id),
      status,
    ]),
  );
  const view = buildSessionControlPlaneView(
    matches.map(({ session }) => session),
    host._sessionGroup,
  );
  const headed = view.mode === 'project' || view.mode === 'work';
  return repeat(
    view.groups,
    (group) => group.key,
    (group) =>
      html`${headed
        ? html`<div
            class="session-group-head"
            data-session-group=${group.key}
            style="grid-column:1/-1;display:flex;justify-content:space-between;font-size:11px;font-weight:700"
          >
            <span>${group.label}</span><span>${sessionRollupText(group.rollup)}</span>
          </div>`
        : nothing}
      ${repeat(
        flattenSessionTree(group.nodes),
        (node) => node.key,
        (node) => renderTreeRow(host, node, attention),
      )}`,
  );
}

export const SESSION_SEARCH_DEBOUNCE_MS = 200;

type SearchRequest = (query: string) => Promise<NativeSessionSearchResult>;

/**
 * Keeps the newest `native.session.search` answer for the current query. `hits` is `null` while
 * the query is empty or the gateway has not answered yet, so the list falls back to local text.
 */
export class SessionSearchController {
  /** The newest answer, tied to the query that produced it; see `keysFor`. */
  private answer: SessionSearchAnswer | null = null;
  private failure: { query: string; message: string } | null = null;
  private query = '';
  private seq = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly host: { requestUpdate(): void },
    private readonly search: SearchRequest,
    private readonly delayMs = SESSION_SEARCH_DEBOUNCE_MS,
  ) {}

  /** Server hits for exactly `query`; `null` while that query has no answer yet. */
  keysFor(query: string): ReadonlySet<string> | null {
    return currentSessionSearchKeys(this.answer, query);
  }

  errorFor(query: string): string {
    return this.failure?.query === query.trim() ? this.failure.message : '';
  }

  sync(raw: string): void {
    const query = raw.trim();
    if (query === this.query) return;
    this.query = query;
    clearTimeout(this.timer);
    const seq = ++this.seq;
    this.answer = null;
    this.failure = null;
    if (query) this.timer = setTimeout(() => void this.run(query, seq), this.delayMs);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.seq++;
  }

  private async run(query: string, seq: number): Promise<void> {
    try {
      const result = await this.search(query);
      if (seq !== this.seq) return;
      this.answer = sessionSearchAnswer(query, result);
    } catch (error) {
      if (seq !== this.seq) return;
      // A rejected query (bad qualifier) or an older gateway keeps local text matching usable.
      this.failure = { query, message: error instanceof Error ? error.message : String(error) };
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
