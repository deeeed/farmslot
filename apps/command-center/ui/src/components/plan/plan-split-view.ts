import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { viewChoiceField } from '@farmslot/protocol';

import { isClosingLayer } from '../../utils/closing-layer.js';
import { deepQueryAll, isShown } from '../../utils/keyboard-focus.js';
import { buildHash, navigateHash, parseHashRoute } from '../../utils/url-state.js';
import { RUN_DETAIL_SELECTION_PARAMS } from '../runs/run-detail-url-state.js';

/** The run shown beside `#plan`, under the same parameter as the runs inventory. */
const PLAN_RUN_PARAM = 'run';
/** Whether the open plan shares the width with the list or takes all of it. */
export const PLAN_LAYOUT_FIELD = viewChoiceField('layout', 'split', ['split', 'full']);

/** Whatever is open over the page. Several of these close on Escape without claiming the event. */
const LAYERS_ABOVE = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  'dialog[open]',
  '.fa-account-menu[open]',
  '.panel[aria-label="Notifications"]',
].join(', ');

const NARROW_QUERY = '(max-width: 860px)';
export function planRunFromHash(hash: string = location.hash): string {
  const { route, params } = parseHashRoute(hash);
  return route === 'plan' ? (params.get(PLAN_RUN_PARAM)?.trim() ?? '') : '';
}

/** `#plan` with this run beside it. Outside `#plan` (the dev harness) it is the run's own page. */
export function planRunHash(runId: string, hash: string = location.hash): string {
  if (parseHashRoute(hash).route !== 'plan') return buildHash(`run/${encodeURIComponent(runId)}`);
  const { route, params } = parseHashRoute(planWithoutRunHash(hash));
  params.set(PLAN_RUN_PARAM, runId);
  return buildHash(route, params);
}

/** `#plan` without the run beside it, or anything that was open inside that run. */
export function planWithoutRunHash(hash: string = location.hash): string {
  const { params } = parseHashRoute(hash);
  for (const key of [PLAN_RUN_PARAM, ...RUN_DETAIL_SELECTION_PARAMS]) params.delete(key);
  return buildHash('plan', params);
}

/** The run a plain link to a run page names, or nothing for any other address. */
export function runIdFromRunHash(hash: string): string {
  const match = /^#?run\/([^/?]+)(?:\?|$)/.exec(hash);
  return match ? decodeURIComponent(match[1]!) : '';
}

export function openPlanRun(runId: string): void {
  navigateHash(planRunHash(runId), 'assign');
}

/** Opens a press on a link to a run beside the plan. Modified clicks keep their own meaning. */
function openPlanRunLink(event: MouseEvent): void {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event
    .composedPath()
    .find((target): target is HTMLAnchorElement => target instanceof HTMLAnchorElement);
  const runId = runIdFromRunHash(link?.hash ?? '');
  if (!runId) return;
  event.preventDefault();
  openPlanRun(runId);
}

/** Listens on the way down: a link inside a clickable row stops its own click from rising. */
export const planRunLinkListener = { handleEvent: openPlanRunLink, capture: true };

function isEditing(event: Event): boolean {
  const [origin] = event.composedPath();
  return (
    origin instanceof HTMLInputElement ||
    origin instanceof HTMLTextAreaElement ||
    origin instanceof HTMLSelectElement ||
    (origin instanceof HTMLElement && origin.isContentEditable)
  );
}

/** Viewport width and the Escape key for one split view on `#plan`. */
export class PlanSplitController implements ReactiveController {
  narrow = false;
  private media?: MediaQueryList;

  constructor(
    private readonly host: ReactiveControllerHost,
    /** Closes what this view has open and says whether there was anything to close. */
    private readonly onEscape: () => boolean,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.media = window.matchMedia?.(NARROW_QUERY);
    this.narrow = this.media?.matches ?? false;
    this.media?.addEventListener('change', this.onNarrowChange);
    window.addEventListener('keydown', this.queueKeydown, true);
  }

  hostDisconnected(): void {
    this.media?.removeEventListener('change', this.onNarrowChange);
    window.removeEventListener('keydown', this.queueKeydown, true);
    window.removeEventListener('keydown', this.onKeydown);
  }

  private readonly onNarrowChange = () => {
    this.narrow = this.media?.matches ?? false;
    this.host.requestUpdate();
  };

  // A layer over the page takes the press, so look for one before any of them closes. Viewers
  // inside the split listen on the window too, some opened after it: joining the end of the line
  // on each press lets them claim the event first.
  private readonly queueKeydown = (event: KeyboardEvent) => {
    window.removeEventListener('keydown', this.onKeydown);
    if (event.key !== 'Escape' || deepQueryAll(LAYERS_ABOVE).some(isShown)) return;
    window.addEventListener('keydown', this.onKeydown, { once: true });
  };

  private readonly onKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.shiftKey) return;
    if (isClosingLayer() || isEditing(event)) return;
    if (this.onEscape()) event.preventDefault();
  };
}
