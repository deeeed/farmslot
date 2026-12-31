import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  allowsAutoUpdateHook,
  checksPackUpdates,
  Methods,
  type PackPreferences,
  type ProjectExportResult,
  type ProjectOperation,
  type ProjectSourceStatus,
  type ProjectSourceStatusResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { colors } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import { frontDoorStyles } from '../front-door/front-door-styles.js';

import { checkText, newOperationId, shortSha, versionText } from './project-packs-model.js';
import { ProjectSources } from './project-sources.js';

/** A check asks every remote of the pack, ten seconds each. */
const CHECK_TIMEOUT_MS = 5 * 60_000;
const EXPORT_TIMEOUT_MS = 3 * 60_000;

/** Where a project came from, its updates and its export: one section of its Settings page. */
@customElement('farm-source-settings')
export class FarmSourceSettings extends LitElement {
  @property() project = '';
  @state() private busy: '' | 'check' | 'save' | 'review' | 'export' = '';
  @state() private error = '';
  @state() private exporting = false;
  @state() private archive?: ProjectExportResult;
  /** Counts project changes: an answer to an earlier visit is dropped, also after coming back. */
  private visit = 0;
  private readonly sources = new ProjectSources(this);

  static styles = [
    frontDoorStyles,
    css`
      section {
        margin: 16px 0;
      }
      h3 {
        margin: 0 0 8px;
        font-size: 0.85rem;
      }
      dl {
        display: grid;
        grid-template-columns: minmax(110px, max-content) minmax(0, 1fr);
        gap: 6px 16px;
        margin: 0 0 12px;
      }
      dt {
        color: ${unsafeCSS(colors.textSecondary)};
      }
      dd {
        margin: 0;
        overflow-wrap: anywhere;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin: 12px 0;
      }
      label {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        margin: 8px 0;
        max-width: 72ch;
        cursor: pointer;
      }
      .export {
        padding: 12px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: 6px;
      }
      ul {
        max-height: 220px;
        margin: 8px 0;
        padding-left: 18px;
        overflow: auto;
        overflow-wrap: anywhere;
      }
    `,
  ];

  protected override willUpdate(changed: Map<PropertyKey, unknown>): void {
    if (!changed.has('project')) return;
    this.visit++;
    this.busy = '';
    this.error = '';
    this.exporting = false;
    this.archive = undefined;
  }

  /** Ask the gateway, then `finish` with the answer unless this shows another project or farm now. */
  private async act<T>(
    busy: typeof this.busy,
    ask: () => Promise<T>,
    finish: (answer: T) => unknown,
  ): Promise<void> {
    if (this.busy) return;
    const { visit } = this;
    const workspace = getResourceWorkspaceKey();
    const current = () =>
      this.isConnected && visit === this.visit && workspace === getResourceWorkspaceKey();
    this.busy = busy;
    this.error = '';
    try {
      const answer = await ask();
      if (current()) await finish(answer);
    } catch (error) {
      if (current()) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (current()) this.busy = '';
    }
  }

  private checkNow = () =>
    this.act(
      'check',
      () =>
        gateway.request<ProjectSourceStatusResult>(
          Methods.PROJECT_CHECK_UPDATES,
          { project: this.project },
          CHECK_TIMEOUT_MS,
        ),
      () => this.sources.reread(),
    );

  private save(preferences: PackPreferences) {
    return this.act(
      'save',
      () =>
        gateway.request<ProjectSourceStatusResult>(
          Methods.PROJECT_CHECK_UPDATES,
          { project: this.project, preferences },
          CHECK_TIMEOUT_MS,
        ),
      () => this.sources.reread(),
    );
  }

  private reviewUpdate = () => {
    const { project } = this;
    return this.act(
      'review',
      () =>
        gateway.request<ProjectOperation>(Methods.PROJECT_UPDATE, {
          step: 'plan',
          operationId: newOperationId(),
          project,
        }),
      ({ operationId }) =>
        navigateHash(`#import?${new URLSearchParams({ project, operation: operationId })}`),
    );
  };

  private build(event: SubmitEvent) {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const form = new FormData(event.currentTarget);
    this.archive = undefined;
    void this.act(
      'export',
      () =>
        gateway.request<ProjectExportResult>(
          Methods.PROJECT_EXPORT,
          {
            project: this.project,
            wholePack: form.has('wholePack'),
            includeLearnings: form.has('includeLearnings'),
          },
          EXPORT_TIMEOUT_MS,
        ),
      (archive) => {
        this.archive = archive;
      },
    );
  }

