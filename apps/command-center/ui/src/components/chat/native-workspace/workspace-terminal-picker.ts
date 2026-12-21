import { html, nothing } from 'lit';

import type { TmuxWorkerListResult, TmuxWorkerSummary } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { formatShortCwd } from '../native-session-cwd-chip.js';

import { tmuxPaneTarget } from './workspace-terminal-model.js';

export interface TmuxPanePickerContext {
  nodeId: string;
  filter: string;
  panes: readonly TmuxWorkerSummary[];
  busy: boolean;
  read: ResourceQueryState<TmuxWorkerListResult>;
  onFilter: (value: string) => void;
  onAttach: (worker: TmuxWorkerSummary) => void;
}

function emptyText({ nodeId, filter, read }: TmuxPanePickerContext): string {
  if (!read.data) return read.error?.message ?? 'Reading tmux panes…';
  return filter ? 'No other tmux pane matches.' : `No other tmux pane runs on ${nodeId}.`;
}

/** Running panes to follow beside the chat; choosing one links it. */
export function renderTmuxPanePicker(ctx: TmuxPanePickerContext) {
  return html`<div class="picker" data-testid="workspace-terminal-picker">
    <input
      type="search"
      aria-label="Filter tmux panes"
      placeholder=${`Filter tmux panes on ${ctx.nodeId}`}
      .value=${ctx.filter}
      @input=${(event: Event) => ctx.onFilter((event.target as HTMLInputElement).value)}
    />
    <div class="options">
      ${ctx.panes.map(
        (worker) =>
          html`<button
            type="button"
            class="option"
            data-testid="workspace-terminal-option"
            data-pane=${worker.ref.target}
            ?disabled=${ctx.busy}
            @click=${() => ctx.onAttach(worker)}
          >
            <span>${tmuxPaneTarget(worker.ref)}</span>
            <span class="meta"
              >${[worker.command, worker.cwd && formatShortCwd(worker.cwd), worker.linkedSlotId]
                .filter(Boolean)
                .join(' · ')}</span
            >
          </button>`,
      )}
    </div>
    ${ctx.panes.length ? nothing : html`<span class="meta">${emptyText(ctx)}</span>`}
  </div>`;
}
