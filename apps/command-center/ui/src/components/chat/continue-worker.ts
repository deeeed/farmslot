import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type AgentContextSummary,
  isTerminalRunStatus,
  Methods,
  type NativeSessionInfo,
  type NativeWorkerControlTarget,
  type Run,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import { nativeSessionHref } from '../terminal/split-view-model.js';

export function renderContinueWorker(
  run: Run,
  context: AgentContextSummary | null | undefined,
  blocked = false,
) {
  const binding = context?.nativeSession;
  if (
    !gateway.isGlobalAdmin ||
    !context ||
    context.nativeSessionOwner ||
    context.runId !== run.id ||
    run.transport !== 'native' ||
    !isTerminalRunStatus(run.status) ||
    !binding?.closedAt ||
    !binding.generation ||
    binding.recovery ||
    binding.releasedAt ||
    binding.stopUnconfirmedAt
  )
    return nothing;
  const target: NativeWorkerControlTarget = {
    runId: run.id,
    contextId: context.id,
    generation: binding.generation,
    leaseId: binding.leaseId,
  };
  return html`<continue-worker .target=${target} .blocked=${blocked}></continue-worker>`;
}

@customElement('continue-worker')
export class ContinueWorker extends LitElement {
  @property({ attribute: false }) target!: NativeWorkerControlTarget;
  @property({ type: Boolean }) blocked = false;
  @state() private busy = false;
  @state() private error = '';

  private async open(event: Event) {
    event.stopPropagation();
    const { generation } = this.target;
    const current = () => this.isConnected && this.target.generation === generation;
    this.busy = true;
    this.error = '';
    try {
      const { session } = await gateway.request<{ session: NativeSessionInfo }>(
        Methods.NATIVE_SESSION_CONTINUE_WORKER,
        this.target,
      );
      if (current()) navigateHash(nativeSessionHref(session));
    } catch (error) {
      if (current()) this.error = (error as Error).message;
    } finally {
      this.busy = false;
    }
  }

  render() {
    return html`<button
        style="cursor:pointer;color:${colors.accent};background:transparent;border:1px solid ${colors.accent}66;border-radius:4px;padding:6px 10px;font:${fonts.sizeXs} ${fonts.mono}"
        title="Continuing in Chat permanently ends warm resume and handoff for this worker."
        ?disabled=${this.busy || this.blocked}
        @click=${this.open}
      >
        ${this.busy ? 'Opening…' : 'Continue in Chat'}
      </button>
      ${this.error ? html`<span role="alert">${this.error}</span>` : nothing}`;
  }
}
