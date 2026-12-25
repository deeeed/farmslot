import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  LIVE_PLAN_PANEL_FIELD,
  type LivePlanChatCard,
  type NativeSessionInfo,
  nativeSessionSkills,
} from '@farmslot/protocol';

import type { UiToolbarControls } from '../../utils/ui-preferences-storage.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';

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
 * Header chips for the Live Plan drawer and the ad-hoc Skills picker. The drawer's open state is
 * the `livePlan` view field, restored before first paint so reload, Back/Forward and shared
 * links keep it open; the picker stays transient.
 */
@customElement('native-session-cockpit-chips')
export class NativeSessionCockpitChips extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;
  @property({ attribute: false }) chatCards: readonly LivePlanChatCard[] = [];

  @state() private planOpen = false;
  @state() private skillsOpen = false;
  @state() private planReady = false;
  @state() private skillsReady = false;
  /** Interface & Toolbar visibility; an open panel keeps its chip so it can be closed. */
  @property({ attribute: false }) toolbar?: Pick<UiToolbarControls, 'livePlan' | 'skills'>;
  private readonly viewState = new ViewStateBindings(this, [
    viewBinding(
      LIVE_PLAN_PANEL_FIELD,
      () => (this.planOpen ? 'open' : 'closed'),
      (value) => {
        this.planOpen = value === 'open';
      },
    ),
  ]);

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const previous = changed.get('session');
    if (changed.has('session') && previous?.id !== this.session?.id) this.skillsOpen = false;
    // A restored `livePlan=open` loads the drawer chunk like a click does.
    if (this.planOpen && !this.planReady) void this.loadPlan();
  }

  private async loadPlan(): Promise<void> {
    await loadLivePlanDrawer();
    this.planReady = true;
  }

  private togglePlan(): void {
    this.planOpen = !this.planOpen;
  }

  /** Opens the lazy searchable Skills browser modal (also used by ✦ Quick Actions / ⌘K). */
  public async openSkills(): Promise<void> {
    if (!nativeSessionSkills(this.session).length) return;
    this.skillsOpen = true;
    if (!this.skillsReady) {
      await loadSkillsPicker();
      this.skillsReady = true;
    }
  }

  private async toggleSkills(): Promise<void> {
    if (this.skillsOpen) {
      this.skillsOpen = false;
      return;
    }
    await this.openSkills();
  }

  override render() {
    const session = this.session;
    if (!session) return nothing;
    const skills = nativeSessionSkills(session);
    const showPlan = this.toolbar?.livePlan !== false || this.planOpen;
    const showSkills = this.toolbar?.skills !== false || this.skillsOpen;
    return html`${showPlan
      ? html`<button
          type="button"
          data-testid="native-live-plan-toggle"
          aria-pressed=${this.planOpen ? 'true' : 'false'}
          title="Toggle the Live Plan drawer for this session"
          @click=${() => this.togglePlan()}
        >
          Live Plan
        </button>`
      : nothing}
    ${skills.length && showSkills
      ? html`<span style="position:relative;display:inline-flex"
          ><button
            type="button"
            data-testid="native-skills-chip"
            aria-pressed=${this.skillsOpen ? 'true' : 'false'}
            title="Browse, run, or load installed skills for this session"
            @click=${() => void this.toggleSkills()}
          >
            Skills (${skills.length})</button
          >${this.skillsOpen && this.skillsReady
            ? html`<native-skills-picker
                .skills=${skills}
                @native-skills-apply=${() => {
                  this.skillsOpen = false;
                }}
                @native-skills-close=${() => {
                  this.skillsOpen = false;
                }}
              ></native-skills-picker>`
            : nothing}</span
        >`
      : nothing}
    ${this.planOpen && this.planReady
      ? html`<native-live-plan-drawer
          .sessionId=${session.id}
          .chatCards=${this.chatCards}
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
