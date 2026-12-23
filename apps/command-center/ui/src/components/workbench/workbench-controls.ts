import { html, type TemplateResult } from 'lit';

import type { WorkbenchPosition } from '@farmslot/protocol';

import type { WorkbenchDock } from '../../utils/workbench-prefs-storage.js';

const DOCKS: readonly { dock: WorkbenchDock; label: string; title: string }[] = [
  { dock: 'side', label: 'Side', title: 'One pane beside the main column' },
  { dock: 'top', label: 'Top', title: 'One pane above the main column' },
  { dock: 'split', label: 'Split', title: 'Two stacked panes beside the main column' },
];

/** The buttons that move or close the workbench. */
export function renderWorkbenchControls(
  position: WorkbenchPosition,
  choose: (position: WorkbenchPosition) => void,
): TemplateResult {
  return html`<div class="wb-controls" role="group" aria-label="Workbench position">
    ${DOCKS.map(
      ({ dock, label, title }) =>
        html`<button
          type="button"
          class="wb-control wb-dock-choice"
          data-testid="workbench-position-${dock}"
          aria-pressed=${position === dock}
          title=${title}
          @click=${() => choose(dock)}
        >
          ${label}
        </button>`,
    )}
    <button
      type="button"
      class="wb-control"
      data-testid="workbench-close"
      title="Close the workbench; its tabs stay"
      @click=${() => choose('closed')}
    >
      Close
    </button>
  </div>`;
}
