import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type MemberNode,
  Methods,
  type NodeEnrollmentCheckout,
  type NodeEnrollmentCreateParams,
  type NodeEnrollmentCreateResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { memberStyles } from './member-workspace-styles.js';

/** One checkout per line: the project, then its path. */
function parseCheckouts(text: string): NodeEnrollmentCheckout[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [project, path = ''] = line.split(/\s+(.*)/u);
      return { project, path };
    });
}

/** A member's own machines, and the code that adds one (ADR-084). */
@customElement('member-machines')
export class MemberMachines extends LitElement {
  @property({ attribute: false }) nodes: MemberNode[] = [];
  @state() private created: NodeEnrollmentCreateResult | null = null;
  @state() private busy = false;
  @state() private error = '';
  private expiry?: ReturnType<typeof setTimeout>;

  static styles = [
    memberStyles,
    css`
      form {
        display: grid;
        gap: 8px;
        max-width: 560px;
      }
      input {
        font: inherit;
        color: inherit;
        background: transparent;
        border: 1px solid #62627a;
        border-radius: 4px;
        padding: 6px 8px;
      }
      code {
        user-select: all;
        overflow-wrap: anywhere;
      }
    `,
  ];

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.expiry);
    this.created = null;
  }

  /** The machine appears once its code was used, so the code and its expiry are done. */
  willUpdate(changed: PropertyValues<this>): void {
    const { created } = this;
    if (!created || !changed.has('nodes')) return;
    const has = (nodes: MemberNode[] | undefined) =>
      nodes?.some(({ machine }) => machine === created.machine) ?? false;
    if (!has(this.nodes) || has(changed.get('nodes'))) return;
    clearTimeout(this.expiry);
    this.created = null;
  }

  private async add(event: Event): Promise<void> {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const form = new FormData(event.currentTarget);
    const params: NodeEnrollmentCreateParams = {
      gatewayUrl: gateway.gatewayUrl,
      label: String(form.get('label')).trim().toLowerCase(),
      checkouts: parseCheckouts(String(form.get('checkouts'))),
    };
    this.busy = true;
    this.error = '';
    this.created = null;
    clearTimeout(this.expiry);
    try {
      const created = await gateway.request<NodeEnrollmentCreateResult>(
        Methods.NODE_ENROLLMENT_CREATE,
        params,
      );
      if (!this.isConnected) return;
      this.created = created;
      this.expiry = setTimeout(
        () => {
          this.created = null;
          this.error = 'That code expired. Create a new one.';
        },
        Math.max(0, Date.parse(created.expiresAt) - Date.now()),
      );
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private renderNode(node: MemberNode) {
    const status = node.waiting
      ? 'Waiting for an administrator'
      : node.online
        ? 'Online'
        : 'Offline';
    return html`<li class="row" data-testid="member-machine">
      <span class="main">${node.machine}</span>
      <span class="muted">${status}</span>
      ${node.waiting ? nothing : html`<a href="#native">Open Chat</a>`}
    </li>`;
  }

  private renderCode(created: NodeEnrollmentCreateResult) {
    return html`<div role="status" data-testid="member-machine-code">
      <p>On the machine, run this from its Farmslot checkout:</p>
      <p><code>yarn --cwd apps/command-center farmslot node join ${created.url}</code></p>
      <p>Then paste this code when it asks:</p>
      <p><code data-testid="member-machine-code-value">${created.code}</code></p>
      <p class="muted">
        The machine will be called ${created.machine}. The code works once, until
        ${new Date(created.expiresAt).toLocaleTimeString()}. An administrator then approves it.
      </p>
    </div>`;
  }

  render() {
    return html`
      <h2>My machines</h2>
      ${this.nodes.length
        ? html`<ul>
            ${this.nodes.map((node) => this.renderNode(node))}
          </ul>`
        : html`<p class="muted">You have no machine here yet.</p>`}
      <h2>Add my machine</h2>
      <p>Before you add one:</p>
      <ul>
        <li>
          Every administrator of this gateway can run commands on it as the account the node runs
          under.
        </li>
        <li>
          Agents working on it can read that account's SSH keys, browser profiles, cloud tokens and
          AI logins. Use a separate OS account to keep yours apart.
        </li>
      </ul>
      <form @submit=${(event: Event) => void this.add(event)}>
        <label for="label">Name</label>
        <input
          id="label"
          name="label"
          required
          maxlength="32"
          placeholder="mbp"
          autocomplete="off"
          data-testid="member-machine-label"
        />
        <label for="checkouts">Checkouts, one per line: project and path (optional)</label>
        <textarea
          id="checkouts"
          name="checkouts"
          rows="2"
          placeholder="my-project ~/dev/my-project"
          data-testid="member-machine-checkouts"
        ></textarea>
        <div>
          <button type="submit" data-testid="member-machine-add" ?disabled=${this.busy}>
            ${this.busy ? 'Creating a code…' : 'Create a code'}
          </button>
        </div>
      </form>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${this.created ? this.renderCode(this.created) : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'member-machines': MemberMachines;
  }
}
