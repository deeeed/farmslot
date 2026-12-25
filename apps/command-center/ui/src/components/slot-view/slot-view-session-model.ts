import type { AgentContext } from '@farmslot/protocol';
import { slotSessionView } from '@farmslot/review-dispatch';

import { getState } from '../../state.js';

import type { SlotView } from './slot-view.js';
import { isSlotViewContextPinUnresolved } from './slot-view-linked-run-model.js';
import { slotBoundRunIdForSlot, slotViewTerminalRunId } from './slot-view-model.js';
import { getSlotViewHashParam, requestedRunFromHash } from './slot-view-url-state.js';

/** The run a terminal of this slot belongs to. */
export function slotViewSessionRunId(view: SlotView): string {
  return slotViewTerminalRunId(
    view.slotId,
    view._linkedRun,
    requestedRunFromHash(),
    slotBoundRunIdForSlot(view.slotId, view._slot?.currentRunId, getState().fleet?.slots),
  );
}

const NO_CONTEXTS: readonly AgentContext[] = [];
const sessions = new WeakMap<
  readonly AgentContext[],
  { key: string; session: ReturnType<typeof slotSessionView> }
>();

/** The same objects until the run or the selection changes, so the chat they go to can rest. */
function sessionOf(contexts: readonly AgentContext[], slotId: string, contextId: string) {
  const key = `${slotId} ${contextId}`;
  let held = sessions.get(contexts);
  if (held?.key !== key) {
    held = { key, session: slotSessionView(contexts, { slotId, contextId, tmux: false }) };
    sessions.set(contexts, held);
  }
  return held.session;
}

/** The worker the main column talks to: a structured chat, or else its terminal. */
export function slotViewSession(view: SlotView) {
  const selected = view._selectedAgentContext();
  const { target, unavailable, tabs } = sessionOf(
    view._linkedRun?.agentContexts ?? NO_CONTEXTS,
    view.slotId,
    selected?.id ?? '',
  );
  const pinUnresolved = isSlotViewContextPinUnresolved({
    run: view._linkedRun,
    requestedRunId: requestedRunFromHash(),
    requestedContextId: getSlotViewHashParam('contextId'),
    slotId: view.slotId,
  });
  return {
    selected,
    role: selected?.role === 'primary' ? '' : (selected?.role ?? ''),
    contextId: selected?.id === 'primary' ? '' : (selected?.id ?? ''),
    terminalRunId: slotViewSessionRunId(view),
    /** Set when the main column is a structured chat. */
    chat: target,
    chats: tabs,
    unavailable: pinUnresolved || unavailable,
  };
}

/** Which agent context a terminal that could not attach stood for. */
export function terminalFailedKey(
  view: SlotView,
  detail: { contextId?: string; role?: string } | undefined,
): string {
  const { selected } = slotViewSession(view);
  if (detail?.contextId) return detail.contextId;
  if (selected) return view._contextKey(selected);
  return detail?.role ? `${detail.role}:${view.slotId}` : '';
}
