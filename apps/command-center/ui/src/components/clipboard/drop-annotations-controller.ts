import type { LitElement, ReactiveController } from 'lit';

import {
  Methods,
  type NativeSessionListResult,
  type NativeSessionSendParams,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../resource-cache.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { type BrowserStorageLike, getBrowserLocalStorage } from '../../utils/storage.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  blockTrigger,
  type DropNoteTrigger,
  DropOverlayGesture,
  markNotedBlocks,
  selectionTrigger,
} from './drop-annotations-dom.js';
import {
  type DropAnnotationSubject,
  type DropAnnotationSurface,
  type DropNote,
  type DropNoteAnchor,
  dropNotesDelivery,
  dropNotesSendParams,
  dropNotesStorageKey,
  type DropNoteTarget,
  dropNoteTargets,
  formatDropNotesMessage,
  isStaleNote,
  loadDropNotes,
  notesLeftAfterSend,
  saveDropNotes,
} from './drop-annotations-model.js';

export type DropAnnotateMode = 'off' | 'pin' | 'box';
/**
 * Sends whose receipt never came, per draft: sending the same review to the same session again
 * reuses the command id, which the gateway deduplicates. Kept for this page's lifetime.
 */
const unconfirmedSends = new Map<string, { commandId: string; fingerprint: string }>();

type SendNotes = (params: NativeSessionSendParams) => Promise<NativeSessionSendResult>;

const NOTICE_MS = 2000;
const HISTORY_MAX = 20;
const FLASH_MS = 1400;

/**
 * Review notes on one drop: the draft (saved per drop), the note being written, the annotate mode,
 * and sending the review to a Farmslot Chat session. Shared by the Drops page and the preview
 * beside Chat.
 */
export class DropAnnotationsController implements ReactiveController {
  active = false;
  shape: 'pin' | 'box' = 'pin';
  notes: DropNote[] = [];
  composer: { anchor: DropNoteAnchor; text: string; editingId?: string } | null = null;
  trigger: DropNoteTrigger | null = null;
  /** The pin or box being drawn on the overlay layer. */
  readonly gesture = new DropOverlayGesture();
  trayOpen = true;
  targetKey = '';
  sending = false;
  error = '';
  notice = '';
  activeId = '';
  /** The chat the preview sits beside; a review goes there unless the drop's author is live. */
  defaultTarget?: DropNoteTarget;

  private subject?: DropAnnotationSubject;
  private subjectKey = '';
  /** Where this drop's draft is saved; empty keeps it in memory (no signed-in workspace). */
  private storageKey = '';
  private history: DropNote[][] = [];
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private readonly sessions: ResourceQueryController<NativeSessionListResult>;

