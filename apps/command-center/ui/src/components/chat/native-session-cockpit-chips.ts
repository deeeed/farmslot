import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { type NativeSessionInfo, nativeSessionSkillNames } from '@farmslot/protocol';

let drawerModule: Promise<unknown> | undefined;
let pickerModule: Promise<unknown> | undefined;
/** Both panels load on first open, never at cold start. */
const loadLivePlanDrawer = () => (drawerModule ??= import('./native-live-plan-drawer.js'));
const loadSkillsPicker = () => (pickerModule ??= import('./native-skills-picker.js'));

/** The drawer anchors to the chat view, so the view must be its containing block. */
export const nativeSessionCockpitHostStyles = css`
  :host {
    position: relative;
  }
`;

/**
 * Header chips for the Live Plan drawer and the ad-hoc Skills picker. Open state is local to
 * the view on purpose: it is not a registered view-link parameter.
 */
@customElement('native-session-cockpit-chips')
export class NativeSessionCockpitChips extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;

  @state() private planOpen = false;
  @state() private skillsOpen = false;
  @state() private planReady = false;
  @state() private skillsReady = false;

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const previous = changed.get('session');
    if (changed.has('session') && previous?.id !== this.session?.id) this.skillsOpen = false;
  }

  private async togglePlan(): Promise<void> {
    this.planOpen = !this.planOpen;
    if (this.planOpen && !this.planReady) {
      await loadLivePlanDrawer();
      this.planReady = true;
    }
  }

  private async toggleSkills(): Promise<void> {
    this.skillsOpen = !this.skillsOpen;
    if (this.skillsOpen && !this.skillsReady) {
      await loadSkillsPicker();
      this.skillsReady = true;
    }
  }

  override render() {
    const session = this.session;
    if (!session) return nothing;
    const skills = nativeSessionSkillNames(session);
    return html`<button
        type="button"
        data-testid="native-live-plan-toggle"
        aria-pressed=${this.planOpen ? 'true' : 'false'}
        title="Toggle the Live Plan drawer for this session"
        @click=${() => void this.togglePlan()}
      >
        Live Plan
      </button>
      ${skills.length
        ? html`<span style="position:relative;display:inline-flex"
            ><button
              type="button"
              data-testid="native-skills-chip"
              aria-pressed=${this.skillsOpen ? 'true' : 'false'}
              title="Load installed skills for the next turn or the rest of the session"
              @click=${() => void this.toggleSkills()}
            >
              Skills (${skills.length})</button
            >${this.skillsOpen && this.skillsReady
              ? html`<native-skills-picker
                  .skills=${skills}
                  @native-skills-apply=${() => {
                    this.skillsOpen = false;
                  }}
                ></native-skills-picker>`
              : nothing}</span
          >`
        : nothing}
      ${this.planOpen && this.planReady
        ? html`<native-live-plan-drawer
            .sessionId=${session.id}
            @close=${() => {
              this.planOpen = false;
            }}
          ></native-live-plan-drawer>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-session-cockpit-chips': NativeSessionCockpitChips;
  }
}
