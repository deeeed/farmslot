import { nativeTimeline, type NativeTimelineEntry } from './client-cache/native-history.js';
import {
  type CardReceiptLookup,
  extractConversationArtifacts,
} from './native-session-models/artifacts.js';
import {
  type NativeSessionEvent,
  NativeSessionEventTypes,
  type NativeSessionInfo,
} from './rpc/native-session.js';
import { type NativeInteractiveCard, parseInteractiveCards } from './interactive-cards.js';

export interface CopilotAlertEvent {
  id: string;
  kind: 'reply' | 'card';
  title: string;
  body: string;
  sessionId: string;
}

export interface CopilotConversationSnapshotInput {
  session: Pick<NativeSessionInfo, 'id' | 'state'> &
    Partial<Pick<NativeSessionInfo, 'executionNodeId'>>;
  events: readonly NativeSessionEvent[];
}

const ACTIVE_SESSION_STATES = new Set<NativeSessionInfo['state']>([
  'starting',
  'running',
  'waiting',
]);

const MAX_TRACKED_KEYS = 200;

function truncatePreview(text: string, maxLength = 140): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

function summarizeCard(card: NativeInteractiveCard): string {
  if (typeof card.detail === 'string' && card.detail.trim()) {
    return truncatePreview(card.detail);
  }
  if ('summary' in card && typeof card.summary === 'string' && card.summary.trim()) {
    return truncatePreview(card.summary);
  }
  if ('questions' in card && Array.isArray(card.questions) && card.questions[0]?.prompt) {
    return truncatePreview(card.questions[0].prompt);
  }
  return 'Interactive card ready in Co-Pilot';
}

function cardIdentity(card: NativeInteractiveCard, index: number): string {
  const id = card.id?.trim();
  if (id) return id;
  return `${card.kind}:${card.title?.trim() || 'card'}:${index}`;
}

function latestTurnEvents(events: readonly NativeSessionEvent[]): readonly NativeSessionEvent[] {
  let startIndex = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const type = events[i]?.type;
    if (
      type === NativeSessionEventTypes.TURN_STARTED ||
      type === NativeSessionEventTypes.COMMAND_SUBMITTED
    ) {
      startIndex = i;
      break;
    }
  }
  return events.slice(startIndex);
}

function extractAssistantText(events: readonly NativeSessionEvent[]): {
  plainText: string;
  cards: NativeInteractiveCard[];
  lastTextSequence: number;
} {
  let rawText = '';
  let lastTextSequence = 0;
  for (const event of events) {
    if (event.type === NativeSessionEventTypes.TEXT_DELTA && typeof event.text === 'string') {
      rawText += event.text;
      if (event.sequence > lastTextSequence) lastTextSequence = event.sequence;
    }
  }
  if (!rawText) {
    return { plainText: '', cards: [], lastTextSequence };
  }
  const cards: NativeInteractiveCard[] = [];
  const textParts: string[] = [];
  for (const segment of parseInteractiveCards(rawText)) {
    if (segment.type === 'card') {
      cards.push(segment.card);
    } else if (segment.text.trim()) {
      textParts.push(segment.text);
    }
  }
  return {
    plainText: textParts.join(' ').trim(),
    cards,
    lastTextSequence,
  };
}

function collectAllCardIds(events: readonly NativeSessionEvent[]): Set<string> {
  const ids = new Set<string>();
  let chunk = '';
  const flush = () => {
    if (!chunk) return;
    let index = 0;
    for (const segment of parseInteractiveCards(chunk)) {
      if (segment.type === 'card') {
        ids.add(cardIdentity(segment.card, index));
        index += 1;
      }
    }
    chunk = '';
  };
  for (const event of events) {
    if (event.type === NativeSessionEventTypes.TEXT_DELTA && typeof event.text === 'string') {
      chunk += event.text;
    } else if (
      event.type === NativeSessionEventTypes.TURN_STARTED ||
      event.type === NativeSessionEventTypes.COMMAND_SUBMITTED ||
      event.type === NativeSessionEventTypes.TURN_COMPLETED
    ) {
      flush();
    }
  }
  flush();
  return ids;
}

