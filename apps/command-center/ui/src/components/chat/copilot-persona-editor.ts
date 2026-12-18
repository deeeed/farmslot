import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type CopilotConfigureResult,
  copilotDisplayName,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  Methods,
  parseCopilotPersonaUpdate,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { copilotStatusQuery } from './chat-panel-runtime-model.js';

/** Skill names typed as a space or comma separated list, de-duplicated in order. */
export function parsePinnedSkillsInput(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((name) => name.replace(/^\//, '').trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Persona settings inside Co-Pilot Settings: the display name shown in sidebars, headers and
 * badges (routing stays `#copilot`) and the pinned startup skills the bootstrap brief loads.
 * Both persist through `copilot.configure`; SOUL.md stays a separate additive layer.
 */
@customElement('copilot-persona-editor')
export class CopilotPersonaEditor extends LitElement {
  @state() private runtime?: CopilotRuntimeSession;
  @state() private nameDraft = '';
  @state() private skillsDraft = '';
  @state() private dirty = false;
  @state() private saving = false;
  @state() private error = '';
  @state() private notice = '';

  private readonly statusQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (queryState) => {
      this.runtime = queryState.data?.session;
      if (!this.dirty && !this.saving) this.resetDrafts();
    },
  );

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.statusQuery.setQuery(copilotStatusQuery(true));
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.statusQuery.setQuery(undefined);
  }

  private resetDrafts(): void {
    this.nameDraft = this.runtime?.displayName ?? '';
    this.skillsDraft = (this.runtime?.pinnedSkills ?? []).join(' ');
  }

  private async save(): Promise<void> {
    const name = this.nameDraft.trim();
    const skills = parsePinnedSkillsInput(this.skillsDraft);
    const params = {
      displayName: name ? name : null,
      pinnedSkills: skills.length ? skills : null,
    };
    this.error = '';
    this.notice = '';
    try {
      // Same validation the gateway runs, so a bad name or skill never leaves the form.
      parseCopilotPersonaUpdate(params);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      return;
    }
    this.saving = true;
    try {
      const result = await gateway.request<CopilotConfigureResult>(
        Methods.COPILOT_CONFIGURE,
        params,
      );
      this.runtime = result.session;
      this.dirty = false;
      this.resetDrafts();
      this.notice = `Saved. Showing as ${copilotDisplayName(result.session)}; pinned skills apply on the next session start.`;
    } catch (error) {
      // The gateway rejects invalid persona fields or a changed account with a readable reason.
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  private onInput(field: 'name' | 'skills', event: Event): void {
    const value = event.target instanceof HTMLInputElement ? event.target.value : '';
    if (field === 'name') this.nameDraft = value;
    else this.skillsDraft = value;
    this.dirty = true;
    this.error = '';
    this.notice = '';
  }

  override render() {
    return html`<section
      class="csm-persona"
      data-testid="copilot-persona-editor"
      style="display:grid;gap:6px;margin-bottom:10px;font-size:12px;"
    >
      <label style="display:grid;gap:2px"
        >Display name
        <input
          data-testid="copilot-display-name"
          maxlength="32"
          placeholder="Co-Pilot"
          .value=${this.nameDraft}
          @input=${(event: Event) => this.onInput('name', event)}
        />
      </label>
      <label style="display:grid;gap:2px"
        >Pinned startup skills (space or comma separated)
        <input
          data-testid="copilot-pinned-skills"
          placeholder="fs-copilot review-pr"
          .value=${this.skillsDraft}
          @input=${(event: Event) => this.onInput('skills', event)}
        />
      </label>
      <div style="display:flex;gap:6px;align-items:center">
        <button
          type="button"
          class="copilot-btn--primary"
          data-testid="copilot-persona-save"
          ?disabled=${!this.dirty || this.saving || !this.runtime}
          @click=${() => void this.save()}
        >
          ${this.saving ? 'Saving...' : 'Save persona'}
        </button>
        ${this.notice
          ? html`<span data-testid="copilot-persona-notice">${this.notice}</span>`
          : nothing}
        ${this.error
          ? html`<span class="csm-error" data-testid="copilot-persona-error">${this.error}</span>`
          : nothing}
      </div>
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'copilot-persona-editor': CopilotPersonaEditor;
  }
}
