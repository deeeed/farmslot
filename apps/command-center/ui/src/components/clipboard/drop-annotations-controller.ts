import type { LitElement, ReactiveController } from 'lit';

import {
  type DropItem,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSendParams,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { MAX_PREVIEW_BYTES } from '../../artifact-response.js';
import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { getBrowserLocalStorage } from '../../utils/storage.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { isFormattedMarkdownDrop, isImageArtifact } from './clipboard-panel-model.js';
import {
  blockTrigger,
  type DropNoteTrigger,
  markNotedBlocks,
  selectionTrigger,
} from './drop-annotations-dom.js';
import {
  type DropNote,
  type DropNoteAnchor,
  type DropNoteRegion,
  dropNotesSendParams,
  type DropNoteTarget,
  dropNoteTargets,
  formatDropNotesMessage,
  isStaleNote,
  loadDropNotes,
  regionFromGesture,
  saveDropNotes,
} from './drop-annotations-model.js';

export type DropAnnotateMode = 'off' | 'pin' | 'box';
/** What the preview shows: rendered markdown takes text notes, a frame or image takes pins. */
export type DropAnnotationSurface = 'markdown' | 'overlay';

export interface DropAnnotationSubject {
  drop: DropItem & { artifact: NonNullable<DropItem['artifact']> };
  surface: DropAnnotationSurface;
  title: string;
  url?: string;
}

/**
 * What a previewed drop takes notes on: formatted markdown takes text notes, an image or a shown
 * HTML frame takes pins. Text, links, and frames the host's CSP blocked take none.
 */
export function dropAnnotationSubject(
  drop: DropItem | undefined,
  title: string,
  url: string | undefined,
  frameBlocked: boolean,
): DropAnnotationSubject | undefined {
  const artifact = drop?.artifact;
  if (!drop || !artifact) return undefined;
  const surface = isFormattedMarkdownDrop(drop, MAX_PREVIEW_BYTES)
    ? 'markdown'
    : isImageArtifact(drop) || !frameBlocked
      ? 'overlay'
      : undefined;
  return surface && { drop: { ...drop, artifact }, surface, title, url };
}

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
  gesture: { start: { x: number; y: number }; region: DropNoteRegion } | null = null;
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
    this.host.addEventListener('keydown', this.onKeyDown);
  }

  hostDisconnected(): void {
    this.host.removeEventListener('keydown', this.onKeyDown);
    clearTimeout(this.noticeTimer);
  }

  hostUpdated(): void {
    if (this.subject?.surface === 'markdown')
      markNotedBlocks(this.host.renderRoot, this.currentNotes);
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
    this.notes = subject ? loadDropNotes(getBrowserLocalStorage(), subject.drop.id) : [];
    this.history = [];
    this.active = false;
    this.composer = null;
    this.trigger = null;
    this.gesture = null;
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

  get target() {
    const { options, preferred } = this.targets;
    return (
      options.find((option) => option.key === this.targetKey) ??
      options.find((option) => option.key === preferred) ??
      options[0]
    );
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
    this.gesture = null;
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
    void this.focus('[data-testid="dn-annotate"]');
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
    void this.focus('[data-testid="dn-annotate"]');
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

  /** Queues the review in the chosen session; the notes clear only once the gateway took it. */
  async send(): Promise<void> {
    const target = this.target;
    const key = this.subjectKey;
    if (!key || this.sending || this.notes.length === 0) return;
    if (!target) {
      this.error = 'No live Farmslot Chat session to send to.';
      this.host.requestUpdate();
      return;
    }
    const dropId = this.subject?.drop.id ?? '';
    const sent = new Set(this.notes.map((note) => note.id));
    const unsent = (notes: readonly DropNote[]) => notes.filter((note) => !sent.has(note.id));
    this.sending = true;
    this.error = '';
    this.host.requestUpdate();
    try {
      await this.sendNotes(dropNotesSendParams(target, crypto.randomUUID(), this.message));
      if (this.subjectKey === key) {
        this.commit(unsent(this.notes));
        this.history = [];
      } else {
        // Another drop opened meanwhile; the sent notes still leave the draft they came from.
        const storage = getBrowserLocalStorage();
        if (storage) saveDropNotes(storage, dropId, unsent(loadDropNotes(storage, dropId)));
      }
      this.flash(`Sent ${sent.size} ${sent.size === 1 ? 'note' : 'notes'} to ${target.label}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.subjectKey === key) this.error = `Not sent: ${message}. Your notes are kept.`;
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
    if (!trigger) return;
    this.trigger = trigger;
    this.host.requestUpdate();
  }

  hideTrigger(): void {
    if (!this.trigger) return;
    this.trigger = null;
    this.host.requestUpdate();
  }

  pointerDown(event: PointerEvent): void {
    if (!this.active || this.composer || !(event.currentTarget instanceof Element)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const start = this.layerPoint(event, event.currentTarget);
    this.gesture = { start, region: this.regionTo(start, event.currentTarget) };
    this.host.requestUpdate();
  }

  pointerMove(event: PointerEvent): void {
    if (!this.gesture || !(event.currentTarget instanceof Element)) return;
    this.gesture = {
      ...this.gesture,
      region: this.regionTo(this.layerPoint(event, event.currentTarget), event.currentTarget),
    };
    this.host.requestUpdate();
  }

  pointerUp(event: PointerEvent): void {
    if (!this.gesture || !(event.currentTarget instanceof Element)) return;
    const region = this.regionTo(this.layerPoint(event, event.currentTarget), event.currentTarget);
    this.gesture = null;
    this.begin({ region });
  }

  private regionTo(end: { x: number; y: number }, layer: Element): DropNoteRegion {
    const { width, height } = layer.getBoundingClientRect();
    return regionFromGesture(this.gesture?.start ?? end, end, { width, height }, this.shape);
  }

  private layerPoint(event: PointerEvent, layer: Element) {
    const box = layer.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || (!this.composer && !this.active)) return;
    // The note (or annotate mode) closes before an enclosing fullscreen preview does.
    event.stopPropagation();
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
    if (this.subject && storage) saveDropNotes(storage, this.subject.drop.id, this.notes);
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
