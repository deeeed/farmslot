import { css, html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  Events,
  MEMBER_TAB_FIELD,
  MEMBER_TABS,
  type MemberNodeListResult,
  type MemberPR,
  type MemberPRListResult,
  type MemberReviewListResult,
  type MemberReviewRequest,
  type MemberTab,
  Methods,
  type PRReviewHoldParams,
  type PRReviewHoldResult,
  REVIEW_NOTE_MAX_LENGTH,
} from '@farmslot/protocol';

import './member-device-pairing.js';

import { gateway } from '../../gateway-client.js';
import { browserViewState } from '../../utils/view-state.js';

import { memberStyles } from './member-workspace-styles.js';

interface Workspace {
  board: MemberPRListResult;
  requests: MemberReviewRequest[];
}

const TAB_LABELS: Record<MemberTab, string> = {
  prs: 'PRs',
  requests: 'My requests',
  machines: 'My machines',
};
const REQUEST_STATUS = {
  open: 'Waiting for a team',
  accepted: 'Accepted',
  declined: 'Declined',
} as const satisfies Record<MemberReviewRequest['status'], string>;

function prName(pr: { repo: string; pr: number }): string {
  return `${pr.repo}#${pr.pr}`;
}

function prLink(pr: { repo: string; pr: number }) {
  return html`<a
    href=${`https://github.com/${pr.repo}/pull/${pr.pr}`}
    target="_blank"
    rel="noopener noreferrer"
    >${prName(pr)}</a
  >`;
}

function prFacts(pr: MemberPR): string {
  const checks = pr.checkSummary;
  return [
    pr.author ? `@${pr.author}` : '',
    pr.prState === 'OPEN' ? '' : pr.prState.toLowerCase(),
    checks?.failed ? `${checks.failed} checks failed` : '',
    checks?.pending ? `${checks.pending} checks running` : '',
    checks && !checks.failed && !checks.pending && checks.passed ? 'checks passed' : '',
    pr.reviewDecision ? pr.reviewDecision.toLowerCase().replaceAll('_', ' ') : '',
    pr.mergeConflict ? 'merge conflict' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** A member's pull requests, review requests and machines (ADR-084), as the gateway filters them. */
@customElement('member-workspace')
export class MemberWorkspace extends LitElement {
  @state() private workspace: Workspace | null = null;
  @state() private nodes: MemberNodeListResult['nodes'] | null = null;
  @state() private error = '';
  @state() private asking = '';
  @state() private note = '';
  @state() private sending = false;
  @state() private askError = '';
  private reads = 0;
  private stops: Array<() => void> = [];

  static styles = [
    memberStyles,
    css`
      :host {
        flex: 1;
        min-height: 0;
        overflow: auto;
      }
      .page {
        max-width: 960px;
        padding: 16px;
      }
      nav {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        margin-bottom: 16px;
      }
    `,
  ];

  connectedCallback(): void {
    super.connectedCallback();
    this.stops = [
      gateway.subscribe(Events.MEMBER_WORKSPACE_UPDATED, () => void this.read()),
      gateway.onConnectionChange((connection) => {
        if (connection === 'connected') void this.read();
        // Access to a repository can end while nobody can say so here.
        else this.workspace = null;
      }),
      browserViewState.subscribe(() => this.requestUpdate()),
    ];
    if (gateway.connectionState === 'connected') void this.read();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    for (const stop of this.stops) stop();
    this.reads += 1;
  }

  private async read(): Promise<void> {
    const read = ++this.reads;
    try {
      const [board, { requests }, { nodes }] = await Promise.all([
        gateway.request<MemberPRListResult>(Methods.MEMBER_PR_LIST),
        gateway.request<MemberReviewListResult>(Methods.MEMBER_REVIEW_LIST),
        gateway.request<MemberNodeListResult>(Methods.MEMBER_NODE_LIST),
      ]);
      if (read !== this.reads) return;
      // Replaced whole, so a repository whose access ended leaves nothing behind.
      this.workspace = { board, requests };
      this.nodes = nodes;
      this.error = '';
    } catch (error) {
      if (read !== this.reads) return;
      this.workspace = null;
      // A lost connection is shown as such, and the next connection reads again.
      if (gateway.connectionState === 'connected')
        this.error = error instanceof Error ? error.message : String(error);
    }
  }

  private async requestReview(event: Event, pr: MemberPR): Promise<void> {
    event.preventDefault();
    const note = this.note.trim();
    const params: PRReviewHoldParams = { repo: pr.repo, pr: pr.pr, ...(note ? { note } : {}) };
    this.sending = true;
    this.askError = '';
    try {
      await gateway.request<PRReviewHoldResult>(Methods.PR_REVIEW_HOLD, params);
      this.asking = '';
      await this.read();
    } catch (error) {
      this.askError = error instanceof Error ? error.message : String(error);
    } finally {
      this.sending = false;
    }
  }

  private renderRequestForm(pr: MemberPR) {
    return html`<form @submit=${(event: Event) => void this.requestReview(event, pr)}>
      <textarea
        rows="3"
        maxlength=${REVIEW_NOTE_MAX_LENGTH}
        aria-label="Note for the team (optional)"
        placeholder="Note for the team (optional)"
        data-testid="member-review-note"
        .value=${this.note}
        @input=${(event: InputEvent) => {
          if (event.target instanceof HTMLTextAreaElement) this.note = event.target.value;
        }}
      ></textarea>
      ${this.askError ? html`<p class="error" role="alert">${this.askError}</p>` : nothing}
      <div class="row">
        <button type="submit" data-testid="member-review-send" ?disabled=${this.sending}>
          ${this.sending ? 'Sending…' : 'Send request'}
        </button>
        <button
          type="button"
          @click=${() => {
            this.asking = '';
          }}
        >
          Cancel
        </button>
        <span class="muted">A team that reviews this repository decides.</span>
      </div>
    </form>`;
  }

  private renderPR(pr: MemberPR, requests: readonly MemberReviewRequest[]) {
    const key = prName(pr);
    const waiting = requests.some(
      (request) => request.status === 'open' && request.repo === pr.repo && request.pr === pr.pr,
    );
    return html`<li data-testid="member-pr" data-pr=${key}>
      <div class="row">
        <div class="main">
          <div>${pr.title}</div>
          <div class="muted">${prLink(pr)} · ${prFacts(pr)}</div>
        </div>
        ${waiting
          ? html`<span class="muted">Review requested</span>`
          : pr.prState === 'OPEN' && this.asking !== key
            ? html`<button
                type="button"
                data-testid="member-request-review"
                @click=${() => {
                  this.asking = key;
                  this.note = '';
                  this.askError = '';
                }}
              >
                Request review
              </button>`
            : nothing}
      </div>
      ${this.asking === key && !waiting ? this.renderRequestForm(pr) : nothing}
    </li>`;
  }

  private renderPRs({ board, requests }: Workspace) {
    if (board.access === 'not-linked')
      return html`<p>Link your GitHub account from the Account menu to see pull requests.</p>`;
    const mine = board.prs.filter((pr) => pr.mine);
    const others = board.prs.filter((pr) => !pr.mine && pr.prState === 'OPEN');
    const list = (title: string, prs: readonly MemberPR[]) =>
      prs.length
        ? html`<h2>${title}</h2>
            <ul>
              ${prs.map((pr) => this.renderPR(pr, requests))}
            </ul>`
        : nothing;
    return html`
      ${board.access === 'checking'
        ? html`<p role="status">Checking on GitHub which repositories you can read…</p>`
        : nothing}
      ${board.stale
        ? html`<p role="status">
            The gateway could not read GitHub just now. This list may be behind.
          </p>`
        : nothing}
      ${list('Yours', mine)} ${list('Others', others)}
      ${board.access === 'ready' && !mine.length && !others.length
        ? html`<p>This gateway tracks no open pull requests in repositories you can read.</p>`
        : nothing}
    `;
  }

  private renderRequests({ requests }: Workspace) {
    if (!requests.length)
      return html`<p>No review requests yet. Request one from a pull request.</p>`;
    return html`<ul>
      ${requests.map(
        (request) =>
          html`<li data-testid="member-request" data-status=${request.status}>
            <div class="row">
              <div class="main">
                <div>${request.title}</div>
                <div class="muted">
                  ${prLink(request)} · commit ${request.headSha.slice(0, 7)} · asked
                  ${new Date(request.createdAt).toLocaleString()}
                </div>
                ${request.note ? html`<p class="note">${request.note}</p>` : nothing}
              </div>
              <span>${REQUEST_STATUS[request.status]}</span>
            </div>
          </li>`,
      )}
    </ul>`;
  }

  private renderMachines(nodes: MemberNodeListResult['nodes']) {
    return html`
      ${nodes.length
        ? html`<ul>
            ${nodes.map(
              (node) =>
                html`<li class="row" data-testid="member-machine">
                  <span class="main">${node.machine}</span>
                  <span class="muted">${node.online ? 'Online' : 'Offline'}</span>
                </li>`,
            )}
          </ul>`
        : html`<p>No machine is linked to you. An administrator can add one.</p>`}
      <member-device-pairing></member-device-pairing>
    `;
  }

  render() {
    const tab = browserViewState.get(MEMBER_TAB_FIELD);
    const { workspace } = this;
    return html`<div class="page">
      <nav aria-label="Workspace">
        ${MEMBER_TABS.map(
          (value) =>
            html`<button
              type="button"
              data-testid=${`member-tab-${value}`}
              aria-current=${value === tab ? 'page' : nothing}
              @click=${() => browserViewState.set(MEMBER_TAB_FIELD, value, 'push')}
            >
              ${TAB_LABELS[value]}
            </button>`,
        )}
        ${this.nodes?.length ? html`<a href="#native">Chat</a>` : nothing}
      </nav>
      <main>
        ${gateway.connectionState === 'connected'
          ? nothing
          : html`<p role="status">Reconnecting to the gateway…</p>`}
        ${this.error
          ? html`<p class="error" role="alert">
              ${this.error}
              <button type="button" @click=${() => void this.read()}>Retry</button>
            </p>`
          : nothing}
        ${tab === 'machines' && this.nodes
          ? this.renderMachines(this.nodes)
          : tab === 'prs' && workspace
            ? this.renderPRs(workspace)
            : tab === 'requests' && workspace
              ? this.renderRequests(workspace)
              : this.error || gateway.connectionState !== 'connected'
                ? nothing
                : html`<p role="status">Loading…</p>`}
      </main>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'member-workspace': MemberWorkspace;
  }
}
