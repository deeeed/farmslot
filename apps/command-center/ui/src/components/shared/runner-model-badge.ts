import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';

import {
  type RunnerModelBadgeInput,
  runnerModelBadgePresentation,
} from './runner-model-badge-model.js';

/** One runner/model badge shared by Sessions, panes, chat, Runs, Fleet and Dispatch. */
@customElement('runner-model-badge')
export class RunnerModelBadge extends LitElement {
  @property() runner = '';
  @property() model = '';
  @property() effort = '';
  @property({ type: Boolean, reflect: true }) idle = false;

  static styles = css`
    :host {
      display: inline-flex;
      min-width: 0;
      max-width: 100%;
      vertical-align: middle;
    }
    :host([idle]) {
      opacity: 0.55;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
      border: 1px solid color-mix(in srgb, var(--runner-color) 55%, transparent);
      border-radius: 4px;
      background: color-mix(in srgb, var(--runner-color) 12%, transparent);
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 10px;
      line-height: 16px;
      white-space: nowrap;
    }
    .runner {
      padding: 0 5px;
      background: color-mix(in srgb, var(--runner-color) 26%, transparent);
      color: var(--runner-color);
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
      padding: 0 5px 0 0;
      color: ${unsafeCSS(colors.textSecondary)};
      flex-shrink: 0;
    }
  `;

  render() {
    const badge = runnerModelBadgePresentation(this);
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

/** Badge for a runner/model pair, or a plain placeholder when neither is known. */
export function renderRunnerModelBadge(input: RunnerModelBadgeInput, empty = '-') {
  if (!runnerModelBadgePresentation(input)) return empty;
  return html`<runner-model-badge
    .runner=${input.runner ?? ''}
    .model=${input.model ?? ''}
    .effort=${input.effort ?? ''}
    ?idle=${Boolean(input.idle)}
  ></runner-model-badge>`;
}

declare global {
  interface HTMLElementTagNameMap {
    'runner-model-badge': RunnerModelBadge;
  }
}
