// Keyboard navigation of the `#sessions` workbench: stepping the rail, search, inspector panes, and
// opening a session's own view with its message box or terminal focused.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  availableInspectorPanes,
  Methods,
  type TmuxWorkerListResult,
  type WorkbenchInspectorPane,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import {
  deepQueryAll,
  focusVisibleInput,
  focusWhenReady,
  isModalShown,
  shortcutFocus,
} from '../../utils/keyboard-focus.js';
import { workbenchShortcut } from '../../utils/keyboard-shortcuts-model.js';
import { navigateHash } from '../../utils/url-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { encodeWorkerTerminalRef } from '../terminal/split-view-model.js';

export interface WorkbenchKeyboardHost extends ReactiveControllerHost {
  readonly renderRoot: HTMLElement | DocumentFragment;
  /** Rail rows in the order they are shown. */
  shownRows(): readonly WorkbenchRecord[];
  selectedRecord(): WorkbenchRecord | null;
  /** Selects without adding a Back step, so stepping a long list leaves one history entry. */
  stepToRow(key: WorkbenchRowKey): void;
  selectPane(pane: WorkbenchInspectorPane): void;
  reportOpenError(message: string): void;
}

/** Controls that act on Enter or the arrow keys themselves. A rail row is not one of them. */
const CONTROL_SELECTOR =
  'a[href], button, summary, audio, video, [role="menuitem"], [role="option"], [role="slider"], [role="separator"]';

function isOnControl(event: KeyboardEvent): boolean {
  const [target] = event.composedPath();
  const control = target instanceof Element ? target.closest(CONTROL_SELECTOR) : null;
  return Boolean(control && !control.hasAttribute('data-workbench-row'));
}

/** Opens the session's own view, and focuses its input once that has loaded. */
function openSessionInput(
  record: WorkbenchRecord,
  tmuxWorkers: () => TmuxWorkerListResult['workers'],
): void {
  const { ref } = record;
  if (record.archetype === 'copilot') {
    navigateHash('#copilot');
    focusWhenReady(focusVisibleInput);
  } else if (ref.entity === 'native') {
    const query = new URLSearchParams({
      sessionId: ref.sessionId,
      executionNodeId: ref.executionNodeId,
    });
    navigateHash(`#native?${query}`);
    focusWhenReady(() =>
      deepQueryAll('native-session-view').some(
        (chat) =>
          chat.selectedId === ref.sessionId &&
          chat.selectedNodeId === ref.executionNodeId &&
          chat.focusComposer(),
      ),
    );
  } else if (ref.entity === 'run') {
    navigateHash(`#sessions?run=${encodeURIComponent(ref.runId)}`);
    // Its terminal takes focus itself once attached; a native worker's chat does not.
    focusWhenReady(() =>
      deepQueryAll('terminal-view').some(
        (view) =>
          view.runId === ref.runId &&
          deepQueryAll('native-session-view', view.renderRoot).some((chat) => chat.focusComposer()),
      ),
    );
  } else {
    const panes = tmuxWorkers().filter(
      (candidate) =>
        candidate.ref.nodeId === ref.executionNodeId && candidate.ref.session === ref.tmuxSession,
    );
    const worker =
      panes.find((candidate) => candidate.ref.target === record.current?.tmuxTarget) ?? panes[0];
    if (!worker) throw new Error(`tmux session ${ref.tmuxSession} is no longer running.`);
    const query = new URLSearchParams({ worker: encodeWorkerTerminalRef(worker.ref) });
    navigateHash(`#sessions?${query}`);
    focusWhenReady(() =>
      deepQueryAll('terminal-view').some(
        (view) => view.workerRefJson === query.get('worker') && view.focusTerminal(),
      ),
    );
  }
}

export class WorkbenchKeyboard implements ReactiveController {
  /** The same read the Sessions view around the workbench keeps current. */
  private readonly workers: ResourceQueryController<TmuxWorkerListResult>;

  constructor(private readonly host: WorkbenchKeyboardHost) {
    host.addController(this);
    this.workers = new ResourceQueryController<TmuxWorkerListResult>(host);
    this.workers.setQuery(
      resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, { includeDisconnected: true }),
    );
  }

  hostConnected(): void {
    window.addEventListener('keydown', this.onKeyDown);
  }

  hostDisconnected(): void {
    window.removeEventListener('keydown', this.onKeyDown);
  }

  // The shell's own listener runs first and prevents what it takes, so `g f` never searches here.
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const action = workbenchShortcut(event, {
      ...shortcutFocus(event),
      control: isOnControl(event),
    });
    if (action.kind === 'none' || isModalShown()) return;
    // Tab moves focus between rows without selecting them; the keys act on the row in focus.
    const focused = this.focusedRow(event);
    if (focused && (action.kind === 'step-row' || action.kind === 'open-row'))
      this.host.stepToRow(focused.key);
    let handled = true;
    if (action.kind === 'step-row') this.step(action.direction);
    else if (action.kind === 'open-row') handled = this.openSelected();
    else if (action.kind === 'focus-search') handled = this.focusSearch();
    else handled = this.selectPane(action.index);
    if (handled) event.preventDefault();
  };

  /** In the search box: Escape returns to the rail and keeps the search. */
  onSearchKeyDown(event: KeyboardEvent, openFirstMatch: () => void): void {
    if (event.isComposing || event.shiftKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      (event.currentTarget as HTMLElement).blur();
      this.focusRail();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      openFirstMatch();
    }
  }

  focusSearch(): boolean {
    const search = this.host.renderRoot.querySelector<HTMLInputElement>('.wb-search');
    search?.focus();
    search?.select();
    return Boolean(search);
  }

  /** Puts focus on the selected rail row, where the arrow keys and Enter continue from. */
  focusRail(): void {
    const key = this.host.selectedRecord()?.key;
    if (!key) return;
    const row = this.host.renderRoot.querySelector<HTMLElement>(
      `[data-workbench-row="${CSS.escape(key)}"]`,
    );
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }

  /** Opens the selected session's message box or terminal. False when it has neither. */
  openSelected(): boolean {
    const record = this.host.selectedRecord();
    if (!record || record.foreignRedacted || !record.current) return false;
    try {
      openSessionInput(record, () => this.workers.requireReady().workers);
    } catch (error) {
      // The tmux session may be gone, or its list not read yet. Say why this session stayed closed.
      const reason = error instanceof Error ? error.message : String(error);
      this.host.reportOpenError(`Could not open ${record.title}: ${reason}`);
    }
    return true;
  }

  private focusedRow(event: KeyboardEvent): WorkbenchRecord | undefined {
    const [target] = event.composedPath();
    const row = target instanceof Element ? target.closest('[data-workbench-row]') : null;
    const key = row?.getAttribute('data-workbench-row');
    return key ? this.host.shownRows().find((record) => record.key === key) : undefined;
  }

  private step(direction: -1 | 1): void {
    const rows = this.host.shownRows();
    if (rows.length === 0) return;
    const selected = this.host.selectedRecord()?.key;
    const current = rows.findIndex((row) => row.key === selected);
    const next =
      current < 0
        ? direction > 0
          ? 0
          : rows.length - 1
        : Math.max(0, Math.min(rows.length - 1, current + direction));
    if (next !== current) this.host.stepToRow(rows[next]!.key);
    void this.host.updateComplete.then(() => this.focusRail());
  }

  private selectPane(index: number): boolean {
    const record = this.host.selectedRecord();
    const panes = record ? availableInspectorPanes(record) : [];
    const pane = panes[index];
    if (!pane || panes.length < 2) return false;
    this.host.selectPane(pane);
    return true;
  }
}
