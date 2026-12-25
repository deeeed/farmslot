import { html, nothing } from 'lit';

import type { NativeSessionAnalytics, NativeSessionInfo } from '@farmslot/protocol';
import { isSubagentActiveInSession } from '@farmslot/protocol/native-session-models/session-analytics-format';

import '../native-subagent-switcher.js';
import '../native-subagent-timeline.js';

import { isClosingLayer } from '../../../utils/closing-layer.js';
import { isEditableShortcutTarget } from '../native-session-steer-model.js';
import { orderSwitcherSubagents } from '../native-subagent-switcher.js';
import { nativeWorkerViewPin } from '../native-worker-target.js';

import { isActiveShortcutTarget } from './native-session-view-launch-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

function parentTimeline(host: NativeSessionViewState): HTMLElement | null {
  // Nothing is rendered yet when a URL restores the selection on connect.
  if (!host.hasUpdated) return null;
  return host.renderRoot.querySelector<HTMLElement>('.timeline[data-parent-timeline]');
}

/**
 * Show one subagent's timeline in place of the parent's, or the parent again (`undefined`). The
 * parent keeps its scroll position, or keeps following the latest output when it was at the end
 * (or the selection came from the URL); the composer keeps its draft across the switch.
 */
export function selectSubagentView(host: NativeSessionViewState, id: string | undefined): void {
  host.subagentsPopoverOpen = false;
  const current = host.subagentView;
  if (current?.id === id) return;
  if (!id) {
    const restore = current?.parentScrollTop;
    host.subagentView = undefined;
    void host.updateComplete.then(() => {
      const timeline = parentTimeline(host);
      if (timeline) timeline.scrollTop = restore ?? timeline.scrollHeight;
    });
    return;
  }
  const timeline = current ? undefined : parentTimeline(host);
  host.subagentView = {
    id,
    parentScrollTop:
      current?.parentScrollTop ??
      (timeline && !host.follow.following ? timeline.scrollTop : undefined),
  };
}

/** Step through Parent and the switcher's subagents, wrapping at either end. */
export function cycleSubagentView(
  host: NativeSessionViewState,
  analytics: NativeSessionAnalytics | null | undefined,
  step: 1 | -1,
): boolean {
  const ids = [
    undefined,
    ...orderSwitcherSubagents(analytics?.subagents, host.session?.state).map((item) => item.id),
  ];
  if (ids.length < 2) return false;
  const index = Math.max(0, ids.indexOf(host.subagentView?.id));
  selectSubagentView(host, ids[(index + step + ids.length) % ids.length]);
  return true;
}

/** Alt+] / Alt+[ cycle Parent and subagents; Escape outside an editor returns to the parent. */
export function handleSubagentSwitchKey(
  host: NativeSessionViewState,
  event: KeyboardEvent,
  analytics: NativeSessionAnalytics | null | undefined,
): boolean {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || !host.session) return false;
  if (isClosingLayer()) return false;
  if (!isActiveShortcutTarget(host, event)) return false;
  const editable = isEditableShortcutTarget(event);
  let handled = false;
  if (event.altKey && (event.code === 'BracketRight' || event.code === 'BracketLeft'))
    handled = cycleSubagentView(host, analytics, event.code === 'BracketRight' ? 1 : -1);
  else if (event.key === 'Escape' && host.subagentView && !editable && !event.altKey) {
    selectSubagentView(host, undefined);
    handled = true;
  }
  if (handled) event.preventDefault();
  return handled;
}

export function renderSubagentSwitcher(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  analytics: NativeSessionAnalytics | null,
) {
  if (!analytics?.subagents?.length) return nothing;
  return html`<native-subagent-switcher
    .subagents=${analytics.subagents}
    .sessionState=${session.state}
    .selectedId=${host.subagentView?.id ?? ''}
    .onSelect=${(id: string | undefined) => selectSubagentView(host, id)}
  ></native-subagent-switcher>`;
}

/** Whether the selected subagent is still running, including one evicted from retained analytics. */
export function isSubagentTimelineLive(
  id: string,
  session: Pick<NativeSessionInfo, 'state' | 'activeSubagents'>,
  analytics: Pick<NativeSessionAnalytics, 'subagents'> | null,
): boolean {
  const child = analytics?.subagents?.find((item) => item.id === id);
  if (child) return isSubagentActiveInSession(child, session.state);
  return (
    session.state !== 'closed' &&
    session.state !== 'failed' &&
    Boolean(session.activeSubagents?.some((item) => item.id === id))
  );
}

/** The selected subagent's live timeline, drawn with the parent's entry renderer. */
export function renderSubagentTimeline(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  analytics: NativeSessionAnalytics | null,
) {
  const id = host.subagentView?.id;
  if (!id) return nothing;
  const live = isSubagentTimelineLive(id, session, analytics);
  return html`<native-subagent-timeline
    .api=${host.api}
    .target=${{
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      // The retained history pin also reads a released attempt's subagents.
      ...(host.worker ? { worker: nativeWorkerViewPin(host.worker) } : {}),
    }}
    .subagentId=${id}
    .live=${live}
    .renderEntry=${(
      entry: Parameters<NativeSessionViewState['renderEntry']>[0],
      toolLive: boolean,
    ) => host.renderEntry(entry, session, false, false, { toolLive })}
  ></native-subagent-timeline>`;
}
