import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  filterNativeSessionSkills,
  type NativeSessionSkillDescriptor,
  type NativeSkillSource,
  normalizeSkillPickerInput,
  skillSourceLabel,
} from '@farmslot/protocol';

import {
  availableSkillSources,
  NATIVE_SKILLS_APPLY_EVENT,
  NATIVE_SKILLS_CLOSE_EVENT,
  type NativeSkillsApplyDetail,
} from './native-skills-picker-model.js';
import { NATIVE_SKILLS_PICKER_STYLE } from './native-skills-picker-styles.js';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

function deepActiveElement(): HTMLElement | null {
  let current: Element | null = document.activeElement;
  while (current?.shadowRoot?.activeElement) current = current.shadowRoot.activeElement;
  return current instanceof HTMLElement ? current : null;
}

function hasOtherForegroundDialog(ownDialog: HTMLElement): boolean {
  const active = deepActiveElement();
  const activeDialog = active?.closest('[role="dialog"], [aria-modal="true"]');
  if (activeDialog && activeDialog !== ownDialog) return true;
  const walk = (root: Document | ShadowRoot): boolean => {
    for (const candidate of root.querySelectorAll<HTMLElement>('[aria-modal="true"]')) {
      if (candidate !== ownDialog && candidate.offsetParent !== null) return true;
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot && walk(el.shadowRoot)) return true;
    }
    return false;
  };
  return walk(document);
}

/**
 * Lazy searchable Skills browser modal. Never mutates the composer directly: it emits
 * `native-skills-apply` (`run`, `turn`, or `session`) and `native-skills-close`.
 */
@customElement('native-skills-picker')
export class NativeSkillsPicker extends LitElement {
  @property({ attribute: false }) skills: ReadonlyArray<string | NativeSessionSkillDescriptor> = [];

  @state() private selected = new Set<string>();
  @state() private filter = '';
  @state() private sourceFilter: NativeSkillSource | 'all' = 'all';
  @state() private expandedArgsFor = '';
  @state() private argsBySkill = new Map<string, string>();
  private previousFocus: HTMLElement | null = null;
  private restoreFocusOnClose = true;

