import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { WorkGraphCreateResult } from '@farmslot/protocol';
import { buildPlanDraftPrompt, Methods, PLAN_DESCRIPTION_MAX_LENGTH } from '@farmslot/protocol';

import '../shared/voice-field.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { FEATURE_FLAGS_CHANGED, getFeatureFlags } from '../../utils/feature-flags.js';
import {
  dispatchCopilotPromptRequest,
  sanitizeCopilotPromptText,
} from '../chat/copilot-handoff-prompts.js';
import { newPlanId } from '../work-graph/work-graph-mutations.js';

export interface PlanCreatedDetail {
  graphId: string;
}

/**
 * "Describe a plan to Co-Pilot" bar. Submitting opens Co-Pilot with a board-creation request;
 * "+ Blank plan" creates an empty draft and reports it through `plan-created`.
 */
@customElement('plan-prompt-bar')
export class PlanPromptBar extends LitElement {
  @property({ attribute: false }) projects: readonly string[] = [];
  /** Project already chosen by the page filters. */
  @property({ type: String }) preferredProject = '';
  /** Plans have been read and the gateway accepts changes. */
  @property({ type: Boolean }) ready = false;

  @state() private _text = '';
  @state() private _project = '';
  @state() private _busy = false;
  @state() private _error = '';
  @state() private _copilotEnabled = getFeatureFlags().copilot;

  private readonly _onFlags = () => {
    this._copilotEnabled = getFeatureFlags().copilot;
  };

  static styles = css`
    :host {
      display: block;
      min-width: 0;
    }
    form {
      display: grid;
      gap: ${unsafeCSS(spacing.sm)};
      padding: ${unsafeCSS(spacing.md)};
      border: 1px solid ${unsafeCSS(colors.accent)}66;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
    }
    label {
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 800;
    }
    textarea,
    select,
    button {
      box-sizing: border-box;
      border: 1px solid ${unsafeCSS(colors.textMuted)}38;
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    textarea {
      width: 100%;
      min-height: 64px;
      padding: ${unsafeCSS(spacing.sm)};
      line-height: 1.45;
      resize: vertical;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
    }
    select,
    button {
      max-width: 100%;
      padding: 7px 12px;
      font-weight: 700;
    }
    button {
      cursor: pointer;
    }
    button.primary {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.bgBase)};
    }
    button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    :is(textarea, select, button):focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accent)};
      outline-offset: 1px;
    }
    .hint {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 11px;
    }
    .error {
      color: ${unsafeCSS(colors.statusFail)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this._onFlags();
    window.addEventListener(FEATURE_FLAGS_CHANGED, this._onFlags);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener(FEATURE_FLAGS_CHANGED, this._onFlags);
  }

  focusInput(): void {
    this.renderRoot.querySelector('textarea')?.focus();
  }

  /** The chosen project, else the page filter, else the only project there is. */
  private get _selectedProject(): string {
    const known = (project: string) => (this.projects.includes(project) ? project : '');
    return (
      known(this._project) ||
      known(this.preferredProject) ||
      (this.projects.length === 1 ? this.projects[0]! : '')
    );
  }

  private _submit(event: Event): void {
    event.preventDefault();
    const description = sanitizeCopilotPromptText(this._text);
    if (!description || !this._copilotEnabled || !this.ready) return;
    dispatchCopilotPromptRequest(this, {
      prompt: buildPlanDraftPrompt({ description, project: this._selectedProject }),
      submit: true,
      intent: 'general',
      sourceSurface: 'plan',
      contextOverride: { affordances: ['plan-board-draft'] },
    });
  }

  private async _createBlank(): Promise<void> {
    const project = this._selectedProject;
    if (!project || this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const { graph } = await gateway.request<WorkGraphCreateResult>(Methods.WORK_GRAPH_CREATE, {
        id: newPlanId('blank-plan'),
        project,
        title: 'Untitled plan',
      });
      this.dispatchEvent(
        new CustomEvent<PlanCreatedDetail>('plan-created', { detail: { graphId: graph.graph.id } }),
      );
    } catch (error) {
      this._error = error instanceof Error ? error.message : String(error);
    } finally {
      this._busy = false;
    }
  }

  private _hint(project: string): string {
    if (!this.ready) return 'Waiting for the gateway before a plan can be created.';
    if (!this._copilotEnabled)
      return 'Co-Pilot is turned off in settings. Start from a blank plan.';
    if (!project && this.projects.length) return 'Choose a project to start a blank plan.';
    return 'Co-Pilot builds a draft board. Nothing runs until you start the plan.';
  }

  render() {
    const project = this._selectedProject;
    return html`
      <form data-testid="plan-prompt-bar" @submit=${this._submit}>
        <label for="plan-description">Describe a plan to Co-Pilot</label>
        <voice-field .subject=${'plan'}>
          <textarea
            id="plan-description"
            data-testid="plan-prompt-input"
            maxlength=${PLAN_DESCRIPTION_MAX_LENGTH}
            placeholder="What do you want to ship? List the tasks and what has to happen first."
            .value=${this._text}
            @input=${(event: InputEvent) => {
              this._text = (event.target as HTMLTextAreaElement).value;
            }}
          ></textarea>
        </voice-field>
        <div class="row">
          ${this.projects.length
            ? html`<select
                aria-label="Project for the new plan"
                data-testid="plan-prompt-project"
                @change=${(event: Event) => {
                  this._project = (event.target as HTMLSelectElement).value;
                }}
              >
                <option value="" ?selected=${!project}>Choose project</option>
                ${this.projects.map(
                  (name) =>
                    html`<option value=${name} ?selected=${name === project}>${name}</option>`,
                )}
              </select>`
            : nothing}
          <button
            type="submit"
            class="primary"
            data-testid="plan-prompt-submit"
            ?disabled=${!this.ready || !this._copilotEnabled || !this._text.trim()}
          >
            Draft with Co-Pilot
          </button>
          <button
            type="button"
            data-testid="plan-blank-create"
            ?disabled=${!this.ready || !project || this._busy}
            @click=${() => void this._createBlank()}
          >
            ${this._busy ? 'Creating...' : '+ Blank plan'}
          </button>
        </div>
        <div class="hint">${this._hint(project)}</div>
        ${this._error
          ? html`<div class="error" role="alert" data-testid="plan-prompt-error">
              ${this._error}
            </div>`
          : nothing}
      </form>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'plan-prompt-bar': PlanPromptBar;
  }
}
