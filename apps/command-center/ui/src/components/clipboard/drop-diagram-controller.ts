import type { ReactiveController, ReactiveControllerHost } from 'lit';

import type {
  DropItem,
  NativeSessionSendParams,
  NativeSessionSendResult,
} from '@farmslot/protocol';

import { putCapped } from '../../utils/markdown.js';
import type { MermaidOutcome } from '../chat/mermaid-diagram.js';
import type { MermaidImage } from '../chat/mermaid-dialog.js';

import { dropTitle } from './clipboard-panel-model.js';
import {
  dropNotesDelivery,
  dropNotesSendParams,
  type DropNoteTargetOption,
} from './drop-annotations-model.js';
import {
  type DiagramBlock,
  DiagramDraft,
  diagramPatch,
  diagramPatchMessage,
  extractDiagramBlocks,
  trimDiagram,
} from './drop-diagram-model.js';

const PREVIEW_DELAY_MS = 250;
const STORE_LIMIT = 50;

export interface DropDiagramDeps {
  /** The drop's source, already checked against its SHA-256. */
  read(drop: DropItem, signal: AbortSignal): Promise<string>;
  draw(source: string): Promise<MermaidOutcome>;
  /** The SHA-256 the gateway serves for a drop right now. */
  currentSha(dropId: string): Promise<string | undefined>;
  send(params: NativeSessionSendParams): Promise<NativeSessionSendResult>;
  /** Names the signed-in gateway workspace, so accounts never share a draft. */
  owner(): string;
}

/** Drafts and unconfirmed sends outlive the element: switching drops or tabs loses neither. */
export interface DropDiagramStore {
  drafts: Map<string, DiagramDraft>;
  attempts: Map<string, { commandId: string; fingerprint: string }>;
}
const pageStore: DropDiagramStore = { drafts: new Map(), attempts: new Map() };

/** `image` is the last diagram that drew, still shown while the text has an error. */
export interface DiagramPreview {
  state: 'drawing' | 'ready' | 'error';
  source: string;
  image?: MermaidImage;
  error?: string;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Edits the Mermaid blocks of one drop: local drafts, live preview, and the proposal to a chat. */
export class DropDiagramController implements ReactiveController {
  status: 'loading' | 'ready' | 'error' = 'loading';
  loadError = '';
  blocks: DiagramBlock[] = [];
  draft?: DiagramDraft;
  preview?: DiagramPreview;
  sending = false;
  error = '';
  notice = '';

  private drop?: DropItem;
  private text = '';
  /** A newer revision the gateway reported before this view received the drop list. */
  private newerSha = '';
  private abort?: AbortController;
  private previewTimer?: ReturnType<typeof setTimeout>;
  private previewRun = 0;

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly deps: DropDiagramDeps,
    private readonly store: DropDiagramStore = pageStore,
    private readonly previewDelayMs = PREVIEW_DELAY_MS,
  ) {
    host.addController(this);
  }

  hostDisconnected(): void {
    this.abort?.abort();
    this.stopPreview();
    this.drop = undefined;
  }

  /** The draft started from a revision the drop no longer serves; it can be copied, not sent. */
  get stale(): boolean {
    if (!this.draft) return false;
    const { sha256 } = this.draft;
    return (
      sha256 !== this.drop?.artifact?.sha256 || Boolean(this.newerSha && this.newerSha !== sha256)
    );
  }

  /** Why the edit cannot be sent now, or nothing. */
  get blocked(): string {
    const { draft, preview } = this;
    if (!draft || this.status !== 'ready') return 'No diagram is open.';
    if (this.stale) return 'The drop changed since this edit began.';
    if (draft.block.readOnly) return draft.block.readOnly;
    if (!draft.dirty) return 'Nothing changed yet.';
    if (preview?.source !== draft.value || preview.state === 'drawing')
      return 'Drawing the preview.';
    if (preview.state === 'error') return 'Fix the diagram before sending it.';
    return '';
  }

  /** Shows `drop`; a new revision of the same drop keeps an unfinished draft, marked stale. */
  open(drop: DropItem): void {
    const last = this.drop;
    if (last?.id === drop.id && last.artifact?.sha256 === drop.artifact?.sha256) return;
    this.drop = drop;
    this.newerSha = '';
    this.notice = '';
    this.error = '';
    if (last?.id !== drop.id) {
      this.stopPreview();
      this.draft = undefined;
      this.preview = undefined;
      this.blocks = [];
    }
    this.load();
  }

  load(): void {
    const { drop } = this;
    if (!drop?.artifact) return;
    const { contentType } = drop.artifact;
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    this.status = 'loading';
    this.loadError = '';
    this.host.requestUpdate();
    this.deps.read(drop, abort.signal).then(
      (text) => {
        if (abort.signal.aborted) return;
        this.text = text;
        this.blocks = extractDiagramBlocks(text, contentType);
        this.status = 'ready';
        const drafted = this.blocks.find(({ id }) => this.store.drafts.has(this.draftKey(id)));
        this.select(this.draft?.block.id ?? (drafted ?? this.blocks[0])?.id ?? '');
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        this.status = 'error';
        this.loadError = message(error);
        this.host.requestUpdate();
      },
    );
  }

