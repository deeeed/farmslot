import { css, html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { readSignInSecret } from '@farmslot/protocol';

import { isDesktopClient } from '../../desktop-connection.js';
import { gateway, isPasswordProtectedBrowserOrigin } from '../../gateway-client.js';
import {
  gitHubNotice,
  startGitHubLink,
  subscribeGitHubNotice,
} from '../../utils/github-account.js';

/** Shows the linked GitHub account, or links one after asking for the current password again. */
@customElement('github-account-link')
export class GitHubAccountLink extends LitElement {
  @state() private asking = false;
  @state() private busy = false;
  private stops: Array<() => void> = [];

  static styles = css`
    :host {
      display: block;
      margin: 10px 0;
      font-size: 12px;
    }
    p {
      margin: 0 0 8px;
      line-height: 1.5;
    }
    form {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    input,
    button {
      font: inherit;
      color: inherit;
      background: transparent;
      border: 1px solid var(--color-border, #494955);
      border-radius: 6px;
      padding: 6px 10px;
    }
    input {
      flex: 1 1 160px;
      min-width: 0;
    }
    button {
      cursor: pointer;
    }
    [role='alert'] {
      color: #f59b98;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    const update = () => this.requestUpdate();
    this.stops = [subscribeGitHubNotice(update), gateway.onConnectionChange(update)];
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    for (const stop of this.stops) stop();
  }

  private async link(event: Event): Promise<void> {
    event.preventDefault();
    const input = this.renderRoot.querySelector('input');
    if (!input?.value || this.busy) return;
    const reading = readSignInSecret(input.value);
    input.value = '';
    this.busy = true;
    if ('credential' in reading) await startGitHubLink(reading);
    else if ('password' in reading) await startGitHubLink({ password: reading.password });
    this.busy = false;
  }

  private renderForm() {
    if (isDesktopClient() || !isPasswordProtectedBrowserOrigin())
      return html`<p>Open Command Center in a browser over HTTPS to link GitHub.</p>`;
    if (!this.asking)
      return html`<button
        type="button"
        data-testid="github-link"
        @click=${() => {
          this.asking = true;
        }}
      >
        Link GitHub account…
      </button>`;
    return html`<p>Confirm it is you with your current password or credential.</p>
      <form @submit=${(event: Event) => void this.link(event)}>
        <input
          type="password"
          autocomplete="current-password"
          aria-label="Current password or credential"
          data-testid="github-link-secret"
        />
        <button type="submit" data-testid="github-link-continue" ?disabled=${this.busy}>
          Continue to GitHub
        </button>
      </form>`;
  }

  render() {
    const organization = gateway.authenticatedConnection?.capabilities.githubSignIn?.organization;
    if (!organization || !gateway.personSession) return nothing;
    const login = gateway.authenticatedPrincipal?.github?.login;
    const notice = gitHubNotice();
    return html`
      ${login
        ? html`<p data-testid="github-linked">GitHub: @${login} (${organization})</p>`
        : this.renderForm()}
      ${notice
        ? html`<p role=${notice.failed ? 'alert' : 'status'} data-testid="github-link-notice">
            ${notice.text}
          </p>`
        : nothing}
    `;
  }
}