  private download({ name, contentBase64 }: ProjectExportResult) {
    const bytes = Uint8Array.from(atob(contentBase64), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    // The browser has started the download by the next task.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  override render() {
    const status = this.sources.projects?.find(({ project }) => project === this.project);
    if (!status)
      return this.sources.error
        ? html`<p class="error" role="alert">${this.sources.error}</p>`
        : nothing;
    return html`<section aria-labelledby="farm-source" data-testid="farm-source-settings">
      <h3 id="farm-source">Farm source</h3>
      ${status.kind === 'installed'
        ? this.renderInstalled(status)
        : html`<p>
            ${status.kind === 'source-bound'
              ? 'This project follows a declared source, which updates it by itself.'
              : 'This project was placed by hand, so its version is unknown. Import its pack and let the pack claim it to get updates.'}
          </p>`}
      <div class="actions">
        ${status.kind === 'unmanaged'
          ? html`<a class="btn" href="#import">Import or adopt</a>`
          : nothing}
        <button
          type="button"
          class="btn"
          aria-expanded=${String(this.exporting)}
          data-testid="farm-export"
          @click=${() => (this.exporting = !this.exporting)}
        >
          Export
        </button>
      </div>
      ${this.exporting ? this.renderExport(status) : nothing}
      ${this.error
        ? html`<p class="error" role="alert" data-testid="farm-source-error">${this.error}</p>`
        : nothing}
    </section>`;
  }

  private renderInstalled(status: ProjectSourceStatus) {
    const { origin, check, preferences, pack } = status;
    const git = !origin || origin.kind === 'git';
    const outdated = check?.state === 'update-available';
    const remote = check?.remoteShas['.'];
    return html`<dl>
        <dt>Pack</dt>
        <dd>${pack}</dd>
        <dt>Source</dt>
        <dd>${origin?.sourceUrl ?? (origin ? `a local ${origin.kind}` : 'not recorded')}</dd>
        ${git
          ? html`<dt>Follows</dt>
              <dd>${origin?.ref ?? 'the default branch'}</dd>`
          : nothing}
        <dt>Installed</dt>
        <dd data-testid="farm-installed-version">${versionText(status)}</dd>
        ${git
          ? html`<dt>Last check</dt>
              <dd data-testid="farm-last-check">${checkText(status)}</dd>`
          : nothing}
      </dl>
      ${outdated
        ? html`<p data-testid="farm-update-available">
            <span class="tag warn">Update available</span>
            ${remote ? html`<span class="muted">${shortSha(remote)}</span>` : nothing}
          </p>`
        : check?.state === 'current'
          ? html`<p><span class="tag ok" data-testid="farm-up-to-date">Up to date</span></p>`
          : nothing}
      ${git
        ? html`<div class="actions">
              <button
                type="button"
                class="btn"
                data-testid="farm-check-now"
                ?disabled=${Boolean(this.busy)}
                @click=${this.checkNow}
              >
                ${this.busy === 'check' ? 'Checking…' : 'Check now'}
              </button>
              <button
                type="button"
                class="btn ${outdated ? 'primary' : ''}"
                data-testid="farm-review-update"
                ?disabled=${Boolean(this.busy)}
                @click=${this.reviewUpdate}
              >
                ${this.busy === 'review' ? 'Opening…' : 'Review update'}
              </button>
            </div>
            ${this.renderSwitch({
              label: 'Check for updates automatically',
              hint: 'About every six hours. It only looks; you install an update yourself.',
              checked: checksPackUpdates(preferences),
              save: (autoCheckUpdates) => ({ autoCheckUpdates }),
              testId: 'farm-auto-check',
            })}`
        : html`<p class="muted">
            Installed from ${origin?.kind === 'archive' ? 'an archive' : 'a local copy'}, so there
            is nothing to check. <a href="#import">Import the newer version</a> instead.
          </p>`}
      ${status.autoUpdateHook
        ? this.renderSwitch({
            label: 'Let this pack update itself',
            hint: 'Runs the pack’s own hooks.auto_update script on a schedule while the farm is idle, without a review.',
            checked: allowsAutoUpdateHook(preferences),
            save: (allowAutoUpdateHook) => ({ allowAutoUpdateHook }),
            testId: 'farm-auto-update-hook',
          })
        : nothing}`;
  }

  private renderSwitch(field: {
    label: string;
    hint: string;
    checked: boolean;
    save: (checked: boolean) => PackPreferences;
    testId: string;
  }) {
    return html`<label>
      <input
        type="checkbox"
        role="switch"
        data-testid=${field.testId}
        .checked=${field.checked}
        ?disabled=${Boolean(this.busy)}
        @change=${async (event: Event) => {
          const input = event.currentTarget;
          if (!(input instanceof HTMLInputElement)) return;
          await this.save(field.save(input.checked));
          // A refused save leaves the stored choice, which did not change and renders nothing new.
          if (this.error) input.checked = field.checked;
        }}
      />
      <span>${field.label}<br /><span class="muted">${field.hint}</span></span>
    </label>`;
  }

  private renderExport(status: ProjectSourceStatus) {
    const { archive } = this;
    return html`<div class="export">
      <form @submit=${this.build}>
        <p>Builds an archive other people can import. It leaves out slots, ports and secrets.</p>
        ${status.kind === 'installed'
          ? html`<label
              ><input type="checkbox" name="wholePack" /><span
                >Every project of pack ${status.pack}, with its hooks</span
              ></label
            >`
          : nothing}
        <label
          ><input type="checkbox" name="includeLearnings" /><span
            >Include the learnings notes</span
          ></label
        >
        <button class="btn" data-testid="farm-export-build" ?disabled=${Boolean(this.busy)}>
          ${this.busy === 'export' ? 'Building…' : 'Build archive'}
        </button>
      </form>
      ${archive
        ? html`<div data-testid="farm-export-result">
            <p>
              Read the list before you share it. The scan finds known secret formats, not internal
              names or plain passwords.
            </p>
            <ul tabindex="0" aria-label="Files in the archive">
              ${archive.files.map((file) => html`<li>${file}</li>`)}
            </ul>
            ${archive.notes.map((note) => html`<p class="muted">${note}</p>`)}
            <button
              type="button"
              class="btn primary"
              data-testid="farm-export-download"
              @click=${() => this.download(archive)}
            >
              Download ${archive.name}
            </button>
          </div>`
        : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'farm-source-settings': FarmSourceSettings;
  }
}
