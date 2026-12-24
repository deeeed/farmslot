import { html, nothing } from 'lit';
import { classMap } from 'lit/directives/class-map.js';
import { ifDefined } from 'lit/directives/if-defined.js';
import { repeat } from 'lit/directives/repeat.js';

import { type PaneIndex, tabId, type WorkbenchPane, type WorkbenchTab } from './workbench-model.js';
import { focusActiveTab, tabKeyAction } from './workbench-tab-keys.js';

/** An element id: a path in it may hold spaces, which would name several elements. */
export const bodyId = (id: string) => `wb-body-${encodeURIComponent(id)}`;

export interface WorkbenchBar {
  pane: WorkbenchPane;
  index: PaneIndex;
  split: boolean;
  focused: boolean;
  covered: boolean;
  label(tab: WorkbenchTab): string;
  title(tab: WorkbenchTab): string | undefined;
  focusPane(): void;
  select(tab: WorkbenchTab): void;
  pin(tab: WorkbenchTab): void;
  close(tab: WorkbenchTab): void;
  updated(): Promise<boolean>;
  /** What follows the tabs. */
  controls: unknown;
}

/** The tabs of one pane. */
export function renderWorkbenchBar(bar: WorkbenchBar) {
  const { tabs, active } = bar.pane;
  return html`<div
    class="wb-bar ${bar.focused ? 'focused' : ''}"
    data-pane=${bar.index}
    ?inert=${bar.covered}
  >
    <div
      class="wb-tabs"
      role="tablist"
      aria-label=${bar.split ? `Pane ${bar.index + 1}` : 'Open items'}
      @pointerdown=${() => bar.focusPane()}
      @keydown=${(event: KeyboardEvent) => moveInTabs(event, bar)}
    >
      ${repeat(tabs, tabId, (tab) => renderTab(bar, tab, tabId(tab) === active))}
    </div>
    ${bar.controls}
  </div>`;
}

function renderTab(bar: WorkbenchBar, tab: WorkbenchTab, active: boolean) {
  const label = bar.label(tab);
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
      title=${bar.title(tab) ?? label}
      @click=${() => bar.select(tab)}
      @dblclick=${() => bar.pin(tab)}
      @auxclick=${(event: MouseEvent) => {
        if (event.button === 1) bar.close(tab);
      }}
    >
      ${label}${tab.kind === 'diff' ? html`<span class="wb-tab-kind">diff</span>` : nothing}</button
    ><button
      type="button"
      class="wb-tab-close"
      tabindex=${active ? 0 : -1}
      aria-label="Close ${label}"
      @click=${() => bar.close(tab)}
    >
      ×
    </button></span
  >`;
}

/** Arrows, Home and End move between the tabs of a pane, and Delete closes one. */
function moveInTabs(event: KeyboardEvent, bar: WorkbenchBar): void {
  const action = tabKeyAction(event, bar.pane);
  if (!action) return;
  event.preventDefault();
  if ('close' in action) bar.close(action.close);
  else bar.select(action.focus);
  focusActiveTab(event.currentTarget, bar.updated());
}
