import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import type {
  InteractiveCardReceipt,
  InteractiveDispatchCard,
  NativeSessionEvent,
  VisualCardAnnotation,
} from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { nativeSessionScope } from './native-conversation-controller-helpers';

export interface PendingVisualSelection {
  selector: string;
  tagName: string;
  textSnippet: string;
}

export interface TrackedVisualAnnotation extends VisualCardAnnotation {
  localId: number;
}

/** What the reader entered in a card and has not sent. A field never touched is absent. */
export interface CardDraft {
  /** Picked option labels and typed answers, by question ID. */
  selectedOptions?: ReadonlyMap<string, string[]>;
  customInputs?: ReadonlyMap<string, string>;
  gateNote?: string;
  confirmNote?: string;
  project?: string;
  task?: string;
  flow?: string;
  machine?: string;
  slot?: string;
  dispatchPicker?: ReviewDispatchViewModel;
  annotateMode?: boolean;
  pendingSelection?: PendingVisualSelection | null;
  pendingNote?: string;
  annotations?: readonly TrackedVisualAnnotation[];
  /** The number the last pinned annotation got. */
  lastAnnotationId?: number;
  /** Annotations in a queued reply, kept until it is delivered; `shown` once the card showed it queued. */
  queuedPins?: { ids: ReadonlySet<number>; shown: boolean };
  submitting?: boolean;
  error?: string;
}

const NO_DRAFT: CardDraft = {};

/**
 * The unsent card drafts of one conversation. The transcript list unmounts a card as soon as it
 * scrolls away, so a draft cannot live in the card itself.
 */
export class CardDrafts {
  private readonly drafts = new Map<string, CardDraft>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  read(key: string): CardDraft {
    return this.drafts.get(key) ?? NO_DRAFT;
  }

  update(key: string, change: (draft: CardDraft) => CardDraft): void {
    this.drafts.set(key, { ...this.read(key), ...change(this.read(key)) });
    this.changed();
  }

