// <workbench-chat-layers>: linked tmux panes, and the opt-in checklist of a native chat (ADR-080
// A3.1 and A4.1). Panes show metadata only: a link never gives input to a pane.
import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  SESSION_TMUX_LINK_ROLES,
  type SessionTmuxLinkView,
  type WorkbenchEntityDetail,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { workbenchFormStyles } from './workbench-form-styles.js';

function tmuxTarget({ tmuxSession, window, pane }: SessionTmuxLinkView): string {
  const inWindow = pane === undefined ? window : `${window ?? ''}.${pane}`;
  return inWindow === undefined ? tmuxSession : `${tmuxSession}:${inWindow}`;
}

@customElement('workbench-chat-layers')
export class WorkbenchChatLayers extends LitElement {
  @property({ attribute: false }) record?: WorkbenchRecord;
  @property({ attribute: false }) detail?: WorkbenchEntityDetail;
  @state() private _busy = false;
  @state() private _error = '';

  static styles = [
    workbenchFormStyles,
    css`
      :host {
        display: grid;
        gap: 10px;
      }
      section {
        display: grid;
        gap: 6px;
      }
      .link {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        overflow-wrap: anywhere;
      }
      .fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
        gap: 6px;
      }
      [data-liveness='live'] {
        color: #6ee7b7;
      }
      [data-liveness='dead'],
      [data-liveness='missing'],
      [role='alert'] {
        color: #fca5a5;
      }
    `,
  ];

  private async _send(
    request: (chat: { executionNodeId: string; sessionId: string }) => Promise<unknown>,
  ): Promise<boolean> {
    const ref = this.record?.ref;
    if (ref?.entity !== 'native' || this._busy) return false;
    const { executionNodeId, sessionId } = ref;
    this._busy = true;
    this._error = '';
    try {
      await request({ executionNodeId, sessionId });
      this.dispatchEvent(new CustomEvent('workbench-changed', { bubbles: true, composed: true }));
      return true;
    } catch (error) {
      this._error = (error as Error).message;
      return false;
    } finally {
      this._busy = false;
    }
  }

  private _updateLinks(edit: { add: unknown[] } | { remove: unknown[] }): Promise<boolean> {
    return this._send((chat) =>
      gateway.request(Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE, { ...chat, ...edit }),
    );
  }

  private async _addLink(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const entries = [...new FormData(form)].map(([name, value]) => [name, String(value).trim()]);
    const link = Object.fromEntries(entries.filter(([, value]) => value));
    if (await this._updateLinks({ add: [link] })) form.reset();
  }

  private _removeLink({ executionNodeId, tmuxSession, window, pane }: SessionTmuxLinkView): void {
    const target = { executionNodeId, tmuxSession, window, pane };
    void this._updateLinks({ remove: [target] });
  }

  private async _attachTask(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const skill = String(data.get('skill') ?? '').trim();
    const acceptanceCriteria = String(data.get('criteria') ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const task = {
      ...(skill
        ? { source: skill }
        : { source: 'inline', checklist: String(data.get('checklist') ?? '') }),
      ...(acceptanceCriteria.length ? { acceptanceCriteria } : {}),
    };
    await this._send((chat) =>
      gateway.request(Methods.NATIVE_SESSION_TASK_ATTACH, { ...chat, ...task }),
    );
  }

  private _renderLink(link: SessionTmuxLinkView, editable: boolean) {
    const target = tmuxTarget(link);
    return html`<div class="link" data-testid="workbench-tmux-link">
      <strong>${link.label ?? target}</strong>
      <span data-liveness=${link.liveness}>${link.liveness}</span>
      <span class="meta">${link.role} · ${link.executionNodeId} · ${target} · ${link.source}</span>
      ${editable
        ? html`<button
            type="button"
            aria-label=${`Remove ${target}`}
            ?disabled=${this._busy}
            @click=${() => this._removeLink(link)}
          >
            Remove
          </button>`
        : nothing}
    </div>`;
  }

  private _renderLinkForm() {
    return html`<details>
      <summary>Link a tmux pane</summary>
      <form data-testid="workbench-tmux-form" @submit=${(e: SubmitEvent) => void this._addLink(e)}>
        <div class="fields">
          <label>Session<input name="tmuxSession" required /></label>
          <label>Window<input name="window" inputmode="numeric" placeholder="any" /></label>
          <label>Pane<input name="pane" placeholder="any" /></label>
          <label
            >Role<select name="role">
              ${SESSION_TMUX_LINK_ROLES.map(
                (role) =>
                  html`<option value=${role} ?selected=${role === 'other'}>${role}</option>`,
              )}
            </select></label
          >
          <label>Label<input name="label" maxlength="80" /></label>
        </div>
        <div class="actions">
          <button class="primary" type="submit" ?disabled=${this._busy}>Link pane</button>
        </div>
      </form>
    </details>`;
  }

  private _renderTaskForm() {
    return html`<details>
      <summary>Attach a checklist</summary>
      <form
        data-testid="workbench-task-form"
        @submit=${(e: SubmitEvent) => void this._attachTask(e)}
      >
        <label
          >Steps, one “- [ ] step” per line<textarea
            name="checklist"
            rows="5"
            placeholder="- [ ] Reproduce the bug"
          ></textarea>
        </label>
        <label
          >Or an installed skill path<input name="skill" placeholder=".agents/skills/my-skill"
        /></label>
        <label
          >Acceptance criteria, one per line (optional)<textarea
            name="criteria"
            rows="2"
          ></textarea>
        </label>
        <p class="meta">
          The chat gets it the next time its runner starts. It adds no gate and publishes nothing.
        </p>
        <div class="actions">
          <button class="primary" type="submit" ?disabled=${this._busy}>Attach checklist</button>
        </div>
      </form>
    </details>`;
  }

  render() {
    const { record, detail } = this;
    const links = detail?.tmuxLinks ?? [];
    const chat = record?.ref.entity === 'native' && !record.foreignRedacted && Boolean(detail);
    return html`<section>
        <strong>Linked tmux panes (${links.length})</strong>
        ${links.map((link) => this._renderLink(link, chat))}
        ${chat ? this._renderLinkForm() : nothing}
      </section>
      ${chat && !record?.layers.task ? this._renderTaskForm() : nothing}
      ${this._error ? html`<p role="alert">${this._error}</p>` : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'workbench-chat-layers': WorkbenchChatLayers;
  }
}