  private readonly onWindowKeyDown = (event: KeyboardEvent) => {
    const dialog = this.querySelector<HTMLElement>('[data-testid="native-skills-picker"]');
    if (!dialog || hasOtherForegroundDialog(dialog)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.key === 'Tab') this.trapTabKey(event);
  };

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.previousFocus = deepActiveElement();
    this.restoreFocusOnClose = true;
    window.addEventListener('keydown', this.onWindowKeyDown, true);
  }

  override disconnectedCallback(): void {
    window.removeEventListener('keydown', this.onWindowKeyDown, true);
    if (this.restoreFocusOnClose && this.previousFocus?.isConnected) {
      this.previousFocus.focus();
    }
    this.previousFocus = null;
    super.disconnectedCallback();
  }

  protected override firstUpdated(): void {
    this.querySelector<HTMLInputElement>('[data-testid="native-skills-filter"]')?.focus();
  }

  private trapTabKey(event: KeyboardEvent): void {
    const dialog = this.querySelector<HTMLElement>('[data-testid="native-skills-picker"]');
    if (!dialog) return;
    const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
      (el) => el.offsetParent !== null,
    );
    if (!focusables.length) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = deepActiveElement();
    if (!active || !dialog.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  private close(): void {
    this.dispatchEvent(
      new CustomEvent(NATIVE_SKILLS_CLOSE_EVENT, {
        bubbles: true,
        composed: true,
      }),
    );
  }

  private toggle(name: string): void {
    const next = new Set(this.selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    this.selected = next;
  }

  private toggleArgs(name: string): void {
    this.expandedArgsFor = this.expandedArgsFor === name ? '' : name;
    if (this.expandedArgsFor === name) {
      void this.updateComplete.then(() => {
        this.querySelector<HTMLInputElement>(
          `[data-testid="native-skill-args-input-${name}"]`,
        )?.focus();
      });
    }
  }

  private setSkillArgs(name: string, value: string): void {
    const next = new Map(this.argsBySkill);
    next.set(name, value);
    this.argsBySkill = next;
  }

  private dispatchApply(detail: NativeSkillsApplyDetail): void {
    // Apply routes focus to the composer on turn/prefill or submits directly; don't yank focus back.
    this.restoreFocusOnClose = false;
    this.dispatchEvent(
      new CustomEvent<NativeSkillsApplyDetail>(NATIVE_SKILLS_APPLY_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    this.selected = new Set();
  }

  private applyLoad(
    normalized: readonly NativeSessionSkillDescriptor[],
    mode: 'turn' | 'session',
  ): void {
    const names = normalized.filter((skill) => this.selected.has(skill.name)).map((s) => s.name);
    if (!names.length) return;
    this.dispatchApply({ names, mode });
  }

  private runSkill(name: string, prefill: boolean): void {
    const args = this.argsBySkill.get(name)?.trim() || undefined;
    this.dispatchApply({
      names: [name],
      mode: 'run',
      ...(args ? { args } : {}),
      ...(prefill ? { prefill: true } : {}),
    });
  }

  private renderSkillRow(skill: NativeSessionSkillDescriptor) {
    const checked = this.selected.has(skill.name);
    const argsOpen = this.expandedArgsFor === skill.name;
    const argsValue = this.argsBySkill.get(skill.name) ?? '';
    return html`<li
      class=${checked ? 'skill-row skill-row--selected' : 'skill-row'}
      data-testid=${`native-skill-row-${skill.name}`}
    >
      <div class="skill-row-top">
        <label class="skill-identity">
          <input
            type="checkbox"
            data-testid=${`native-skill-option-${skill.name}`}
            .checked=${checked}
            @change=${() => this.toggle(skill.name)}
          />
          <span class="skill-name">/${skill.name}</span>
          <span
            class=${`skill-source-badge skill-source-badge--${skill.source}`}
            data-testid=${`native-skill-source-${skill.name}`}
            >${skillSourceLabel(skill.source)}</span
          >
          ${skill.argumentHint
            ? html`<code class="skill-arg-hint">${skill.argumentHint}</code>`
            : nothing}
        </label>
        <div class="skill-row-actions">
          <button
            type="button"
            class="skill-row-btn"
            aria-expanded=${argsOpen ? 'true' : 'false'}
            data-testid=${`native-skill-args-toggle-${skill.name}`}
            title="Add optional arguments or prefill the composer"
            @click=${() => this.toggleArgs(skill.name)}
          >
            ${argsOpen ? 'Hide args' : 'Args'}
          </button>
          <button
            type="button"
            class="skill-row-btn skill-row-btn--primary"
            data-testid=${`native-skill-run-${skill.name}`}
            title="Run this skill now in the active session (prefills composer if busy)"
            @click=${() => this.runSkill(skill.name, false)}
          >
            Run now
          </button>
        </div>
      </div>
      <p
        class=${skill.description ? 'skill-description' : 'skill-description skills-muted'}
        data-testid=${`native-skill-desc-${skill.name}`}
      >
        ${skill.description ?? 'No description provided.'}
      </p>
      ${argsOpen
        ? html`<div class="skill-args-bar">
            <input
              type="text"
              class="skill-args-input"
              data-testid=${`native-skill-args-input-${skill.name}`}
              aria-label=${`Arguments for ${skill.name}`}
              placeholder=${skill.argumentHint ?? 'Optional arguments...'}
              .value=${argsValue}
              @input=${(event: Event) => {
                this.setSkillArgs(
                  skill.name,
                  event.target instanceof HTMLInputElement ? event.target.value : '',
                );
              }}
              @keydown=${(event: KeyboardEvent) => {
                if (event.key === 'Enter' && !event.isComposing) {
                  event.preventDefault();
                  this.runSkill(skill.name, false);
                }
              }}
            />
            <button
              type="button"
              class="skill-row-btn"
              data-testid=${`native-skill-prefill-${skill.name}`}
              title="Prefill this skill invocation into the composer without sending"
              @click=${() => this.runSkill(skill.name, true)}
            >
              Prefill
            </button>
          </div>`
        : nothing}
    </li>`;
  }

  private renderSourceTabs(
    sources: readonly NativeSkillSource[],
    activeSource: NativeSkillSource | 'all',
  ) {
    if (sources.length <= 1) return nothing;
    return html`<div class="skills-source-tabs" role="group" aria-label="Filter by source">
      <button
        type="button"
        class="skills-source-tab"
        aria-pressed=${activeSource === 'all' ? 'true' : 'false'}
        data-testid="native-skills-source-filter-all"
        @click=${() => {
          this.sourceFilter = 'all';
        }}
      >
        All
      </button>
      ${sources.map(
        (source) =>
          html`<button
            type="button"
            class="skills-source-tab"
            aria-pressed=${activeSource === source ? 'true' : 'false'}
            data-testid=${`native-skills-source-filter-${source}`}
            @click=${() => {
              this.sourceFilter = source;
            }}
          >
            ${skillSourceLabel(source)}
          </button>`,
      )}
    </div>`;
  }

  private renderFooter(normalized: readonly NativeSessionSkillDescriptor[]) {
    const none = this.selected.size === 0;
    return html`<div class="skills-footer">
      <span class="skills-muted" data-testid="native-skills-selected-count">
        ${this.selected.size
          ? `${this.selected.size} selected`
          : 'Select skills to load or click Run now'}
      </span>
      <div class="skills-actions">
        <button
          type="button"
          class="skill-row-btn"
          data-testid="native-skills-load-turn"
          title="Insert the skill tokens into the composer draft for the next message"
          ?disabled=${none}
          @click=${() => this.applyLoad(normalized, 'turn')}
        >
          Load for next turn
        </button>
        <button
          type="button"
          class="skill-row-btn"
          data-testid="native-skills-attach-session"
          title="Send one message asking the agent to keep these skills for the session"
          ?disabled=${none}
          @click=${() => this.applyLoad(normalized, 'session')}
        >
          Attach for session
        </button>
      </div>
    </div>`;
  }

  override render() {
    const normalized = normalizeSkillPickerInput(this.skills);
    const sources = availableSkillSources(normalized);
    const activeSource =
      this.sourceFilter !== 'all' && !sources.includes(this.sourceFilter)
        ? 'all'
        : this.sourceFilter;
    const visible = filterNativeSessionSkills(normalized, this.filter, activeSource);
    const countLabel =
      visible.length === normalized.length
        ? `${normalized.length}`
        : `${visible.length} of ${normalized.length}`;

    return html`${NATIVE_SKILLS_PICKER_STYLE}
      <div
        class="skills-modal-backdrop"
        data-testid="native-skills-backdrop"
        @click=${(event: Event) => {
          if (event.target === event.currentTarget) this.close();
        }}
      >
        <div
          class="skills-picker"
          role="dialog"
          aria-modal="true"
          aria-label="Skills"
          data-testid="native-skills-picker"
        >
          <div class="skills-header">
            <div class="skills-title-group">
              <h2 class="skills-title">Skills</h2>
              <span class="skills-count" data-testid="native-skills-count">${countLabel}</span>
            </div>
            <button
              type="button"
              class="skills-close"
              aria-label="Close skills browser"
              data-testid="native-skills-close"
              @click=${() => this.close()}
            >
              Close
            </button>
          </div>
          <div class="skills-search-row">
            <input
              type="search"
              class="skills-search-input"
              placeholder="Search skills by name or description..."
              aria-label="Filter skills"
              data-testid="native-skills-filter"
              .value=${this.filter}
              @input=${(event: Event) => {
                this.filter = event.target instanceof HTMLInputElement ? event.target.value : '';
              }}
            />
            ${this.renderSourceTabs(sources, activeSource)}
          </div>
          <ul class="skills-list" data-testid="native-skills-list">
            ${visible.map((skill) => this.renderSkillRow(skill))}
          </ul>
          ${visible.length ? nothing : html`<span class="skills-muted">No matching skills.</span>`}
          ${this.renderFooter(normalized)}
        </div>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-skills-picker': NativeSkillsPicker;
  }
}
