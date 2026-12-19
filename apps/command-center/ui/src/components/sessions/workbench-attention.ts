// <workbench-attention>: what the selected entity waits for, and the answer to it (ADR-080 A6.1).
import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import {
  Methods,
  type WorkbenchAttentionDetail,
  type WorkbenchAttentionResolveParams,
  type WorkbenchAttentionResolveResult,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { readQuestionAnswers, renderNativeSessionRequest } from '../chat/native-session-request.js';

import { workbenchFormStyles } from './workbench-form-styles.js';

type Answer = Pick<WorkbenchAttentionResolveParams, 'decision' | 'answers' | 'actionId'>;

/** A device cleanup reboots and checks the device; the gateway owns its limit. */
const CLEAN_OPTIONS = { timeout: null };

@customElement('workbench-attention')
export class WorkbenchAttentionBanner extends LitElement {
  @property({ attribute: false }) record?: WorkbenchRecord;
  @property({ attribute: false }) detail?: WorkbenchAttentionDetail;
  /** False while a saved copy is shown: its request may be answered already. */
  @property({ attribute: false }) actable = false;
  @state() private _sending = false;
  /** The action already answered from here. Its answer is never sent twice. */
  @state() private _answered = '';
  @state() private _outcome = '';

  static styles = [
    workbenchFormStyles,
    css`
      :host {
        display: grid;
        gap: 8px;
        max-height: 45vh;
        overflow: auto;
        padding: 8px 10px;
        border: 1px solid rgba(245, 158, 11, 0.4);
        border-radius: 6px;
        background: rgba(245, 158, 11, 0.14);
      }
      .head {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        gap: 4px 8px;
        color: #fcd34d;
      }
      .request,
      .request-form,
      .request-options {
        display: grid;
        gap: 8px;
        min-width: 0;
      }
      .request-option {
        display: flex;
        align-items: flex-start;
        gap: 8px;
      }
      .request-option-body,
      .request-custom {
        display: grid;
        gap: 2px;
      }
    `,
  ];

  private get _actionId(): string {
    return JSON.stringify(this.record?.attention.direct?.action ?? null);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.get('record') && changed.get('record')?.key !== this.record?.key) {
      this._outcome = '';
      this._answered = '';
    }
  }

  private async _answer(answer: Answer): Promise<void> {
    const { record } = this;
    const action = record?.attention.direct?.action;
    if (!record || !action || !this.actable || this._sending) return;
    const sent = this._actionId;
    const current = () => this.record?.key === record.key;
    this._sending = true;
    this._outcome = '';
    try {
      const params: WorkbenchAttentionResolveParams = { key: record.key, action, ...answer };
      const result = await gateway.request<WorkbenchAttentionResolveResult>(
        Methods.WORKBENCH_ATTENTION_RESOLVE,
        params,
        ...(action.kind === 'quarantine' ? [CLEAN_OPTIONS] : []),
      );
      if (!current()) return;
      if (result.resolved) this._answered = sent;
      this._outcome = result.resolved ? 'Answered.' : `Still waiting: ${result.reason ?? ''}`;
    } catch (error) {
      if (current()) this._outcome = `Not answered: ${(error as Error).message}`;
    } finally {
      this._sending = false;
      this.dispatchEvent(new CustomEvent('workbench-changed', { bubbles: true, composed: true }));
    }
  }

  private _submitAnswers(
    detail: Extract<WorkbenchAttentionDetail, { kind: 'native-request' }>,
    form: HTMLFormElement,
  ): void {
    const answers = readQuestionAnswers(detail.event, form);
    if (answers) void this._answer({ answers });
    else this._outcome = 'Answer every question before sending.';
  }

  private _renderDetail(detail: WorkbenchAttentionDetail, disabled: boolean) {
    switch (detail.kind) {
      case 'native-request':
        return renderNativeSessionRequest({
          event: detail.event,
          session: { capabilities: detail.capabilities },
          disabled,
          connected: false,
          answer: (form) => this._submitAnswers(detail, form),
          respond: (response) => {
            if ('decision' in response) void this._answer({ decision: response.decision });
          },
        });
      case 'run-decision':
        return html`<strong>${detail.title}</strong>
          <p>${detail.description}</p>
          <div class="actions">
            ${detail.actions.map(
              (action) =>
                html`<button
                  type="button"
                  class=${action.style}
                  data-testid=${`workbench-decision-${action.id}`}
                  title=${action.description ?? nothing}
                  ?disabled=${disabled}
                  @click=${() => void this._answer({ actionId: action.id })}
                >
                  ${action.label}
                </button>`,
            )}
            ${detail.actions.length
              ? nothing
              : html`<span>This one has material to review before you answer.</span>`}
          </div>`;
      case 'quarantine':
        return html`<p>${detail.device} is quarantined: ${detail.reason}</p>
          <div class="actions">
            <button
              type="button"
              class="primary"
              data-testid="workbench-retry-clean"
              ?disabled=${disabled}
              @click=${() => void this._answer({})}
            >
              ${this._sending ? 'Cleaning…' : 'Clean and return to service'}
            </button>
          </div>`;
    }
  }

  render() {
    const { record, detail } = this;
    const attention = record?.attention.direct;
    const answered = this._answered !== '' && this._answered === this._actionId;
    return html`${attention
        ? html`<div class="head">
            <span>Attention required: <strong>${attention.reason}</strong></span>
            <span>since ${attention.since}</span>
          </div>`
        : nothing}
      ${attention?.action && detail
        ? // A new request gets new inputs, so a half-typed answer never carries over to it.
          keyed(
            this._actionId,
            this._renderDetail(detail, !this.actable || this._sending || answered),
          )
        : nothing}
      ${attention && record?.ref.entity === 'run'
        ? html`<a
            href=${`#run/${encodeURIComponent(record.ref.runId)}`}
            data-testid="workbench-open-run"
            >Open run</a
          >`
        : nothing}
      <p role="status" aria-live="polite" data-testid="workbench-attention-outcome">
        ${this._outcome || nothing}
      </p>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'workbench-attention': WorkbenchAttentionBanner;
  }
}
