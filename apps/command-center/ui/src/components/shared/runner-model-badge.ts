import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';

import { runnerModelBadgePresentation } from './runner-model-badge-model.js';

/** One runner/model badge shared by Sessions, panes, chat, Runs, Fleet and Dispatch. */
@customElement('runner-model-badge')
export class RunnerModelBadge extends LitElement {
  @property() runner = '';
  @property() model = '';
  @property() effort = '';
  /** Set when the screen shows effort; a blank effort then reads `default`. */
  @property({ type: Boolean, attribute: 'with-effort' }) withEffort = false;
  @property({ type: Boolean, attribute: 'hide-default-effort' }) hideDefaultEffort = false;
  @property({ type: Boolean, reflect: true }) idle = false;

  static styles = css`
    :host {
      display: inline-flex;
      min-width: 0;
      max-width: 100%;
      vertical-align: middle;
    }
    /* Solid, so the text keeps 4.5:1 on any row, selection or theme behind the badge. */
    .badge {
      --badge-fill: color-mix(in srgb, var(--runner-color) 12%, ${unsafeCSS(colors.bgSurface)});
      display: inline-flex;
      align-items: center;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
      border: 1px solid color-mix(in srgb, var(--runner-color) 55%, transparent);
      border-radius: 4px;
      background: var(--badge-fill);
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 10px;
      line-height: 16px;
      white-space: nowrap;
    }
    .runner {
      padding: 0 5px;
      background: color-mix(in srgb, var(--runner-color) 26%, var(--badge-fill));
      color: color-mix(in srgb, var(--runner-color) 50%, ${unsafeCSS(colors.textPrimary)});
      font-weight: 700;
      text-transform: lowercase;
      flex-shrink: 0;
    }
    .model {
      padding: 0 5px;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .effort {
      padding: 0 5px;
      border-left: 1px solid color-mix(in srgb, var(--runner-color) 28%, transparent);
      color: ${unsafeCSS(colors.textSecondary)};
      flex-shrink: 0;
    }
    /* Not running now: recedes through its fill and a dashed border, so its text stays readable. */
    :host([idle]) .badge {
      border-style: dashed;
      background: ${unsafeCSS(colors.bgSurface)};
    }
    :host([idle]) .runner {
      background: transparent;
    }
  `;

  render() {
    const badge = runnerModelBadgePresentation({
      runner: this.runner,
      model: this.model,
      effort: this.withEffort ? this.effort : undefined,
      idle: this.idle,
      hideDefaultEffort: this.hideDefaultEffort,
    });
    if (!badge) return nothing;
    return html`<span
      class="badge"
      part="badge"
      data-runner=${badge.runner}
      style=${`--runner-color:${badge.color}`}
      title=${badge.title}
      ><span class="runner">${badge.runner}</span>${badge.model
        ? html`<span class="model">${badge.model}</span>`
        : nothing}${badge.effort
        ? html`<span class="effort">${badge.effort}</span>`
        : nothing}</span
    >`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'runner-model-badge': RunnerModelBadge;
  }
}
