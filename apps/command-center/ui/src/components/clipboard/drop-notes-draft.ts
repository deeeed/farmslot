import {
  describeDropFinding,
  type DropDomTarget,
  type DropLayoutEntry,
  dropLiteral,
  type DropNote,
  type DropNoteAnchor,
  type DropNoteIntent,
  dropNotesDelivery,
  type NativeSessionSendParams,
  type NativeSessionSendResult,
  notesLeftAfterSend,
} from '@farmslot/protocol';

import { getBrowserLocalStorage } from '../../utils/storage.js';

import {
  type DropAnnotationSubject,
  dropNotesSendParams,
  type DropNoteTargetOption,
  loadDropNotes,
  saveDropNotes,
} from './drop-annotations-model.js';

const HISTORY_MAX = 20;

type Subject = Pick<DropAnnotationSubject, 'drop' | 'surface'>;

/** The note being written. `sha256` is the version it is about, which a republish can leave behind. */
export interface DropNoteComposer {
  anchor: DropNoteAnchor;
  text: string;
  intent: DropNoteIntent;
  sha256: string;
  editingId?: string;
  /** The intent the edited note has: when it differs from `intent`, the reader chose another. */
  savedIntent?: DropNoteIntent;
}

/** The notes of one drop, saved in this browser as they change, with undo. */
export class DropNotesDraft {
  notes: DropNote[] = [];
  /** Where the draft is saved; empty keeps it in memory (no signed-in workspace). */
  storageKey = '';
  private history: DropNote[][] = [];

  constructor(private readonly onError: (message: string) => void) {}

  get canUndo(): boolean {
    return this.history.length > 0;
  }

  /** Opens the draft at `storageKey`. Without one, `keep` holds on to the notes in memory. */
  open(storageKey: string, keep: boolean): void {
    this.storageKey = storageKey;
    if (storageKey) this.reload();
    else if (!keep) this.notes = [];
    if (!keep) this.history = [];
  }

  /** Reads the saved draft again: another tab may have changed it. */
  reload(): void {
    this.notes = loadDropNotes(getBrowserLocalStorage(), this.storageKey);
    this.history = [];
  }

  commit(notes: DropNote[]): void {
    this.history = [...this.history.slice(1 - HISTORY_MAX), this.notes];
    this.notes = notes;
    this.save(this.storageKey, notes);
  }

  /** Adds the composer's note with `text`, or changes the one it edits. */
  write({ anchor, intent, sha256, editingId }: DropNoteComposer, text: string, subject: Subject) {
    const kept = this.notes.map((note) =>
      note.id === editingId ? { ...note, intent, text } : note,
    );
    if (editingId) return this.commit(kept);
    this.commit([
      ...kept,
      {
        ...anchor,
        id: crypto.randomUUID(),
        dropKey: subject.drop.slug ?? subject.drop.id,
        targetKind: anchor.dom ? 'html' : subject.surface,
        intent,
        text,
        createdAt: new Date().toISOString(),
        sha256,
      },
    ]);
  }

  /** Moves a note to where its target is in `version`. */
  reattach(id: string, dom: DropDomTarget, version: string): void {
    this.commit(
      this.notes.map((note) => (note.id === id ? { ...note, dom, sha256: version } : note)),
    );
  }

  undo(): boolean {
    const previous = this.history.pop();
    if (!previous) return false;
    this.notes = previous;
    this.save(this.storageKey, previous);
    return true;
  }

  /** Takes sent notes out of the draft they came from, which may no longer be the open one. */
  settle(storageKey: string, sent: ReadonlyMap<string, string>, shown: boolean): void {
    if (shown) {
      this.notes = notesLeftAfterSend(this.notes, sent);
      this.history = [];
      this.save(storageKey, this.notes);
    } else if (storageKey)
      this.save(
        storageKey,
        notesLeftAfterSend(loadDropNotes(getBrowserLocalStorage(), storageKey), sent),
      );
  }

  private save(storageKey: string, notes: readonly DropNote[]): void {
    const storage = getBrowserLocalStorage();
    if (!storageKey || !storage) return;
    try {
      saveDropNotes(storage, storageKey, notes);
    } catch (error) {
      // The notes stay in this view, so only their saving failed; the reader is told.
      const reason = error instanceof Error ? error.message : String(error);
      this.onError(`Notes are not saved in this browser: ${reason}`);
    }
  }
}

/** Layout findings as notes to edit, each about the version it was measured on. */
export function notesFromFindings(
  dropKey: string,
  entries: readonly DropLayoutEntry[],
): DropNote[] {
  return entries.map(({ key, finding, sha256 }) => ({
    id: crypto.randomUUID(),
    dropKey,
    targetKind: 'html',
    dom: finding.target,
    finding: key,
    intent: 'change',
    text: describeDropFinding(finding, dropLiteral),
    createdAt: new Date().toISOString(),
    sha256,
  }));
}

export type SendNotes = (params: NativeSessionSendParams) => Promise<NativeSessionSendResult>;

/**
 * Sends whose receipt never came, per draft: sending the same review to the same session again
 * reuses the command id, which the gateway deduplicates. Kept for this page's lifetime.
 */
const unconfirmedSends = new Map<string, { commandId: string; fingerprint: string }>();

/** Queues a review in a session. Returns why it did not arrive, or undefined once it did. */
export async function deliverDropNotes(
  sendNotes: SendNotes,
  draftKey: string,
  target: DropNoteTargetOption,
  message: string,
): Promise<string | undefined> {
  const fingerprint = `${target.key}\n${message}`;
  const prior = unconfirmedSends.get(draftKey);
  const commandId = prior?.fingerprint === fingerprint ? prior.commandId : crypto.randomUUID();
  unconfirmedSends.set(draftKey, { commandId, fingerprint });
  try {
    const receipt = await sendNotes(dropNotesSendParams(target, commandId, message));
    const delivery = dropNotesDelivery(receipt);
    if (delivery === 'unconfirmed')
      return 'Not confirmed yet. Your notes are kept; sending again will not duplicate it.';
    unconfirmedSends.delete(draftKey);
    return delivery === 'refused'
      ? 'Not delivered: the session refused the message. Your notes are kept.'
      : undefined;
  } catch (error) {
    // No receipt either way: the reader keeps the notes, and a retry reuses the command id.
    const reason = error instanceof Error ? error.message : String(error);
    return `Not confirmed: ${reason}. Your notes are kept; sending again will not duplicate it.`;
  }
}
