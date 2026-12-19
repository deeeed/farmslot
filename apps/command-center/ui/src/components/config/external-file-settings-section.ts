import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { type ExternalFileSettings, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { SettingSpotlightController } from './setting-spotlight.js';

@customElement('external-file-settings-section')
export class ExternalFileSettingsSection extends LitElement {
  @state() private draft?: { owner: string | undefined; text: string };
  @state() private saving = false;
  @state() private saveError = '';
  private readonly settings = new ResourceQueryController<ExternalFileSettings>(
    this,
    undefined,
    () => gateway.isGlobalAdmin,
  );

  constructor() {
    super();
    new SettingSpotlightController(this, { sections: ['external-files'] });
  }

  protected override createRenderRoot(): HTMLElement {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.settings.setQuery(resourceQuery<ExternalFileSettings>(Methods.CONFIG_EXTERNAL_FILES_GET));
  }

  private async save(text: string, owner: string | undefined) {
    if (!gateway.isGlobalAdmin || !this.settings.ready || owner !== getResourceWorkspaceKey())
      return;
    this.saving = true;
    this.saveError = '';
    try {
      await gateway.request(Methods.CONFIG_EXTERNAL_FILES_SET, {
        externalFileAllowlistRoots: text
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      } satisfies ExternalFileSettings);
      if (owner === getResourceWorkspaceKey()) {
        await this.settings.retry();
        this.draft = undefined;
      }
    } catch (error) {
      if (owner === getResourceWorkspaceKey())
        this.saveError = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  protected override render() {
    if (!gateway.isGlobalAdmin) return nothing;
    const { data, error } = this.settings.state;
    if (error?.code === 'AUTH_FORBIDDEN') return nothing;
    const owner = getResourceWorkspaceKey();
    const current = data?.externalFileAllowlistRoots.join('\n') ?? '';
    const draft = this.draft;
    const text = draft && draft.owner === owner ? draft.text : current;
    const editable = this.settings.ready && !this.saving;
    return html`
      <section
        class="cp-section"
        data-testid="cc-settings-external-files"
        data-settings-section="external-files"
      >
        <label class="cp-section-title" for="external-file-folders">External file folders</label>
        <p class="cp-auto-subtitle">
          Add one absolute or ~/ folder per line. Admins in Bypass can preview files in these
          folders on the session's node.
        </p>
        <textarea
          class="cp-input"
          id="external-file-folders"
          rows="3"
          spellcheck="false"
          .value=${text}
          ?disabled=${!editable}
          @input=${(event: Event) => {
            if (event.target instanceof HTMLTextAreaElement)
              this.draft = { owner, text: event.target.value };
          }}
        ></textarea>
        <button
          class="cp-btn-sm cp-btn-sm--accent"
          type="button"
          ?disabled=${!editable || text === current}
          @click=${() => void this.save(text, owner)}
        >
          ${this.saving ? 'Saving…' : 'Save folders'}
        </button>
        ${error || this.saveError
          ? html`<p role="alert">${this.saveError || error?.message}</p>`
          : nothing}
      </section>
    `;
  }
}
