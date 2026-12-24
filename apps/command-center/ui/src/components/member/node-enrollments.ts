import { css, html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  Events,
  Methods,
  type NodeEnrollment,
  type NodeEnrollmentDecisionParams,
  type NodeEnrollmentListResult,
  type NodeEnrollmentState,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { memberStyles } from './member-workspace-styles.js';

const STATES = {
  joining: 'Has not connected yet',
  pending: 'Waiting for your answer',
  active: 'Approved, owner only',
  suspended: 'Its owner has no access now',
} as const satisfies Record<NodeEnrollmentState, string>;

/** Members' machines an administrator approves, refuses or removes. Empty, it takes no space. */
@customElement('node-enrollments')
export class NodeEnrollments extends LitElement {
  @state() private enrollments: NodeEnrollment[] = [];
  @state() private busy = '';
  /** The machine whose removal waits for a second click. */
  @state() private confirming = '';
  @state() private error = '';
  private reads = 0;
  private stops: Array<() => void> = [];

  static styles = [
    memberStyles,
    css`
      section {
        padding: 12px 16px 0;
      }
    `,
  ];

  connectedCallback(): void {
    super.connectedCallback();
    this.stops = [
      gateway.subscribe(Events.NODE_ENROLLMENT_UPDATED, () => void this.read()),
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

  private async read(): Promise<void> {
    const read = ++this.reads;
    try {
      const { enrollments } = await gateway.request<NodeEnrollmentListResult>(
        Methods.NODE_ENROLLMENT_LIST,
      );
      if (read === this.reads) this.enrollments = enrollments;
    } catch (error) {
      // An operator sees the fleet but does not decide who joins it.
      if (error instanceof Error && 'code' in error && error.code === 'AUTH_FORBIDDEN') return;
      // A lost connection is shown by the page, and the next connection reads again.
      if (read === this.reads && gateway.connectionState === 'connected')
        this.error = error instanceof Error ? error.message : String(error);
    }
  }

  private async decide(
    machine: string,
    method: typeof Methods.NODE_ENROLLMENT_APPROVE | typeof Methods.NODE_ENROLLMENT_REVOKE,
  ): Promise<void> {
    const params: NodeEnrollmentDecisionParams = { machine };
    this.busy = machine;
    this.confirming = '';
    this.error = '';
    try {
      await gateway.request(method, params);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = '';
    }
    await this.read();
  }

  private renderActions({ machine, state }: NodeEnrollment) {
    const waits = state === 'pending';
    if (this.confirming === machine)
      return html`<span>Its credential stops working. Code already on it stays there.</span>
        <button
          type="button"
          data-testid="enrollment-revoke-confirm"
          @click=${() => void this.decide(machine, Methods.NODE_ENROLLMENT_REVOKE)}
        >
          ${waits ? 'Refuse' : 'Remove'} ${machine}
        </button>
        <button type="button" @click=${() => (this.confirming = '')}>Keep</button>`;
    return html`${waits
        ? html`<button
            type="button"
            data-testid="enrollment-approve"
            ?disabled=${this.busy !== ''}
            @click=${() => void this.decide(machine, Methods.NODE_ENROLLMENT_APPROVE)}
          >
            Approve
          </button>`
        : nothing}
      <button
        type="button"
        data-testid="enrollment-revoke"
        ?disabled=${this.busy !== ''}
        @click=${() => (this.confirming = machine)}
      >
        ${waits ? 'Refuse' : 'Remove'}
      </button>`;
  }

  private renderEnrollment(enrollment: NodeEnrollment) {
    const { machine, owner, os, checkouts, state, online, runtimeVersion } = enrollment;
    return html`<li data-testid="enrollment" data-machine=${machine}>
      <div class="row">
        <span class="main">${machine}</span>
        <span class="muted">${STATES[state]} · ${online ? 'online' : 'offline'}</span>
        ${this.renderActions(enrollment)}
      </div>
      <div class="muted">
        @${owner.login} ·
        ${os === 'darwin' ? 'macOS' : 'Linux'}${runtimeVersion
          ? ` · version ${runtimeVersion}`
          : ''}
        ·
        ${checkouts.length
          ? checkouts.map(({ project, path }) => `${project} at ${path}`).join(', ')
          : 'no projects requested'}
      </div>
    </li>`;
  }

  render() {
    if (!this.enrollments.length && !this.error) return nothing;
    return html`<section>
      <h2>Members' machines</h2>
      <p class="muted">
        Each one serves only its owner's chats and takes no farm work. You can run commands on it as
        its account once you approve it. Removing it later cannot delete code that is already there.
      </p>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      <ul>
        ${repeat(
          this.enrollments,
          ({ machine }) => machine,
          (enrollment) => this.renderEnrollment(enrollment),
        )}
      </ul>
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'node-enrollments': NodeEnrollments;
  }
}
