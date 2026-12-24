import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  Events,
  type HeldReviewRequest,
  Methods,
  type PRReviewHeldAcceptParams,
  type PRReviewHeldDeclineParams,
  type PRReviewHeldListResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { memberStyles } from '../member/member-workspace-styles.js';

/** Members' review requests a team owner accepts or declines. Empty, it takes no space. */
@customElement('held-review-requests')
export class HeldReviewRequests extends LitElement {
  @state() private requests: HeldReviewRequest[] = [];
  @state() private busy = '';
  @state() private failure: { id: string; text: string } | null = null;
  private reads = 0;
  private stops: Array<() => void> = [];

  static styles = memberStyles;

  connectedCallback(): void {
    super.connectedCallback();
    this.stops = [
      gateway.subscribe(Events.PR_REVIEW_HELD_UPDATED, () => void this.read()),
      gateway.onConnectionChange((connection) => {
        if (connection === 'connected') void this.read();
      }),
    ];
    if (gateway.connectionState === 'connected') void this.read();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    for (const stop of this.stops) stop();
    this.reads += 1;
  }

  private fail(id: string, error: unknown): void {
    this.failure = { id, text: error instanceof Error ? error.message : String(error) };
  }

  private async read(): Promise<void> {
    const read = ++this.reads;
    try {
      const { requests } = await gateway.request<PRReviewHeldListResult>(
        Methods.PR_REVIEW_HELD_LIST,
      );
      if (read !== this.reads) return;
      this.requests = requests;
      if (this.failure && !requests.some(({ id }) => id === this.failure?.id)) this.failure = null;
    } catch (error) {
      // A lost connection is shown by the page, and the next connection reads again.
      if (read === this.reads && gateway.connectionState === 'connected') this.fail('', error);
    }
  }

  private async decide(
    id: string,
    method: typeof Methods.PR_REVIEW_HELD_ACCEPT | typeof Methods.PR_REVIEW_HELD_DECLINE,
    params: PRReviewHeldAcceptParams | PRReviewHeldDeclineParams,
  ): Promise<void> {
    this.busy = id;
    this.failure = null;
    try {
      await gateway.request(method, params);
    } catch (error) {
      this.fail(id, error);
    } finally {
      this.busy = '';
    }
    await this.read();
  }

  private accept(event: Event, request: HeldReviewRequest): void {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement) || !request.currentHeadSha) return;
    const chosen = new FormData(event.currentTarget);
    const team = request.teams.find(({ id }) => id === chosen.get('team'));
    if (!team) return;
    void this.decide(request.id, Methods.PR_REVIEW_HELD_ACCEPT, {
      id: request.id,
      teamId: team.id,
      teamRevision: team.revision,
      headSha: request.currentHeadSha,
      includeNote: chosen.has('note'),
    });
  }

  private renderAccept(request: HeldReviewRequest) {
    if (!request.currentHeadSha)
      return html`<span class="muted">The board no longer lists this pull request.</span>`;
    if (!request.teams.length)
      return html`<span class="muted">None of your teams reviews this repository.</span>`;
    return html`
      <select name="team" aria-label="Review team">
        ${request.teams.map((team) => html`<option value=${team.id}>${team.name}</option>`)}
      </select>
      ${request.note
        ? html`<label
            ><input type="checkbox" name="note" data-testid="held-include-note" /> Give the note to
            the reviewer</label
          >`
        : nothing}
      <button type="submit" data-testid="held-accept" ?disabled=${this.busy !== ''}>
        Accept and start review
      </button>
    `;
  }

  private renderRequest(request: HeldReviewRequest) {
    const { currentHeadSha, requestedBy } = request;
    const moved = currentHeadSha !== undefined && currentHeadSha !== request.headSha;
    return html`<li data-testid="held-request" data-request-id=${request.id}>
      <div>${request.title}</div>
      <div class="muted">
        <a
          href=${`https://github.com/${request.repo}/pull/${request.pr}`}
          target="_blank"
          rel="noopener noreferrer"
          >${request.repo}#${request.pr}</a
        >
        · asked by @${requestedBy.login} · ${new Date(request.createdAt).toLocaleString()} · commit
        ${(currentHeadSha ?? request.headSha).slice(0, 7)}${moved
          ? ', newer than the one requested'
          : ''}
      </div>
      ${request.note ? html`<p class="note">${request.note}</p>` : nothing}
      <form
        class="row"
        style="margin-top:8px"
        @submit=${(event: Event) => this.accept(event, request)}
      >
        ${this.renderAccept(request)}
        <button
          type="button"
          data-testid="held-decline"
          ?disabled=${this.busy !== ''}
          @click=${() =>
            void this.decide(request.id, Methods.PR_REVIEW_HELD_DECLINE, { id: request.id })}
        >
          Decline
        </button>
      </form>
      ${this.failure?.id === request.id
        ? html`<p class="error" role="alert">${this.failure.text}</p>`
        : nothing}
    </li>`;
  }

  render() {
    if (!this.requests.length)
      return this.failure
        ? html`<p class="error" role="alert">
            Member review requests could not be read: ${this.failure.text}
          </p>`
        : nothing;
    return html`<section
      style="padding:12px;max-height:40vh;overflow:auto"
      aria-label="Review requests from members"
    >
      <h2>Review requests from members (${this.requests.length})</h2>
      <ul>
        ${repeat(
          this.requests,
          // The chosen team and note consent live in the row's form: it must stay with its request.
          ({ id }) => id,
          (request) => this.renderRequest(request),
        )}
      </ul>
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'held-review-requests': HeldReviewRequests;
  }
}