/**
 * True while Co-Pilot waits on the operator: a pending approval or question (`waiting`), or a
 * decision card anywhere in the conversation that is still open. A card closes when the operator
 * answers or dismisses it (its receipt in `cardReceipts`, keyed like the transcript's card keys),
 * when a later user turn carries its formatted reply, or when a later card with the same `id`
 * replaces it. Queued worker callbacks and other plain turns never close a card.
 */
export function copilotConversationNeedsAttention(
  snapshot: CopilotConversationSnapshotInput,
  cardReceipts?: CardReceiptLookup,
  previous?: readonly NativeTimelineEntry[],
): boolean {
  if (snapshot.session.state === 'waiting') return true;
  return hasOpenDecisionCard(timelineOf(snapshot, previous), snapshot, cardReceipts);
}

function timelineOf(
  snapshot: CopilotConversationSnapshotInput,
  previous?: readonly NativeTimelineEntry[],
): NativeTimelineEntry[] {
  return nativeTimeline([...snapshot.events], previous, { includeThinking: true });
}

function sessionScopeOf(snapshot: CopilotConversationSnapshotInput): string {
  return `${snapshot.session.executionNodeId ?? 'local'}:${snapshot.session.id}`;
}

function hasOpenDecisionCard(
  entries: readonly NativeTimelineEntry[],
  snapshot: CopilotConversationSnapshotInput,
  cardReceipts?: CardReceiptLookup,
): boolean {
  return extractConversationArtifacts(entries, {
    sessionScope: sessionScopeOf(snapshot),
    cardReceipts,
  }).some((item) => item.decisionState === 'open');
}

const CARDLESS_STREAM_EVENT_TYPES = new Set<string>([
  NativeSessionEventTypes.TEXT_DELTA,
  NativeSessionEventTypes.THINKING_DELTA,
  NativeSessionEventTypes.TOOL_OUTPUT_DELTA,
]);

/**
 * True when `events` only appends streamed chunks to the `seenLength` events already evaluated,
 * and none of them can close a card fence: a card needs a backtick in assistant text to complete.
 */
function appendsOnlyCardlessChunks(
  events: readonly NativeSessionEvent[],
  seenLength: number,
  seenLastSequence: number | undefined,
): boolean {
  if (events.length < seenLength || events[seenLength - 1]?.sequence !== seenLastSequence)
    return false;
  for (let i = seenLength; i < events.length; i += 1) {
    const event = events[i]!;
    if (!CARDLESS_STREAM_EVENT_TYPES.has(event.type)) return false;
    if (event.type === NativeSessionEventTypes.TEXT_DELTA && event.text?.includes('`'))
      return false;
  }
  return true;
}

/**
 * Shared pure state-transition tracker detecting live Co-Pilot reply completions
 * and newly emitted interactive cards across Command Center and Companion while
 * staying silent on initial hydration snapshots and reconnect replays.
 */
export class CopilotConversationAlertTracker {
  private sessionId?: string;
  private hydrated = false;
  private hydratedMaxSequence = 0;
  private lastSessionState?: NativeSessionInfo['state'];
  private lastSeenSequence = 0;
  private notifiedTurns = new Set<string>();
  private notifiedCards = new Set<string>();
  private timeline: NativeTimelineEntry[] = [];
  private attention?: {
    scope: string;
    cardReceipts?: CardReceiptLookup;
    length: number;
    lastSequence?: number;
    open: boolean;
  };

  reset(): void {
    this.sessionId = undefined;
    this.hydrated = false;
    this.hydratedMaxSequence = 0;
    this.lastSessionState = undefined;
    this.lastSeenSequence = 0;
    this.notifiedTurns.clear();
    this.notifiedCards.clear();
    this.timeline = [];
    this.attention = undefined;
  }

