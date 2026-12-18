import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors } from '../../styles/theme-tokens.js';

import {
  NATIVE_SKILLS_APPLY_EVENT,
  type NativeSkillsApplyDetail,
} from './native-skills-picker-model.js';

const PICKER_STYLE = html`<style>
  .skills-picker {
    position: absolute;
    right: 8px;
    top: 100%;
    z-index: 30;
    display: grid;
    gap: 6px;
    width: min(320px, 90vw);
    max-height: 50vh;
    padding: 8px;
    border: 1px solid #262640;
    border-radius: 8px;
    background: ${colors.bgSurface};
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
    font-size: 11px;
  }
  .skills-picker ul {
    margin: 0;
    padding: 0;
    list-style: none;
    overflow-y: auto;
    display: grid;
    gap: 2px;
  }
  .skills-picker li label {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
  }
  .skills-picker .skills-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .skills-picker .skills-muted {
    color: ${colors.textMuted};
  }
</style>`;

/**
 * Lazy ad-hoc skills picker. It never edits the composer itself: it emits
 * `native-skills-apply` and the chat view routes the choice through its composer APIs.
 */
@customElement('native-skills-picker')
export class NativeSkillsPicker extends LitElement {
  @property({ attribute: false }) skills: string[] = [];

  @state() private selected = new Set<string>();
  @state() private filter = '';

  protected override createRenderRoot() {
    return this;
  }

  private toggle(name: string): void {
    const next = new Set(this.selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    this.selected = next;
  }

  private apply(mode: NativeSkillsApplyDetail['mode']): void {
    const names = this.skills.filter((name) => this.selected.has(name));
    if (!names.length) return;
    this.dispatchEvent(
      new CustomEvent<NativeSkillsApplyDetail>(NATIVE_SKILLS_APPLY_EVENT, {
        detail: { names, mode },
        bubbles: true,
        composed: true,
      }),
    );
    this.selected = new Set();
  }

  override render() {
    const query = this.filter.trim().toLowerCase();
    const visible = query
      ? this.skills.filter((name) => name.toLowerCase().includes(query))
      : this.skills;
    const none = this.selected.size === 0;
    return html`${PICKER_STYLE}
      <div
        class="skills-picker"
        role="dialog"
        aria-label="Skills"
        data-testid="native-skills-picker"
      >
        <input
          type="search"
          placeholder="Filter skills"
          aria-label="Filter skills"
          data-testid="native-skills-filter"
          .value=${this.filter}
          @input=${(event: Event) => {
            this.filter = event.target instanceof HTMLInputElement ? event.target.value : '';
          }}
        />
        <ul>
          ${visible.map(
            (name) =>
              html`<li>
                <label
                  ><input
                    type="checkbox"
                    data-testid=${`native-skill-option-${name}`}
                    .checked=${this.selected.has(name)}
                    @change=${() => this.toggle(name)}
                  />/${name}</label
                >
              </li>`,
          )}
        </ul>
        ${visible.length ? nothing : html`<span class="skills-muted">No matching skills.</span>`}
        <div class="skills-actions">
          <button
            type="button"
            data-testid="native-skills-load-turn"
            title="Insert the skill tokens into the composer draft for the next message"
            ?disabled=${none}
            @click=${() => this.apply('turn')}
          >
            Load for next turn
          </button>
          <button
            type="button"
            data-testid="native-skills-attach-session"
            title="Send one message asking the agent to keep these skills for the session"
            ?disabled=${none}
            @click=${() => this.apply('session')}
          >
            Attach for session
          </button>
        </div>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-skills-picker': NativeSkillsPicker;
  }
}
