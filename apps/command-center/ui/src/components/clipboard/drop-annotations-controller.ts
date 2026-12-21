import type { LitElement, ReactiveController } from 'lit';

import {
  type DropDomTarget,
  type DropLayoutEntry,
  type DropNote,
  type DropNoteAnchor,
  dropNotesStorageKey,
  formatDropNotesMessage,
  isStaleDropNote,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../resource-cache.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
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
  type DropNoteTarget,
  dropNoteTargets,
} from './drop-annotations-model.js';
import {
  deliverDropNotes,
  DropNotesDraft,
  notesFromFindings,
  type SendNotes,
} from './drop-notes-draft.js';
import { DropReviewController } from './drop-review-controller.js';

export type DropNoteShape = 'pin' | 'box' | 'inspect';

const NOTICE_MS = 2000;
const FLASH_MS = 1400;

/**
 * Review notes on one drop: the draft (saved per drop), the note being written, the annotate mode,
 * and sending the review to a Farmslot Chat session. Shared by the Drops page and the preview
 * beside Chat.
 */
export class DropAnnotationsController implements ReactiveController {
  active = false;
  shape: DropNoteShape = 'pin';
  /** `sha256` is the version the note is about, which a republish can leave behind. */
  composer: {
    anchor: DropNoteAnchor;
    text: string;
    sha256: string;
    editingId?: string;
  } | null = null;
  trigger: DropNoteTrigger | null = null;
  /** The pin or box being drawn on the overlay layer. */
  readonly gesture = new DropOverlayGesture();
  /** Static copies of an HTML drop, and its layout findings. */
  readonly review: DropReviewController;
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
  private readonly draft = new DropNotesDraft((message) => (this.error = message));
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private readonly sessions: ResourceQueryController<NativeSessionListResult>;