  select(blockId: string): void {
    const block = this.blocks.find((entry) => entry.id === blockId);
    const saved = this.store.drafts.get(this.draftKey(blockId));
    // The session pushed exactly what this draft proposed, so there is nothing left to edit.
    const applied = saved && block && trimDiagram(saved.value) === block.source;
    if (applied) this.store.drafts.delete(this.draftKey(blockId));
    const next = saved && !applied ? saved : (block ?? this.blocks[0]);
    this.draft =
      next instanceof DiagramDraft || !next
        ? next
        : new DiagramDraft(this.drop!.artifact!.sha256, next);
    this.error = '';
    this.preview = undefined;
    this.schedulePreview(0);
    this.host.requestUpdate();
  }

  edit(value: string): void {
    if (!this.editable) return;
    this.draft?.edit(value);
    this.changed();
  }

  undo(): void {
    if (!this.editable) return;
    this.draft?.undo();
    this.changed();
  }

  redo(): void {
    if (!this.editable) return;
    this.draft?.redo();
    this.changed();
  }

  /** Forgets the draft and starts again from the revision the drop serves now. */
  discard(): void {
    const { draft } = this;
    if (!draft || this.sending) return;
    this.store.drafts.delete(this.draftKey(draft.block.id));
    this.draft = undefined;
    this.notice = '';
    if (this.status === 'ready') this.select(draft.block.id);
    this.host.requestUpdate();
  }

  retryPreview(): void {
    this.schedulePreview(0);
    this.host.requestUpdate();
  }

  /**
   * Sends the edit to a chat as a proposal. The gateway is asked for the drop's current SHA-256
   * first, so an edit of an older revision never leaves this page. An unconfirmed send keeps its
   * command id, so sending the same proposal again cannot deliver it twice.
   */
  async send(target: DropNoteTargetOption | undefined): Promise<void> {
    const { draft, drop } = this;
    if (this.sending || !draft || !drop?.artifact || this.blocked) return;
    if (!target) {
      this.error = 'Choose a Farmslot Chat session to send to.';
      this.host.requestUpdate();
      return;
    }
    this.sending = true;
    this.error = '';
    this.notice = '';
    this.host.requestUpdate();
    // Another drop may open while this waits; the receipt still belongs to this draft.
    const key = this.draftKey(draft.block.id);
    const shown = () => this.draft === draft;
    try {
      const current = await this.deps.currentSha(drop.id);
      if (!shown()) return;
      if (current !== draft.sha256) this.newerSha = current ?? 'removed';
      if (this.stale) {
        this.error = 'Not sent: the drop changed since this edit began. Your draft is kept.';
        return;
      }
      const { contentType, fileName = drop.slug ?? drop.id } = drop.artifact;
      const patch = diagramPatch({ id: drop.id, fileName, contentType }, this.text, draft);
      const text = diagramPatchMessage(patch, { title: dropTitle(drop), slug: drop.slug });
      const result = await this.deps.send(this.command(target, key, text));
      const delivery = dropNotesDelivery(result);
      if (delivery !== 'unconfirmed') this.store.attempts.delete(key);
      if (!shown()) return;
      if (delivery === 'delivered')
        this.notice = `Proposed to ${target.label}. The drop changes only when it is pushed again.`;
      else if (delivery === 'refused')
        this.error = 'Not delivered: the session refused the message. Your draft is kept.';
      else
        this.error =
          'Not confirmed yet. Your draft is kept; sending again will not duplicate the message.';
    } catch (error) {
      if (shown()) this.error = `Not confirmed: ${message(error)}. Your draft is kept.`;
    } finally {
      this.sending = false;
      this.host.requestUpdate();
    }
  }

  get editable(): boolean {
    return Boolean(this.draft && !this.draft.block.readOnly) && !this.stale && !this.sending;
  }

  private command(target: DropNoteTargetOption, key: string, text: string) {
    const fingerprint = `${target.key}\n${text}`;
    const prior = this.store.attempts.get(key);
    const commandId = prior?.fingerprint === fingerprint ? prior.commandId : crypto.randomUUID();
    putCapped(this.store.attempts, key, { commandId, fingerprint }, STORE_LIMIT);
    return dropNotesSendParams(target, commandId, text);
  }

  private draftKey(blockId: string): string {
    return `${this.deps.owner()}\n${this.drop?.id}\n${blockId}`;
  }

  private changed(): void {
    const { draft } = this;
    if (!draft) return;
    const key = this.draftKey(draft.block.id);
    if (draft.dirty) putCapped(this.store.drafts, key, draft, STORE_LIMIT);
    else this.store.drafts.delete(key);
    this.error = '';
    this.notice = '';
    this.schedulePreview(this.previewDelayMs);
    this.host.requestUpdate();
  }

  private stopPreview(): void {
    clearTimeout(this.previewTimer);
    this.previewRun++;
  }

  private schedulePreview(delayMs: number): void {
    this.stopPreview();
    const { draft } = this;
    if (!draft) return;
    const run = this.previewRun;
    const source = draft.value;
    this.preview = { state: 'drawing', source, image: this.preview?.image };
    const show = (outcome: MermaidOutcome) => {
      if (run !== this.previewRun) return;
      this.preview =
        'imageUrl' in outcome
          ? { state: 'ready', source, image: outcome }
          : { state: 'error', source, image: this.preview?.image, error: outcome.error };
      this.host.requestUpdate();
    };
    this.previewTimer = setTimeout(() => {
      this.deps
        .draw(trimDiagram(source))
        .then(show, (error: unknown) => show({ error: message(error) }));
    }, delayMs);
  }
}