  clear(key: string): void {
    if (this.drafts.delete(key)) this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

const CardDraftsContext = createContext<CardDrafts | null>(null);

export const CardDraftsProvider = CardDraftsContext.Provider;

const NO_SESSION = nativeSessionScope(undefined);

/**
 * The drafts of the open conversation; another conversation starts with none. A session that is
 * briefly unknown (a reconnect) is not another conversation.
 */
export function useCardDrafts(cardSessionScope: string): CardDrafts {
  const kept = useRef<{ scope: string; drafts: CardDrafts }>(undefined);
  if (
    !kept.current ||
    (cardSessionScope !== NO_SESSION && kept.current.scope !== cardSessionScope)
  ) {
    kept.current = { scope: cardSessionScope, drafts: new CardDrafts() };
  }
  return kept.current.drafts;
}

/** One card's draft. Outside a transcript the card keeps it itself. */
export function useCardDraft(key: string) {
  const shared = useContext(CardDraftsContext);
  const [own] = useState(() => new CardDrafts());
  const drafts = shared ?? own;
  const read = () => drafts.read(key);
  const draft = useSyncExternalStore(drafts.subscribe, read, read);
  const updateDraft = useCallback(
    (change: CardDraft | ((draft: CardDraft) => CardDraft)) =>
      drafts.update(key, typeof change === 'function' ? change : () => change),
    [drafts, key],
  );
  const clearDraft = useCallback(() => drafts.clear(key), [drafts, key]);
  /** `readDraft` gives the latest draft to a handler that waited. */
  return { draft, readDraft: read, updateDraft, clearDraft };
}

/** The picked options after one press: a toggle where several may be picked, a replacement otherwise. */
export function pickOption(
  picked: CardDraft['selectedOptions'],
  question: { id: string; multiSelect?: boolean },
  label: string,
): Map<string, string[]> {
  const next = new Map(picked);
  const current = next.get(question.id) ?? [];
  if (!question.multiSelect) next.set(question.id, [label]);
  else if (current.includes(label))
    next.set(
      question.id,
      current.filter((value) => value !== label),
    );
  else next.set(question.id, [...current, label]);
  return next;
}

export function withEntry<T>(
  entries: ReadonlyMap<string, T> | undefined,
  key: string,
  value: T,
): Map<string, T> {
  return new Map(entries).set(key, value);
}

export function withoutEntry<T>(
  entries: ReadonlyMap<string, T> | undefined,
  key: string,
): Map<string, T> {
  const next = new Map(entries);
  next.delete(key);
  return next;
}

/** The fields of a dispatch card: what the reader entered, or what the card proposes. */
export function dispatchFields(card: InteractiveDispatchCard | undefined, draft: CardDraft) {
  const field = (name: 'project' | 'task' | 'flow' | 'machine' | 'slot') =>
    draft[name] ?? card?.[name] ?? '';
  return {
    project: field('project'),
    task: field('task'),
    flow: field('flow'),
    machine: field('machine'),
    slot: field('slot'),
  };
}

type RequestQuestions = NonNullable<NonNullable<NativeSessionEvent['request']>['questions']>;

/** The picked options of one question. */
export function pickedOptions(draft: CardDraft, questionId: string): readonly string[] {
  return draft.selectedOptions?.get(questionId) ?? [];
}

const NO_ANNOTATIONS: readonly TrackedVisualAnnotation[] = [];

/** What the reader entered in a visual card, with what they did not touch filled in. */
export function visualDraft(draft: CardDraft) {
  return {
    annotateMode: draft.annotateMode ?? false,
    pendingSelection: draft.pendingSelection ?? null,
    pendingNote: draft.pendingNote ?? '',
    annotations: draft.annotations ?? NO_ANNOTATIONS,
    lastAnnotationId: draft.lastAnnotationId ?? 0,
  };
}

/** The answers in progress to a runner's request. */
export function useRequestDraft({ generation, request }: NativeSessionEvent) {
  return useCardDraft(`request:${generation}:${request?.id}`);
}

/** The answers to a runner's questions, by question ID: a typed one replaces the picked ones. */
export function requestAnswers(
  questions: RequestQuestions,
  { selectedOptions, customInputs }: CardDraft,
): Record<string, string[]> {
  return Object.fromEntries(
    questions.map(({ id }) => {
      const custom = customInputs?.get(id)?.trim();
      return [id, custom ? [custom] : (selectedOptions?.get(id) ?? [])];
    }),
  );
}

/** A visual card still holds pins or a selection that `sentIds` does not cover. */
export function hasUnsentPins(draft: CardDraft, sentIds: ReadonlySet<number>): boolean {
  const { annotations, pendingSelection } = visualDraft(draft);
  return pendingSelection !== null || annotations.some(({ localId }) => !sentIds.has(localId));
}

/** A visual card's draft once some pins were sent: later pins stay, and annotating with them. */
export function draftWithoutSent(draft: CardDraft, sentIds: ReadonlySet<number>): CardDraft {
  const { annotations, annotateMode } = visualDraft(draft);
  return {
    annotations: annotations.filter(({ localId }) => !sentIds.has(localId)),
    annotateMode: annotateMode && hasUnsentPins(draft, sentIds),
    queuedPins: undefined,
  };
}

/**
 * What a card's receipt does to its queued pins: a delivered reply drops them, one that came back
 * undelivered leaves them to send again. A draft changes ahead of the receipt, so an older receipt
 * counts only on a card that just appeared (`fresh`), or once the queued one was shown.
 */
export function settleQueuedPins(
  { queuedPins, ...draft }: CardDraft,
  phase: InteractiveCardReceipt['phase'] | undefined,
  fresh: boolean,
): CardDraft | undefined {
  if (!queuedPins) return undefined;
  if (phase === 'queued')
    return queuedPins.shown ? undefined : { queuedPins: { ...queuedPins, shown: true } };
  if (!fresh && !queuedPins.shown) return undefined;
  return phase === 'submitted'
    ? draftWithoutSent(draft, queuedPins.ids)
    : { queuedPins: undefined };
}
