import {
  html,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
  type TemplateResult,
} from 'lit';
import { classMap } from 'lit/directives/class-map.js';
import { ifDefined } from 'lit/directives/if-defined.js';
import { repeat } from 'lit/directives/repeat.js';

import { WORKBENCH_POSITION_VIEW, type WorkbenchPosition } from '@farmslot/protocol';

import { panelStateScope } from '../../utils/panel-state-scope.js';
import {
  type PanelOwner,
  panelOwnerId,
  readPanelState,
  readSavedWorkbench,
  saveWorkbench,
} from '../../utils/panel-state-storage.js';
import {
  readWorkbenchPrefs,
  saveWorkbenchPrefs,
  type WorkbenchDock,
  type WorkbenchPrefs,
} from '../../utils/workbench-prefs-storage.js';

import { renderWorkbenchControls } from './workbench-controls.js';
import { type DividerKind, renderWorkbenchDivider } from './workbench-divider.js';
import {
  activeTab,
  allTabs,
  closeTab,
  EMPTY_WORKBENCH,
  focusTab,
  mergePanes,
  openTab,
  otherPane,
  type PaneIndex,
  paneOf,
  readWorkbench,
  replaceTab,
  savedWorkbench,
  showNamedTabs,
  tabId,
  type WorkbenchState,
  type WorkbenchTab,
} from './workbench-model.js';
import type { WorkbenchOptions } from './workbench-options.js';
import { tabKeyAction } from './workbench-tab-keys.js';

/**
 * The tabs, panes, position and sizes of one screen's workbench. It renders inside its host, so
 * what a tab shows is part of the host's own update.
 *
 * Authority: the address, then what the operator left open for this owner, then closed. An item
 * only the address opened is a visit: it is saved once the operator changes the workbench.
 */