  private remember(set: Set<string>, key: string): boolean {
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > MAX_TRACKED_KEYS) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
    return true;
  }

  /**
   * Like `copilotConversationNeedsAttention`, reusing the previous snapshot's timeline entries.
   * Streamed chunks that cannot complete a card keep the last answer without rebuilding the
   * timeline, so pass the same `cardReceipts` object until the receipts change.
   */
  needsAttention(
    snapshot: CopilotConversationSnapshotInput,
    cardReceipts?: CardReceiptLookup,
  ): boolean {
    if (snapshot.session.state === 'waiting') return true;
    const { events } = snapshot;
    const scope = sessionScopeOf(snapshot);
    const last = this.attention;
    const lastSequence = events.at(-1)?.sequence;
    if (
      last?.scope === scope &&
      last.cardReceipts === cardReceipts &&
      appendsOnlyCardlessChunks(events, last.length, last.lastSequence)
    ) {
      last.length = events.length;
      last.lastSequence = lastSequence;
      return last.open;
    }
    this.timeline = timelineOf(snapshot, this.timeline);
    const open = hasOpenDecisionCard(this.timeline, snapshot, cardReceipts);
    this.attention = { scope, cardReceipts, length: events.length, lastSequence, open };
    return open;
  }

  observe(snapshot: CopilotConversationSnapshotInput, ready: boolean): CopilotAlertEvent[] {
    if (!ready) return [];
    const { session, events } = snapshot;
    const maxSeq = events.reduce((max, event) => (event.sequence > max ? event.sequence : max), 0);

    if (!this.hydrated || this.sessionId !== session.id) {
      this.sessionId = session.id;
      this.hydrated = true;
      this.hydratedMaxSequence = maxSeq;
      this.lastSessionState = session.state;
      this.lastSeenSequence = maxSeq;
      this.notifiedTurns.clear();
      this.notifiedCards.clear();
      for (const cid of collectAllCardIds(events)) {
        this.notifiedCards.add(`${session.id}:${cid}`);
      }
      return [];
    }

    const prevState = this.lastSessionState;
    const prevSeq = this.lastSeenSequence;
    this.lastSessionState = session.state;
    if (maxSeq > this.lastSeenSequence) {
      this.lastSeenSequence = maxSeq;
    }

    const newEvents = events.filter((event) => event.sequence > prevSeq);
    const turnSlice = latestTurnEvents(events);
    const extracted = extractAssistantText(turnSlice);
    const alerts: CopilotAlertEvent[] = [];

    const completedEvent = [...newEvents]
      .reverse()
      .find(
        (event) =>
          event.type === NativeSessionEventTypes.TURN_COMPLETED && event.status !== 'interrupted',
      );
    const turnStartEvent = turnSlice.find(
      (event) =>
        event.type === NativeSessionEventTypes.TURN_STARTED ||
        event.type === NativeSessionEventTypes.COMMAND_SUBMITTED,
    );
    const turnIdentity =
      completedEvent?.turnId ||
      completedEvent?.commandId ||
      turnStartEvent?.turnId ||
      turnStartEvent?.commandId ||
      `seq-${extracted.lastTextSequence}`;
    const turnKey = `${session.id}:${turnIdentity}`;

    // 1. Newly emitted interactive cards (fire immediately even while turn is still finishing).
    for (const [index, card] of extracted.cards.entries()) {
      const cid = cardIdentity(card, index);
      const cardKey = `${session.id}:${cid}`;
      if (this.remember(this.notifiedCards, cardKey)) {
        alerts.push({
          id: `copilot:card:${session.id}:${cid}`,
          kind: 'card',
          title: card.title?.trim() || 'Co-Pilot card ready',
          body: summarizeCard(card),
          sessionId: session.id,
        });
      }
    }

    if (alerts.length > 0 && extracted.lastTextSequence > 0) {
      this.remember(this.notifiedTurns, turnKey);
    }

    // 2. Turn completed or transitioned from active/streaming to idle with a post-hydration reply.
    const becameIdle =
      prevState !== undefined && ACTIVE_SESSION_STATES.has(prevState) && session.state === 'idle';
    const hasPostHydrationText = extracted.lastTextSequence > this.hydratedMaxSequence;

    if ((completedEvent || becameIdle) && hasPostHydrationText) {
      if (
        alerts.length === 0 &&
        extracted.plainText &&
        this.remember(this.notifiedTurns, turnKey)
      ) {
        alerts.push({
          id: `copilot:reply:${session.id}:${turnIdentity}`,
          kind: 'reply',
          title: 'Co-Pilot replied',
          body: truncatePreview(extracted.plainText),
          sessionId: session.id,
        });
      }
    }

    return alerts;
  }
}
