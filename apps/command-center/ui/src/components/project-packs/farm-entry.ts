import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement } from 'lit/decorators.js';

import { colors } from '../../styles/theme-tokens.js';
import { frontDoorStyles } from '../front-door/front-door-styles.js';

import { farmUpdates } from './project-packs-model.js';
import { ProjectSources } from './project-sources.js';

/** The way into an empty farm. Takes no space once there is a project. */
@customElement('farm-import-card')
export class FarmImportCard extends LitElement {
  private readonly sources = new ProjectSources(this);

  static styles = [
    frontDoorStyles,
    css`
      /* No box of its own, so it leaves no gap while it shows nothing. */
      :host {
        display: contents;
      }
      section {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 12px 24px;
        margin: var(--farm-import-card-margin, 0 0 16px);
        padding: 16px;
        border: 1px solid ${unsafeCSS(colors.accent)};
        border-radius: 10px;
      }
      h2 {
        margin: 0 0 4px;
        font-size: 1rem;
      }
      p {
        margin: 0;
        max-width: 60ch;
      }
    `,
  ];

  override render() {
    if (this.sources.projects?.length !== 0) return nothing;
    return html`<section data-testid="farm-import-card" aria-labelledby="farm-import-title">
      <div>
        <h2 id="farm-import-title">This farm has no projects yet</h2>
        <p>
          Import a project pack from Git or an archive. You see its files and scripts before
          anything is installed.
        </p>
      </div>
      <a class="btn primary" href="#import">Import a farm</a>
    </section>`;
  }
}

/** Shown only while an installed pack has a newer version. */
@customElement('farm-update-badge')
export class FarmUpdateBadge extends LitElement {
  private readonly sources = new ProjectSources(this);

  static styles = [
    frontDoorStyles,
    css`
      :host {
        display: contents;
      }
    `,
  ];

  override render() {
    const updates = farmUpdates(this.sources.projects ?? []);
    const [first] = updates;
    if (!first) return nothing;
    const count = updates.length > 1 ? ` (${updates.length})` : '';
    return html`<a
      class="tag warn"
      data-testid="farm-update-badge"
      href=${`#import?${new URLSearchParams({ project: first.project })}`}
      title=${`A newer version is available for ${updates.map(({ pack }) => pack).join(', ')}`}
      >Farm update${count}</a
    >`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'farm-import-card': FarmImportCard;
    'farm-update-badge': FarmUpdateBadge;
  }
}