export class WorkbenchPanes implements ReactiveController {
  private state: WorkbenchState = EMPTY_WORKBENCH;
  /** The operator's own state, which a visit covers. */
  private kept: WorkbenchState = EMPTY_WORKBENCH;
  private visitDock?: WorkbenchDock;
  private owner?: { value: PanelOwner; id: string; scope?: string };
  /** Tabs shown since the owner arrived: only those stay mounted while hidden. */
  private readonly seen = new Set<string>();
  /** Whose tab bodies are mounted: another owner's never take over what was typed in one. */
  private bodiesOf = '';
  private dragging?: DividerKind;
  private dragShare?: number;
  /** The workbench covers the main column until the operator gives it back. */
  expanded = false;

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly options: WorkbenchOptions,
  ) {
    host.addController(this);
  }

  // --- What it shows ---

  get position(): WorkbenchPosition {
    return this.isOpen ? this.dock : 'closed';
  }

  /** Whether it shows the tabs of its current owner, with what the address names. */
  get ready(): boolean {
    const value = this.options.owner();
    return value !== undefined && this.owner?.id === `${value.kind}:${panelOwnerId(value)}`;
  }

  get isOpen(): boolean {
    return this.state.open && !this.options.suspended?.();
  }

  /** The tab in the focused pane, also while the workbench is closed. */
  get current(): WorkbenchTab | undefined {
    return activeTab(this.state);
  }

  get tabs(): readonly WorkbenchTab[] {
    return allTabs(this.state);
  }

  /** The tabs on screen: the active one of each pane, the focused pane first. */
  get shown(): readonly WorkbenchTab[] {
    if (!this.isOpen) return [];
    const { focused } = this.state;
    return [activeTab(this.state, focused), activeTab(this.state, otherPane(focused))].filter(
      (tab) => tab !== undefined,
    );
  }

  has(tab: WorkbenchTab): boolean {
    return paneOf(this.state, tabId(tab)) !== undefined;
  }

  isShown(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): boolean {
    return this.shown.some((shown) => tabId(shown) === tabId(tab));
  }

  /** The `workbench` value that shows a reader of the address the same position. */
  get addressPosition(): WorkbenchPosition | '' {
    if (!this.state.open) return this.kept.open ? 'closed' : '';
    if (this.dock !== 'side' || this.prefs.dock !== 'side') return this.dock;
    const named = this.shown.some((tab) => this.options.nameable(tab));
    return named || this.kept.open ? '' : 'side';
  }

  private get dock(): WorkbenchDock {
    return this.visitDock ?? this.prefs.dock;
  }

  private get prefs(): WorkbenchPrefs {
    return readWorkbenchPrefs(this.options.route, this.owner?.scope ?? panelStateScope());
  }

  // --- What the operator does ---

  /** Shows a tab in the focused pane, or with `other` in the other one. */
  open(tab: WorkbenchTab, other = false): void {
    if (!other || this.has(tab)) {
      this.choose(openTab(this.state, tab));
      return;
    }
    if (this.dock !== 'split') this.saveDock('split');
    // Beside nothing there is no other pane, so the first one shows where to start.
    const state = this.tabs.length ? this.state : openTab(this.state, this.options.home());
    this.choose(openTab(state, tab, otherPane(state.focused)));
  }

  /** A toolbar button: shows the tab, or closes the workbench when it is what the pane shows. */
  toggleTab(tab: WorkbenchTab, other = false): void {
    if (this.isShown(tab)) this.close(tab);
    else this.open(tab, other);
  }

  close(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): void {
    this.choose(closeTab(this.state, tabId(tab)));
  }

  /** Keeps a preview tab open for good. */
  pin(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): void {
    const held = this.tabs.find((open) => tabId(open) === tabId(tab));
    if (held?.preview)
      this.choose(replaceTab(this.state, tabId(held), { kind: held.kind, ref: held.ref }));
  }

  /** Opens or closes the workbench and leaves its tabs as they are. */
  toggle(): void {
    this.setPosition(this.state.open ? 'closed' : this.dock);
  }

  setPosition(position: WorkbenchPosition): void {
    if (position === 'closed') {
      this.expanded = false;
      this.choose({ ...this.state, open: false });
      return;
    }
    this.saveDock(position);
    const state = position === 'split' ? this.state : mergePanes(this.state);
    this.choose(this.tabs.length ? { ...state, open: true } : openTab(state, this.options.home()));
  }

  private focusPane(pane: PaneIndex): void {
    if (this.state.focused === pane) return;
    // Looking at a pane is no change to save, so a visit goes on.
    const visiting = this.state !== this.kept;
    const state = { ...this.state, focused: pane };
    if (visiting) this.show(state);
    else this.choose(state);
  }

  private saveDock(dock: WorkbenchDock): void {
    this.visitDock = undefined;
    saveWorkbenchPrefs(this.options.route, { dock }, this.owner?.scope ?? panelStateScope());
  }

  /** The operator's change: from here on it is their state, with what a link had opened. */
  private choose(state: WorkbenchState): void {
    this.kept = state;
    if (this.owner) saveWorkbench(this.owner.value, savedWorkbench(state), this.owner.scope);
    this.show(state, true);
  }

  // --- What the screen does ---

  /** Shows a tab without making it the operator's own state, until `endVisit`. */
  visit(tab: WorkbenchTab): void {
    if (!this.isShown(tab)) this.show(openTab(this.state, tab));
  }

  endVisit(): void {
    if (this.state !== this.kept) this.show(this.kept);
  }

  /** The screen changed what a tab shows, such as a newer version of the same item. */
  replace(tab: Pick<WorkbenchTab, 'kind' | 'ref'>, next: WorkbenchTab): void {
    this.amend((state) => replaceTab(state, tabId(tab), next));
  }

  /** The item of a tab is gone. */
  drop(tab: Pick<WorkbenchTab, 'kind' | 'ref'>): void {
    this.amend((state) => closeTab(state, tabId(tab)));
  }

  private amend(change: (state: WorkbenchState) => WorkbenchState): void {
    const visiting = this.state !== this.kept;
    const kept = change(this.kept);
    const state = visiting ? change(this.state) : kept;
    if (kept !== this.kept && this.owner)
      saveWorkbench(this.owner.value, savedWorkbench(kept), this.owner.scope);
    this.kept = kept;
    if (state !== this.state) this.show(state);
  }

  private show(state: WorkbenchState, byOperator = false): void {
    this.state = state;
    this.options.changed(byOperator);
    this.host.requestUpdate();
  }

  // --- Whose it is, and what the address names ---

  hostUpdate(): void {
    const value = this.options.owner();
    if (!value) {
      this.owner = undefined;
      return;
    }
    const id = `${value.kind}:${panelOwnerId(value)}`;
    const scope = panelStateScope();
    // Reconnecting can briefly leave no storage owner; the operator still sees the same tabs.
    if (this.owner?.id === id && (!scope || this.owner.scope === scope)) return;
    this.owner = { value, id, scope };
    this.bodiesOf = id;
    // The last address named a position for the owner it was for.
    this.visitDock = undefined;
    this.expanded = false;
    this.seen.clear();
    this.restore();
  }

  private restore(): void {
    if (!this.owner) return;
    const { value, scope } = this.owner;
    this.kept = this.settled(
      readWorkbench(readSavedWorkbench(value, scope), (tab) => this.options.known(tab)) ??
        (this.options.seed?.(readPanelState(value, scope)) ?? []).reduce(
          (state, tab) => openTab(state, tab),
          EMPTY_WORKBENCH,
        ),
    );
    this.applyAddress();
  }

  private settled(state: WorkbenchState): WorkbenchState {
    return this.dock === 'split' ? state : mergePanes(state);
  }

  /** The address changed: show what it names over the operator's own state. */
  applyAddress(): void {
    const { tabs, position } = this.options.named();
    const dock = position === 'closed' || position === '' ? undefined : position;
    this.visitDock = dock === this.prefs.dock ? undefined : dock;
    const named = tabs.filter((tab) => this.options.known(tab));
    let state = showNamedTabs(this.settled(this.kept), named, this.dock === 'split');
    if (position === 'closed') state = { ...state, open: false };
    else if (dock && !state.open)
      state = allTabs(state).length
        ? { ...state, open: true }
        : openTab(state, this.options.home());
    this.state = sameWorkbench(state, this.kept) ? this.kept : state;
    this.options.changed(false);
    this.host.requestUpdate();
  }

  // --- Rendering ---

  /** The main column with the workbench beside or above it. */
  render(main: unknown): TemplateResult {
    const cover = this.options.cover?.();
    const position = cover && !this.state.open ? this.dock : this.position;
    const { prefs } = this;
    const covered = Boolean(cover);
    const area = position === 'top' ? 'top' : 'side';
    const share = this.shareOf(area, prefs);
    const first = this.shareOf('split', prefs);
    return html`<div
      class="wb-layout ${this.expanded && position !== 'closed' ? 'expanded' : ''}"
      data-testid="workbench-layout"
      data-position=${position}
      style="--wb-share:${share};--wb-first:${first}fr;--wb-second:${1 - first}fr"
    >
      <div class="wb-main">${main}</div>
      ${position === 'closed' || this.expanded ? nothing : this.renderDivider(area, prefs)}
      <section
        class="wb-dock ${covered ? 'covered' : ''}"
        aria-label="Workbench"
        data-testid="workbench"
        ?hidden=${position === 'closed'}
      >
        ${this.renderBar(0, position, covered)}
        ${position === 'split'
          ? html`${this.renderDivider('split', prefs, covered)}${this.renderBar(
              1,
              position,
              covered,
            )}`
          : nothing}
        ${this.renderBodies(position, covered)}
        ${cover ? html`<div class="wb-cover">${cover}</div>` : nothing}
      </section>
    </div>`;
  }

  private shareOf(kind: DividerKind, prefs: WorkbenchPrefs): number {
    return this.dragging === kind && this.dragShare !== undefined ? this.dragShare : prefs[kind];
  }

  private renderDivider(kind: DividerKind, prefs: WorkbenchPrefs, inert = false) {
    const update = () => this.host.requestUpdate();
    return renderWorkbenchDivider({
      kind,
      inert,
      share: this.shareOf(kind, prefs),
      dragging: this.dragging === kind,
      drag: (active) => {
        this.dragging = active ? kind : undefined;
        update();
      },
      move: (share) => {
        this.dragShare = share;
        update();
      },
      commit: (share) => {
        this.dragShare = undefined;
        saveWorkbenchPrefs(
          this.options.route,
          { [kind]: share },
          this.owner?.scope ?? panelStateScope(),
        );
        update();
      },
    });
  }

  private renderBar(pane: PaneIndex, position: WorkbenchPosition, covered: boolean) {
    const { tabs, active } = this.state.panes[pane];
    const split = position === 'split';
    return html`<div
      class="wb-bar ${split && this.state.focused === pane ? 'focused' : ''}"
      data-pane=${pane}
      ?inert=${covered}
    >
      <div
        class="wb-tabs"
        role="tablist"
        aria-label=${split ? `Pane ${pane + 1}` : 'Open items'}
        @pointerdown=${() => this.focusPane(pane)}
        @keydown=${(event: KeyboardEvent) => this.moveInTabs(event, pane)}
      >
        ${repeat(tabs, tabId, (tab) => this.renderTab(tab, tabId(tab) === active))}
      </div>
      ${pane === 0 ? renderWorkbenchControls(position, (next) => this.setPosition(next)) : nothing}
    </div>`;
  }

  private renderTab(tab: WorkbenchTab, active: boolean) {
    const label = this.options.label(tab);
    return html`<span class=${classMap({ 'wb-tab': true, active, preview: Boolean(tab.preview) })}
      ><button
        type="button"
        role="tab"
        class="wb-tab-label"
        data-testid="workbench-tab"
        data-kind=${tab.kind}
        data-ref=${tab.ref}
        aria-selected=${active}
        aria-controls=${ifDefined(active ? bodyId(tabId(tab)) : undefined)}
        tabindex=${active ? 0 : -1}
        title=${this.options.title?.(tab) ?? label}
        @click=${() => this.choose(focusTab(this.state, tabId(tab)))}
        @dblclick=${() => this.pin(tab)}
        @auxclick=${(event: MouseEvent) => {
          if (event.button === 1) this.close(tab);
        }}
      >
        ${label}${tab.kind === 'diff' ? html`<span class="wb-tab-kind">diff</span>` : nothing}</button
      ><button
        type="button"
        class="wb-tab-close"
        tabindex=${active ? 0 : -1}
        aria-label="Close ${label}"
        @click=${() => this.close(tab)}
      >
        ×
      </button></span
    >`;
  }

  /** Arrows, Home and End move between the tabs of a pane, and Delete closes one. */
  private moveInTabs(event: KeyboardEvent, pane: PaneIndex): void {
    const action = tabKeyAction(event, this.state.panes[pane]);
    if (!action) return;
    event.preventDefault();
    if ('close' in action) this.close(action.close);
    else this.choose(focusTab(this.state, tabId(action.focus)));
    this.focusActiveTab(event.currentTarget);
  }

  /** The key press went to a tab that is not the active one any more, or is gone with its pane. */
  private focusActiveTab(list: EventTarget | null): void {
    if (!(list instanceof HTMLElement)) return;
    const active = '[role="tab"][aria-selected="true"]';
    void this.host.updateComplete.then(() =>
      (
        list.querySelector<HTMLElement>(active) ??
        list.closest('.wb-dock')?.querySelector<HTMLElement>(active)
      )?.focus(),
    );
  }

  /**
   * Every mounted tab is a sibling in one grid, in a fixed order, and only its row says which pane
   * it is in. Moving a tab between panes therefore never mounts it again.
   */
  private renderBodies(position: WorkbenchPosition, covered: boolean) {
    for (const tab of this.shown) this.seen.add(tabId(tab));
    const mounted = allTabs(this.state)
      .map((tab) => ({ tab, id: tabId(tab), pane: paneOf(this.state, tabId(tab)) ?? 0 }))
      .map((body) => ({
        ...body,
        shown: position !== 'closed' && this.state.panes[body.pane].active === body.id,
      }))
      .filter(({ shown, tab, id }) => shown || (this.seen.has(id) && this.options.keep?.(tab)))
      .sort((left, right) => (left.id < right.id ? -1 : 1));
    return html`${repeat(
      mounted,
      ({ id }) => `${this.bodiesOf} ${id}`,
      ({ tab, id, pane, shown }) =>
        html`<div
          class="wb-body"
          id=${bodyId(id)}
          role="tabpanel"
          data-testid="workbench-body"
          data-tab=${id}
          data-pane=${pane}
          aria-label=${this.options.label(tab)}
          ?hidden=${!shown}
          ?inert=${covered}
          @pointerdown=${() => this.focusPane(pane)}
          @focusin=${() => this.focusPane(pane)}
        >
          ${this.options.render(tab)}
        </div>`,
    )}${position === 'split' && this.state.panes[1].tabs.length === 0
      ? html`<p class="wb-empty">Alt+click a link to open it here.</p>`
      : nothing}`;
  }
}

/** An element id: a path in it may hold spaces, which would name several elements. */
const bodyId = (id: string) => `wb-body-${encodeURIComponent(id)}`;

function sameWorkbench(left: WorkbenchState, right: WorkbenchState): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** The position an address names, read with its other parameters. */
export function namedWorkbenchPosition(params: URLSearchParams): WorkbenchPosition | '' {
  return WORKBENCH_POSITION_VIEW.read(params);
}