  constructor(
    private readonly host: LitElement,
    private readonly sendNotes: SendNotes = (params) =>
      gateway.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, params),
  ) {
    host.addController(this);
    this.sessions = new ResourceQueryController<NativeSessionListResult>(host);
  }

  hostConnected(): void {
    const owner = getResourceNativeOwnerId();
    this.sessions.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
    // Capture, registered before any fullscreen frame inside the host: a note or annotate mode
    // closes on Escape before the fullscreen preview around it does.
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('storage', this.onStorage);
    document.addEventListener('selectionchange', this.onSelectionChange);
  }

  hostDisconnected(): void {
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('storage', this.onStorage);
    document.removeEventListener('selectionchange', this.onSelectionChange);
    clearTimeout(this.noticeTimer);
  }

  hostUpdated(): void {
    if (this.subject?.surface === 'markdown')
      markNotedBlocks(this.host.renderRoot, this.currentNotes);
  }

  /** Annotate mode is on, or a note is being written: marks show and stay put. */
  get annotating(): boolean {
    return this.active || Boolean(this.composer);
  }

  get mode(): DropAnnotateMode {
    return this.active ? this.shape : 'off';
  }

  get surface(): DropAnnotationSurface | undefined {
    return this.subject?.surface;
  }

  get version(): string {
    return this.subject?.drop.artifact.sha256 ?? '';
  }

  /** Follows the previewed drop; another drop (or version) loads its own draft. */
  setSubject(subject: DropAnnotationSubject | undefined): void {
    const key = subject
      ? `${subject.drop.id}:${subject.drop.artifact.sha256}:${subject.surface}`
      : '';
    this.subject = subject;
    if (key === this.subjectKey) return;
    this.subjectKey = key;
    const scope = getResourceWorkspaceKey();
    this.storageKey = subject && scope ? dropNotesStorageKey(scope, subject.drop.id) : '';
    this.notes = this.storageKey ? loadDropNotes(getBrowserLocalStorage(), this.storageKey) : [];
    this.history = [];
    this.targetKey = '';
    this.active = false;
    this.composer = null;
    this.trigger = null;
    this.gesture.reset();
    this.error = '';
    this.activeId = '';
  }

  get targets() {
    return dropNoteTargets(
      this.sessions.state.data?.sessions ?? [],
      this.subject?.drop.source,
      this.defaultTarget,
    );
  }

  /** The chosen session, else the author or the chat beside; never a guess among the others. */
  get target() {
    const { options, preferred } = this.targets;
    if (this.targetKey) return options.find((option) => option.key === this.targetKey);
    return options.find((option) => option.key === preferred);
  }

  get message(): string {
    const subject = this.subject;
    if (!subject) return '';
    return formatDropNotesMessage({
      title: subject.title,
      slug: subject.drop.slug,
      url: subject.url,
      notes: this.notes,
      version: this.version,
    });
  }

  /** Notes drawn on the current version: pins and boxes, or marked blocks. */
  get currentNotes(): Array<{ note: DropNote; number: number }> {
    return this.notes
      .map((note, index) => ({ note, number: index + 1 }))
      .filter(({ note }) => !isStaleNote(note, this.version));
  }

  toggle(): void {
    this.active = !this.active;
    this.trigger = null;
    this.gesture.reset();
    if (this.active) this.trayOpen = true;
    this.host.requestUpdate();
  }

  setShape(shape: 'pin' | 'box'): void {
    this.shape = shape;
    this.host.requestUpdate();
  }

  begin(anchor: DropNoteAnchor): void {
    this.composer = { anchor, text: '' };
    this.trigger = null;
    this.trayOpen = true;
    this.error = '';
    this.host.requestUpdate();
    void this.focus('[data-dn="composer"]');
  }

  edit(id: string): void {
    const note = this.notes.find((entry) => entry.id === id);
    if (!note) return;
    this.composer = { anchor: note, text: note.text, editingId: id };
    this.trayOpen = true;
    this.host.requestUpdate();
    void this.focus('[data-dn="composer"]');
  }

  cancel(): void {
    this.composer = null;
    this.host.requestUpdate();
    void this.focus('[data-testid="dn-tray-toggle"]');
  }

  save(text: string): void {
    const composer = this.composer;
    const subject = this.subject;
    if (!composer || !subject || !text.trim()) return;
    const editing = composer.editingId;
    this.commit(
      editing
        ? this.notes.map((note) => (note.id === editing ? { ...note, text: text.trim() } : note))
        : [
            ...this.notes,
            {
              ...composer.anchor,
              id: crypto.randomUUID(),
              dropKey: subject.drop.slug ?? subject.drop.id,
              targetKind: subject.surface,
              text: text.trim(),
              createdAt: new Date().toISOString(),
              sha256: this.version,
            },
          ],
    );
    this.composer = null;
    this.host.requestUpdate();
    void this.focus('[data-testid="dn-tray-toggle"]');
  }

  remove(id: string): void {
    this.commit(this.notes.filter((note) => note.id !== id));
    if (this.composer?.editingId === id) this.composer = null;
    this.host.requestUpdate();
  }

  get canUndo(): boolean {
    return this.history.length > 0;
  }

  undo(): void {
    const previous = this.history.pop();
    if (!previous) return;
    this.notes = previous;
    this.dropOrphanEditor();
    this.persist();
    this.host.requestUpdate();
  }

  /** Scrolls to a note's block, or highlights its pin. */
  jumpTo(id: string): void {
    this.activeId = id;
    const note = this.notes.find((entry) => entry.id === id);
    if (note?.blockIndex !== undefined && !isStaleNote(note, this.version)) {
      const block = this.host.renderRoot.querySelector('.md-doc-rendered:not([hidden])')?.children[
        note.blockIndex
      ];
      if (block instanceof HTMLElement) {
        block.scrollIntoView({ block: 'center', behavior: 'smooth' });
        block.dataset.dnFlash = '';
        setTimeout(() => delete block.dataset.dnFlash, FLASH_MS);
      }
    }
    this.host.requestUpdate();
  }

  selectTarget(key: string): void {
    this.targetKey = key;
    this.host.requestUpdate();
  }

  toggleTray(): void {
    this.trayOpen = !this.trayOpen;
    this.host.requestUpdate();
  }

  async copy(): Promise<void> {
    try {
      await copyTextToClipboard(this.message);
      this.flash('Copied as Markdown');
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.host.requestUpdate();
    }
  }

  /**
   * Queues the review in the chosen session. Only notes sent unedited leave the draft, and only
   * once the receipt says the session took it. An unconfirmed send keeps its command id (also
   * across drops), so sending the same review again cannot deliver it twice.
   */
  async send(): Promise<void> {
    const target = this.target;
    const key = this.subjectKey;
    const storageKey = this.storageKey;
    if (!key || this.sending || this.composer || this.notes.length === 0) return;
    if (!target) {
      this.error = 'Choose a Farmslot Chat session to send to.';
      this.host.requestUpdate();
      return;
    }
    const message = this.message;
    const attemptKey = storageKey || key;
    const fingerprint = `${target.key}\n${message}`;
    const prior = unconfirmedSends.get(attemptKey);
    const commandId = prior?.fingerprint === fingerprint ? prior.commandId : crypto.randomUUID();
    unconfirmedSends.set(attemptKey, { commandId, fingerprint });
    const sent = new Map(this.notes.map((note) => [note.id, note.text]));
    const shown = () => this.subjectKey === key;
    this.sending = true;
    this.error = '';
    this.host.requestUpdate();
    try {
      const delivery = dropNotesDelivery(
        await this.sendNotes(dropNotesSendParams(target, commandId, message)),
      );
      if (delivery !== 'unconfirmed') unconfirmedSends.delete(attemptKey);
      if (delivery !== 'delivered') {
        if (shown())
          this.error =
            delivery === 'refused'
              ? 'Not delivered: the session refused the message. Your notes are kept.'
              : 'Not confirmed yet. Your notes are kept; sending again will not duplicate it.';
        return;
      }
      if (shown()) {
        this.commit(notesLeftAfterSend(this.notes, sent));
        this.history = [];
      } else {
        // Another drop opened meanwhile; the sent notes still leave the draft they came from.
        const storage = getBrowserLocalStorage();
        if (storage && storageKey)
          this.write(
            storage,
            storageKey,
            notesLeftAfterSend(loadDropNotes(storage, storageKey), sent),
          );
      }
      this.flash(`Sent ${sent.size} ${sent.size === 1 ? 'note' : 'notes'} to ${target.label}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (shown())
        this.error = `Not confirmed: ${reason}. Your notes are kept; sending again will not duplicate it.`;
    } finally {
      this.sending = false;
      this.host.requestUpdate();
    }
  }

  /** Offers a note on the block under the pointer, beside its left edge. */
  hoverBlock(event: Event, wrapper: Element): void {
    if (!this.active || this.composer || this.trigger?.label === 'Add note') return;
    const trigger = blockTrigger(event.target, wrapper);
    if (!trigger || this.trigger?.anchor.blockIndex === trigger.anchor.blockIndex) return;
    this.trigger = trigger;
    this.host.requestUpdate();
  }

  /** Offers a note on the text just selected, under the selection. */
  checkSelection(wrapper: Element): void {
    if (!this.active || this.composer) return;
    const trigger = selectionTrigger(this.host.renderRoot, wrapper);
    // A dismissed selection takes its `Add note` with it.
    if (!trigger) {
      if (this.trigger?.label === 'Add note') this.hideTrigger();
      return;
    }
    this.trigger = trigger;
    this.host.requestUpdate();
  }

  hideTrigger(): void {
    if (!this.trigger) return;
    this.trigger = null;
    this.host.requestUpdate();
  }

  pointerDown(event: PointerEvent): void {
    if (!this.active || this.composer) return;
    if (this.gesture.start(event, this.shape)) this.host.requestUpdate();
  }

  pointerMove(event: PointerEvent): void {
    if (this.gesture.move(event)) this.host.requestUpdate();
  }

  pointerUp(event: PointerEvent): void {
    const region = this.gesture.end(event);
    if (region) this.begin({ region });
  }

  /** A cancelled touch, or capture lost to the page, drops the half-drawn mark. */
  pointerCancel(event: PointerEvent): void {
    if (this.gesture.cancel(event)) this.host.requestUpdate();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || (!this.composer && !this.active)) return;
    if (!event.composedPath().includes(this.host)) return;
    event.stopImmediatePropagation();
    if (this.composer) this.cancel();
    else this.toggle();
  };

  private commit(notes: DropNote[]): void {
    this.history = [...this.history.slice(1 - HISTORY_MAX), this.notes];
    this.notes = notes;
    this.persist();
  }

  private persist(): void {
    const storage = getBrowserLocalStorage();
    if (this.storageKey && storage) this.write(storage, this.storageKey, this.notes);
  }

  private write(storage: BrowserStorageLike, key: string, notes: readonly DropNote[]): void {
    try {
      saveDropNotes(storage, key, notes);
    } catch (error) {
      // The notes stay in this view, so only their saving failed; the reader is told.
      const reason = error instanceof Error ? error.message : String(error);
      this.error = `Notes are not saved in this browser: ${reason}`;
    }
  }

  /** Touch handles and keyboard selection move the selection without a mouseup. */
  private readonly onSelectionChange = (): void => {
    const wrapper = this.active && this.host.renderRoot.querySelector('.dn-md');
    if (wrapper) this.checkSelection(wrapper);
  };

  /** Another tab changed this drop's draft: show it, so neither tab overwrites the other. */
  private readonly onStorage = (event: StorageEvent): void => {
    if (!this.storageKey || event.key !== this.storageKey) return;
    this.notes = loadDropNotes(getBrowserLocalStorage(), this.storageKey);
    this.history = [];
    this.dropOrphanEditor();
    this.host.requestUpdate();
  };

  /** An editor whose note is gone (undo, another tab) would save into nothing. */
  private dropOrphanEditor(): void {
    const editing = this.composer?.editingId;
    if (editing && !this.notes.some((note) => note.id === editing)) this.composer = null;
  }

  private flash(notice: string): void {
    this.notice = notice;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice = '';
      this.host.requestUpdate();
    }, NOTICE_MS);
    this.host.requestUpdate();
  }

  /** Keeps focus inside the preview, so Escape and Cmd/Ctrl+Enter keep reaching it. */
  private async focus(selector: string): Promise<void> {
    await this.host.updateComplete;
    this.host.renderRoot.querySelector<HTMLElement>(selector)?.focus();
  }
}
