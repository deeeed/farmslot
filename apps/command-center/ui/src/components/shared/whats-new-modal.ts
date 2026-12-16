import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { COMMAND_CENTER_APP_VERSION, COMMAND_CENTER_BUILD_SHA } from '../../build-info.js';
import releaseNotesJson from '../../generated/release-notes.json';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { readWhatsNewSeenBuild } from '../app-shell/modals-controller.js';

declare const __FARMSLOT_UI_COMMITS__: Array<[string, string]>;

export interface ReleaseNotesPayload {
  version: string;
  date: string | null;
  items: string[];
}

const releaseNotesSource = releaseNotesJson as ReleaseNotesPayload;

/** Static semver notes; lazy so the cold-start bundle never carries the changelog text. */
export const COMMAND_CENTER_RELEASE_NOTES: ReleaseNotesPayload = {
  version: releaseNotesSource.version ?? COMMAND_CENTER_APP_VERSION,
  date: releaseNotesSource.date ?? null,
  items: Array.isArray(releaseNotesSource.items)
    ? releaseNotesSource.items.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : [],
};

export type UiUpdateDelta =
  | { status: 'none' }
  | { status: 'commits'; from: string; to: string; commits: Array<[string, string]> }
  | { status: 'unavailable'; from: string; to: string };

/** Commits in `from..to` from the newest-first UI commit list bundled with the `to` build. */
export function computeUiUpdateDelta(
  commits: ReadonlyArray<[string, string]>,
  from: string,
  to: string,
): UiUpdateDelta {
  if (!from || !to || from === to) return { status: 'none' };
  const end = commits.findIndex(([sha]) => sha === from);
  if (end < 0 || commits[0]?.[0] !== to) return { status: 'unavailable', from, to };
  return { status: 'commits', from, to, commits: commits.slice(0, end) };
}

@customElement('whats-new-modal')
export class WhatsNewModal extends LitElement {
  @property({ attribute: false }) notes: ReleaseNotesPayload = COMMAND_CENTER_RELEASE_NOTES;
  // Read at mount: the seen build only advances when this modal is dismissed.
  @property({ attribute: false }) delta: UiUpdateDelta = computeUiUpdateDelta(
    typeof __FARMSLOT_UI_COMMITS__ !== 'undefined' ? __FARMSLOT_UI_COMMITS__ : [],
    readWhatsNewSeenBuild(),
    COMMAND_CENTER_BUILD_SHA,
  );
  @property({ type: Boolean }) open = false;

  static styles = css`
    :host {
      display: contents;
    }
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 1200;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: ${unsafeCSS(spacing.xl)};
      background: rgba(0, 0, 0, 0.55);
    }
    .panel {
      width: min(520px, 100%);
      max-height: min(70vh, 640px);
      overflow: auto;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.lg)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
    }
    .head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.lg)};
      padding: ${unsafeCSS(spacing.xl)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .kicker {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    h2 {
      margin: ${unsafeCSS(spacing.sm)} 0 0;
      font-size: 1.2rem;
      font-weight: 600;
    }
    .body {
      padding: ${unsafeCSS(spacing.xl)};
    }
    ul {
      margin: 0;
      padding-left: 1.1rem;
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
    }
    li {
      line-height: 1.45;
    }
    .actions {
      display: flex;
      justify-content: flex-end;
      gap: ${unsafeCSS(spacing.md)};
      padding: 0 ${unsafeCSS(spacing.xl)} ${unsafeCSS(spacing.xl)};
    }
    button {
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      padding: 6px 12px;
      cursor: pointer;
    }
    .range,
    .muted,
    summary {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
    }
    .delta {
      margin-bottom: ${unsafeCSS(spacing.lg)};
    }
    summary {
      cursor: pointer;
      margin-bottom: ${unsafeCSS(spacing.md)};
    }
    button.primary {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.bgBase)};
    }
  `;

  private dismiss() {
    this.dispatchEvent(new CustomEvent('dismiss', { bubbles: true, composed: true }));
  }

  private renderDelta(delta: Exclude<UiUpdateDelta, { status: 'none' }>) {
    return html`<section class="delta" data-testid="whats-new-delta">
      <p class="range">${delta.from}..${delta.to}</p>
      ${delta.status === 'commits'
        ? html`<ul>
            ${delta.commits.map(
              ([sha, subject]) => html`<li><code>${sha.slice(0, 7)}</code> ${subject}</li>`,
            )}
          </ul>`
        : html`<p class="muted">Commit history between these builds is not in this bundle.</p>`}
    </section>`;
  }

  render() {
    const { notes, delta } = this;
    if (!this.open || (delta.status === 'none' && !notes.items.length)) return nothing;
    const title = `Command Center v${notes.version}${notes.date ? ` · ${notes.date}` : ''}`;
    const items = html`<ul>
      ${notes.items.map((item) => html`<li>${item}</li>`)}
    </ul>`;
    return html`
      <div class="backdrop" @click=${() => this.dismiss()}>
        <section class="panel" @click=${(event: Event) => event.stopPropagation()}>
          <div class="head">
            <div>
              <div class="kicker">What's new</div>
              <h2>${delta.status === 'none' ? title : 'What changed in this UI update'}</h2>
            </div>
          </div>
          <div class="body">
            ${delta.status === 'none'
              ? items
              : html`${this.renderDelta(delta)}
                ${notes.items.length
                  ? html`<details data-testid="whats-new-release-notes">
                      <summary>Release notes: ${title}</summary>
                      ${items}
                    </details>`
                  : nothing}`}
          </div>
          <div class="actions">
            <button class="primary" @click=${() => this.dismiss()}>Got it</button>
          </div>
        </section>
      </div>
    `;
  }
}
