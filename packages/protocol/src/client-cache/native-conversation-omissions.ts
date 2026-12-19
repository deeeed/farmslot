import type {
  NativeConversationOmission,
  NativeConversationReset,
  NativeSessionEvent,
  NativeSessionReadParams,
  NativeSessionReadResult,
  NativeSessionTargetParams,
} from '../rpc/native-session.js';

import {
  assertMatchingHistoricalPage,
  fetchJournalRange,
  isAuthDenialError,
} from './native-conversation-history.js';
import {
  dedupeConversationEventsBySequence,
  type NativeInlineHistory,
} from './native-conversation-window.js';
import { nativeEventSubagentId } from './native-subagent-coalesce.js';

/** Pages of 500 one omitted message is read with; more text than that stays partly unloaded. */
const MAX_OMISSION_PAGES = 40;

type OmissionState = Pick<NativeInlineHistory, 'omittedEvents'> & {
  data?: Partial<NativeConversationReset>;
};

/** Messages whose text the live projection cut and no read has filled yet. */
export function unfilledOmissions(state: OmissionState | undefined): NativeConversationOmission[] {
  const held = new Set(state?.omittedEvents?.map((event) => event.sequence));
  return (state?.data?.omissions ?? []).filter((omission) => !held.has(omission.through));
}

/** Why the view is incomplete and what loading fixes, or an empty string. */
export function nativeConversationOmissionNotice(state: OmissionState | undefined): string {
  const metadata = state?.data?.metadataOmitted;
  if (metadata?.pendingRequests)
    return 'Some request details are not loaded. Input waits until they are.';
  if (unfilledOmissions(state).length) return 'A long message is cut short here.';
  return metadata?.commands ? 'Some message receipts are not loaded.' : '';
}

/** Only deltas of the cut message: every other event of the range is in the live projection. */
function omittedDeltas(
  anchor: NativeSessionEvent | undefined,
  range: readonly NativeSessionEvent[],
  parentNativeSessionId: string | undefined,
): NativeSessionEvent[] {
  if (!anchor) return [];
  const subagent = nativeEventSubagentId(anchor, parentNativeSessionId);
  return range.filter(
    (event) =>
      event.type === anchor.type &&
      event.commandId === anchor.commandId &&
      event.generation === anchor.generation &&
      nativeEventSubagentId(event, parentNativeSessionId) === subagent,
  );
}

export interface OmittedLoadOptions<
  TState extends NativeInlineHistory & { status: string; data?: NativeConversationReset },
> {
  target: NativeSessionTargetParams;
  hasSubscription: boolean;
  readPage?: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  getState: () => TState;
  setState: (next: TState) => void;
  notify: () => void;
  isCurrent: () => boolean;
  onAuthFailure: (error: unknown) => void;
}

/** Fill what the live projection left out: cut messages, request details and receipts. */
export async function runOmittedLoad<
  TState extends NativeInlineHistory & { status: string; data?: NativeConversationReset },
>(options: OmittedLoadOptions<TState>): Promise<void> {
  const initial = options.getState();
  const source = initial.data;
  const { readPage } = options;
  if (initial.status !== 'ready' || !options.hasSubscription || !readPage || !source) {
    throw new Error('Wait for the current conversation before loading its full output');
  }
  if (initial.loadingOmitted) return;
  options.setState({ ...initial, loadingOmitted: true, omittedError: undefined });
  options.notify();
  const isCurrent = () => options.isCurrent() && options.getState().loadingOmitted === true;
  const ctx = { target: options.target, source, readPage, isCurrent };
  try {
    const filled: NativeSessionEvent[] = [];
    for (const omission of unfilledOmissions(initial)) {
      const range = await fetchJournalRange(
        ctx,
        omission.after,
        omission.through,
        MAX_OMISSION_PAGES,
      );
      if (!range) return;
      const anchor = source.events.find((event) => event.sequence === omission.anchorSequence);
      filled.push(...omittedDeltas(anchor, range.events, source.session.nativeSessionId));
    }
    let metadata: NativeSessionReadResult | undefined;
    if (source.metadataOmitted) {
      metadata = await readPage({ ...options.target, after: source.cursor, limit: 1 });
      if (!isCurrent()) return;
      assertMatchingHistoricalPage(options.target, source, metadata);
    }
    const latest = options.getState();
    const current = latest.data;
    options.setState({
      ...latest,
      ...(filled.length
        ? { omittedEvents: dedupeConversationEventsBySequence(latest.omittedEvents, filled) }
        : {}),
      // A newer live page already replaced the request list this read describes.
      ...(metadata && current && current.metadataOmitted === source.metadataOmitted
        ? {
            data: {
              ...current,
              pendingRequests: metadata.pendingRequests,
              commands: metadata.commands,
              metadataOmitted: undefined,
            },
          }
        : {}),
      loadingOmitted: false,
    });
    options.notify();
  } catch (error) {
    if (!isCurrent()) return;
    if (isAuthDenialError(error)) {
      options.onAuthFailure(error);
      return;
    }
    options.setState({
      ...options.getState(),
      loadingOmitted: false,
      omittedError: error instanceof Error ? error.message : String(error),
    });
    options.notify();
  }
}
