import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods, type Run, type RunAdoptPublishedPrResult } from '@farmslot/protocol';
import { publicationGateCssVariables } from '@farmslot/theme';

import { gateway } from '../../gateway-client.js';
import { subscribe } from '../../state.js';
import { fonts, radii, spacing } from '../../styles/theme-tokens.js';

import {
  adoptionAcceptsResult,
  adoptionDescribesRun,
  type AdoptionDraft,
  adoptionOutcomeText,
  adoptionRequest,
  canOfferAdoption,
  linkedPrUrl,
  reviewedHeadSha,
} from './adopt-published-pr-model.js';

/** The gateway reads the PR, its commits and its patch from GitHub before it answers. */
const ADOPT_TIMEOUT_MS = 120_000;

/** Adopting settles the decision this element sits under, so the answer outlives the element. */
const outcomes = new Map<string, RunAdoptPublishedPrResult>();

/** Records a PR a person reviewed and published outside the gate as this run's publication. */
@customElement('adopt-published-pr')
export class AdoptPublishedPr extends LitElement {
  @property({ attribute: false }) run: Run | null = null;
  @property({ type: Boolean }) blocked = false;

  @state() private open = false;
  @state() private busy = false;
  @state() private error = '';
  @state() private draft: AdoptionDraft = { prUrl: '', headSha: '', reason: '' };
  private unsubscribe?: () => void;