  constructor(
    private readonly host: LitElement,
    private readonly sendNotes: SendNotes = (params) =>
      gateway.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, params),
  ) {
    host.addController(this);
    this.review = new DropReviewController(host, (target) => this.pick(target));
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

  get mode(): 'off' | DropNoteShape {
    return this.active ? this.shape : 'off';
  }

  /** Ways to mark this drop: only HTML has a static copy to inspect. */
  get shapes(): readonly DropNoteShape[] {
    return this.subject?.reviewable ? ['pin', 'box', 'inspect'] : ['pin', 'box'];
  }

  get inspecting(): boolean {
    return this.active && this.shape === 'inspect' && Boolean(this.subject?.reviewable);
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
    // A new version of the drop on screen keeps the reader's place: mode, target and open note.
    const sameDrop =
      subject?.drop.id === this.subject?.drop.id && subject?.surface === this.subject?.surface;
    this.subject = subject;
    if (key !== this.subjectKey) this.changeSubject(key, sameDrop);
    this.review.sync({
      drop: subject?.reviewable
        ? { id: subject.drop.id, sha256: subject.drop.artifact.sha256 }
        : undefined,
      scope: getResourceWorkspaceKey() ?? '',
      active: this.active,
      inspecting: this.inspecting,
      queued: new Set(this.notes.flatMap(({ finding }) => finding ?? [])),
    });
  }

  private changeSubject(key: string, sameDrop: boolean): void {
    const id = this.subject?.drop.id;
    const scope = getResourceWorkspaceKey();
    this.subjectKey = key;
    this.draft.open(id && scope ? dropNotesStorageKey(scope, id) : '', sameDrop);
    this.trigger = null;
    this.gesture.reset();
    this.error = '';
    if (sameDrop) return;
    this.targetKey = '';
    this.active = false;
    this.shape = 'pin';
    this.composer = null;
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
      .filter(({ note }) => !isStaleDropNote(note, this.version));
  }

  toggle(): void {
    this.active = !this.active;
    this.trigger = null;
    this.gesture.reset();
    if (this.active) this.trayOpen = true;
    this.host.requestUpdate();
  }

  setShape(shape: DropNoteShape): void {
    this.shape = shape;
    this.gesture.reset();
    this.host.requestUpdate();
  }

  begin(anchor: DropNoteAnchor): void {
    this.composer = { anchor, text: '', sha256: this.version };
    this.trigger = null;
    this.trayOpen = true;
    this.error = '';
    this.host.requestUpdate();
    void this.focus('[data-dn="composer"]');
  }

  /** An element or text clicked in the static copy. An open new note moves there with its text. */
  private pick(dom: DropDomTarget): void {
    if (!this.inspecting || this.composer?.editingId) return;
    if (!this.composer) return this.begin({ dom });
    this.composer = { ...this.composer, anchor: { dom }, sha256: this.version };
    this.host.requestUpdate();
    void this.focus('[data-dn="composer"]');
  }

  edit(id: string): void {
    const note = this.notes.find((entry) => entry.id === id);
    if (!note) return;
    this.composer = { anchor: note, text: note.text, sha256: note.sha256, editingId: id };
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
    this.draft.commit(
      editing
        ? this.notes.map((note) => (note.id === editing ? { ...note, text: text.trim() } : note))
        : [
            ...this.notes,
            {
              ...composer.anchor,
              id: crypto.randomUUID(),
              dropKey: subject.drop.slug ?? subject.drop.id,
              targetKind: composer.anchor.dom ? 'html' : subject.surface,
              text: text.trim(),
              createdAt: new Date().toISOString(),
              sha256: composer.sha256,
            },
          ],
    );
    this.composer = null;
    this.host.requestUpdate();
    void this.focus('[data-testid="dn-tray-toggle"]');
  }

  remove(id: string): void {
    this.draft.commit(this.notes.filter((note) => note.id !== id));
    if (this.composer?.editingId === id) this.composer = null;
    this.host.requestUpdate();
  }

  /** Puts the selected layout findings in the draft as notes to edit; nothing is sent. */
  queueSelected(): void {
    const { subject } = this;
    const entries = this.review.takeSelected();
    if (!subject || entries.length === 0) return;
    const dropKey = subject.drop.slug ?? subject.drop.id;
    this.draft.commit([...this.notes, ...notesFromFindings(dropKey, entries)]);
    this.trayOpen = true;
    this.host.requestUpdate();
  }

  /** Shows a finding in the static copy, held at the width it was measured at. */
  revealFinding({ finding }: DropLayoutEntry): void {
    this.active = true;
    this.setShape('inspect');
    this.review.reveal(finding.target, { width: finding.width });
  }

  /** Moves a note from an earlier version to its one verified match in this version. */
  reattach(): void {
    const found = this.review.reattach;
    if (!found) return;
    this.review.reattach = undefined;
    this.draft.reattach(found.noteId, found.target, this.version);
    this.host.requestUpdate();
  }

  get notes(): DropNote[] {
    return this.draft.notes;
  }

  get canUndo(): boolean {
    return this.draft.canUndo;
  }

  undo(): void {
    if (!this.draft.undo()) return;
    this.dropOrphanEditor();
    this.host.requestUpdate();
  }

  /** Scrolls to a note's block or element, or highlights its pin. */
  jumpTo(id: string): void {
    this.activeId = id;
    const note = this.notes.find((entry) => entry.id === id);
    if (note?.dom && this.subject?.reviewable) {
      this.active = true;
      this.setShape('inspect');
      const staleNote = isStaleDropNote(note, this.version) ? id : undefined;
      this.review.reveal(note.dom, { staleNote });
    }
    if (note?.blockIndex !== undefined && !isStaleDropNote(note, this.version)) {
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
    const { target, notes, message, sendNotes, subjectKey: key, draft } = this;
    const { storageKey } = draft;
    if (!key || this.sending || this.composer || notes.length === 0) return;
    if (!target) {
      this.error = 'Choose a Farmslot Chat session to send to.';
      return this.host.requestUpdate();
    }
    const sent = new Map(notes.map((note) => [note.id, note.text]));
    const findings = new Set(notes.flatMap(({ finding }) => finding ?? []));
    const record = this.review.recordKey;
    this.sending = true;
    this.error = '';
    this.host.requestUpdate();
    const failure = await deliverDropNotes(sendNotes, storageKey || key, target, message);
    this.sending = false;
    const shown = this.subjectKey === key;
    if (failure === undefined) {
      this.draft.settle(storageKey, sent, shown);
      this.review.markSent(record, findings);
      this.flash(`Sent ${sent.size} ${sent.size === 1 ? 'note' : 'notes'} to ${target.label}`);
    } else if (shown) this.error = failure;
    this.host.requestUpdate();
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
    if (this.shape === 'inspect') return;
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

  /** Touch handles and keyboard selection move the selection without a mouseup. */
  private readonly onSelectionChange = (): void => {
    const wrapper = this.active && this.host.renderRoot.querySelector('.dn-md');
    if (wrapper) this.checkSelection(wrapper);
  };

  /** Another tab changed this drop's draft: show it, so neither tab overwrites the other. */
  private readonly onStorage = (event: StorageEvent): void => {
    if (!this.draft.storageKey || event.key !== this.draft.storageKey) return;
    this.draft.reload();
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
