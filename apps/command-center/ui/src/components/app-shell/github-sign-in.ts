import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { gateway } from '../../gateway-client.js';
import {
  gitHubNotice,
  startGitHubSignIn,
  subscribeGitHubNotice,
} from '../../utils/github-account.js';

/** The first choice on the sign-in card. It uses the card's own styles, so it has no shadow root. */
@customElement('github-sign-in')
export class GitHubSignIn extends LitElement {
  @state() private busy = false;
  private stop?: () => void;

  protected createRenderRoot() {
    return this;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.stop = subscribeGitHubNotice(() => this.requestUpdate());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stop?.();
  }

  private async start(): Promise<void> {
    this.busy = true;
    await startGitHubSignIn();
    this.busy = false;
  }

  render() {
    const notice = gitHubNotice();
    return html`
      ${notice?.failed
        ? html`<div class="auth-error" role="alert" data-testid="github-sign-in-error">
            ${notice.text}
          </div>`
        : nothing}
      <button
        class="auth-submit"
        type="button"
        data-testid="github-sign-in"
        ?disabled=${this.busy}
        @click=${() => void this.start()}
      >
        Sign in with GitHub
      </button>
      <div class="auth-copy" style="margin:10px 0 18px;">
        For members of ${gateway.gitHubOrganization}. Or use another way:
      </div>
    `;
  }
}