  static styles = css`
    :host {
      ${unsafeCSS(publicationGateCssVariables('dark'))}
      display: block;
      color: var(--gate-text);
      font-size: ${unsafeCSS(fonts.sizeMd)};
      line-height: 1.4;
    }
    @media (prefers-color-scheme: light) {
      :host {
        ${unsafeCSS(publicationGateCssVariables('light'))}
      }
    }
    section {
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
      background: var(--gate-background);
      border-top: 1px solid var(--gate-border);
    }
    form {
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
      max-width: 640px;
    }
    p,
    ul {
      margin: 0;
    }
    .hint {
      color: var(--gate-secondary);
    }
    .hint code {
      overflow-wrap: anywhere;
    }
    label {
      display: grid;
      gap: ${unsafeCSS(spacing.sm)};
      font-weight: 600;
    }
    input,
    textarea {
      box-sizing: border-box;
      width: 100%;
      min-height: 44px;
      padding: ${unsafeCSS(spacing.md)};
      font: inherit;
      font-weight: 400;
      color: var(--gate-text);
      background: var(--gate-surface);
      border: 1px solid var(--gate-border);
      border-radius: ${unsafeCSS(radii.md)};
    }
    textarea {
      min-height: 64px;
      resize: vertical;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: ${unsafeCSS(spacing.sm)};
    }
    button {
      min-height: 44px;
      padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
      font: inherit;
      font-weight: 600;
      color: var(--gate-text);
      background: var(--gate-surface);
      border: 1px solid var(--gate-border);
      border-radius: ${unsafeCSS(radii.md)};
      cursor: pointer;
    }
    button.primary {
      color: var(--gate-onAccent);
      background: var(--gate-accent);
      border-color: var(--gate-accent);
    }
    button.toggle {
      justify-self: start;
    }
    button:disabled {
      opacity: 0.65;
      cursor: not-allowed;
    }
    :focus-visible {
      outline: 2px solid var(--gate-accent);
      outline-offset: 2px;
    }
    .error {
      color: var(--gate-warning);
      overflow-wrap: anywhere;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    // Signing in or out changes who may attest.
    this.unsubscribe = subscribe(() => this.requestUpdate());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    const previous = changed.get('run') as Run | null | undefined;
    if (!changed.has('run') || previous?.id === this.run?.id) return;
    this.open = false;
    this.error = '';
    this.draft = { prUrl: '', headSha: '', reason: '' };
  }

  private toggle(run: Run): void {
    this.open = !this.open;
    this.error = '';
    if (this.open && !this.draft.prUrl) this.edit({ prUrl: linkedPrUrl(run) });
  }

  private edit(patch: Partial<AdoptionDraft>): void {
    this.draft = { ...this.draft, ...patch };
  }

  private async submit(run: Run): Promise<void> {
    const { params } = adoptionRequest(run.id, this.draft);
    if (!params || this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      const result = await gateway.request<RunAdoptPublishedPrResult>(
        Methods.RUN_ADOPT_PUBLISHED_PR,
        params,
        ADOPT_TIMEOUT_MS,
      );
      outcomes.set(run.id, result);
      if (this.run?.id === run.id) this.open = false;
    } catch (error) {
      if (this.run?.id === run.id)
        this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private renderForm(run: Run) {
    const request = adoptionRequest(run.id, this.draft);
    const reviewed = reviewedHeadSha(run);
    const accepts = adoptionAcceptsResult(run);
    const value = (event: Event) => (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    return html`<form
      data-testid="adopt-pr-form"
      @submit=${(event: Event) => {
        event.preventDefault();
        void this.submit(run);
      }}
    >
      <p class="hint">
        Use this when the PR on GitHub is not the package this run reviewed. You vouch, under your
        name, that this exact commit was reviewed. Nothing is pushed to GitHub.
      </p>
      ${accepts
        ? html`<p data-testid="adopt-pr-accepts">
            This also accepts the review result this run is holding, marks the run done and releases
            its slot, even if Accept is unavailable above.
          </p>`
        : nothing}
      <label
        >Pull request URL
        <input
          type="url"
          data-testid="adopt-pr-url"
          placeholder="https://github.com/owner/repo/pull/123"
          .value=${this.draft.prUrl}
          ?disabled=${this.busy}
          @input=${(event: Event) => this.edit({ prUrl: value(event) })}
        />
      </label>
      <label
        >Reviewed commit SHA
        <input
          type="text"
          data-testid="adopt-pr-head"
          autocomplete="off"
          spellcheck="false"
          placeholder="40 characters"
          .value=${this.draft.headSha}
          ?disabled=${this.busy}
          @input=${(event: Event) => this.edit({ headSha: value(event) })}
        />
      </label>
      ${reviewed ? html`<p class="hint">This run reviewed <code>${reviewed}</code>.</p>` : nothing}
      <label
        >Why this commit is approved
        <textarea
          data-testid="adopt-pr-reason"
          .value=${this.draft.reason}
          ?disabled=${this.busy}
          @input=${(event: Event) => this.edit({ reason: value(event) })}
        ></textarea>
      </label>
      ${request.missing
        ? html`<p class="hint" data-testid="adopt-pr-missing">${request.missing}</p>`
        : nothing}
      ${this.error
        ? html`<p class="error" role="alert" data-testid="adopt-pr-error">${this.error}</p>`
        : nothing}
      <div class="actions">
        <button
          type="submit"
          class="primary"
          data-testid="adopt-pr-confirm"
          ?disabled=${this.busy || this.blocked || !request.params}
        >
          ${this.busy
            ? 'Checking the PR…'
            : accepts
              ? 'Attest, adopt and close run'
              : 'Attest and adopt'}
        </button>
        <button
          type="button"
          data-testid="adopt-pr-cancel"
          ?disabled=${this.busy}
          @click=${() => this.toggle(run)}
        >
          Cancel
        </button>
      </div>
    </form>`;
  }

  render() {
    const run = this.run;
    if (!run) return nothing;
    const outcome = outcomes.get(run.id);
    if (outcome && adoptionDescribesRun(outcome, run))
      return html`<section role="status" data-testid="adopt-pr-outcome">
        <p>${adoptionOutcomeText(outcome, run)}</p>
        ${outcome.refusals.length
          ? html`<ul>
              ${outcome.refusals.map((refusal) => html`<li>${refusal.message}</li>`)}
            </ul>`
          : nothing}
      </section>`;
    if (!canOfferAdoption(run)) return nothing;
    const signedIn = Boolean(gateway.personSession);
    return html`<section aria-label="Adopt a published PR">
      ${this.open && signedIn
        ? this.renderForm(run)
        : html`<button
              type="button"
              class="toggle"
              data-testid="adopt-pr-open"
              ?disabled=${!signedIn || this.blocked}
              @click=${() => this.toggle(run)}
            >
              Adopt a published PR
            </button>
            ${signedIn
              ? nothing
              : html`<p class="hint" data-testid="adopt-pr-sign-in">
                  Only a person can vouch for a published PR. Sign in with your password or a
                  pairing code.
                </p>`}`}
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'adopt-published-pr': AdoptPublishedPr;
  }
}
