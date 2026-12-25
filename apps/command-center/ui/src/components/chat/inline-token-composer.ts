import { ReactiveElement } from 'lit';
import { customElement } from 'lit/decorators.js';

import { type ChipAction, drawChip } from './inline-token-chip.js';
import {
  draftOffset,
  draftPosition,
  drawTail,
  isCleanDraft,
  readDraft,
  revealCaret,
  selectionIn,
} from './inline-token-dom.js';
import {
  draftParts,
  draftToken,
  draftTokenIds,
  draftTokenLabels,
  plainDraftText,
} from './inline-token-draft.js';
import type { DraftNativeAttachment } from './native-attachments.js';

/** An edit took chips out of the draft, or undo brought them back. Comes before its `input`. */
export const TOKENS_CHANGED = 'composer-tokens-changed';
export interface TokensChangedDetail {
  removed: string[];
  restored: DraftNativeAttachment[];
}
/** A press on a chip; the pressed item's id is in `id`. */
export const TOKEN_ACTION = 'composer-token-action';
export interface TokenActionDetail {
  id: string;
  action: Exclude<ChipAction, 'remove'>;
}

/** The part of the clipboard that lets a cut chip be pasted back as one. */
const DRAFT_MIME = 'application/x-farmslot-draft';
const TYPING_PAUSE_MS = 800;
const HISTORY_MAX = 200;

interface Snapshot {
  value: string;
  start: number;
  end: number;
}

/**
 * A text box holding pasted texts, images and files as chips among its words. Like a textarea it has
 * `value` (a draft whose tokens name `items`), a selection in offsets of that value, and `input`
 * events. Typing and composition are left to the browser; every other edit is made on the draft and
 * drawn, so nothing but text and chips ever gets in.
 */
@customElement('inline-token-composer')
export class InlineTokenComposer extends ReactiveElement {
  static override get observedAttributes(): string[] {
    return [...super.observedAttributes, 'disabled'];
  }

  private scope = '';
  private text = '';
  private held: readonly DraftNativeAttachment[] = [];
  /** Every item shown since the draft was last set, so undo can bring a removed one back. */
  private seen = new Map<string, DraftNativeAttachment>();
  /** Where the caret was when the box lost it; undefined until it had one. */
  private last?: { start: number; end: number };
  private composing = false;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private typedAt = 0;

  constructor() {
    super();
    // Before the owner's listeners, which read what these settle.
    this.addEventListener('beforeinput', this.onBeforeInput);
    this.addEventListener('input', this.onInput);
    this.addEventListener('keydown', this.onKeydown);
    this.addEventListener('compositionstart', () => {
      this.remember();
      this.composing = true;
    });
    this.addEventListener('compositionend', () => {
      this.composing = false;
      this.settle();
      this.announce();
    });
    this.addEventListener('copy', this.onCopy);
    this.addEventListener('cut', this.onCopy);
    this.addEventListener('dragstart', (event) => event.preventDefault());
    this.addEventListener('click', this.onClick);
    this.addEventListener('focusout', () => {
      this.last = selectionIn(this) ?? this.last;
    });
  }

  protected override createRenderRoot(): HTMLElement {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.role = 'textbox';
    this.ariaMultiLine = 'true';
    this.spellcheck = true;
    this.applyDisabled();
  }

  override attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    super.attributeChangedCallback(name, old, value);
    if (name === 'disabled') this.applyDisabled();
  }

  private applyDisabled(): void {
    this.contentEditable = this.disabled ? 'false' : 'true';
    this.ariaDisabled = String(this.disabled);
    for (const button of this.querySelectorAll('button')) button.disabled = this.disabled;
  }

  get disabled(): boolean {
    return this.hasAttribute('disabled');
  }
  set disabled(disabled: boolean) {
    this.toggleAttribute('disabled', disabled);
  }

  get draftKey(): string {
    return this.scope;
  }
  /** Changing conversations resets undo history even when both drafts match (e.g. empty). */
  set draftKey(key: string) {
    if (key === this.scope) return;
    this.scope = key;
    this.undoStack = [];
    this.redoStack = [];
    this.seen.clear();
    this.last = undefined;
    this.typedAt = 0;
  }

  get value(): string {
    return this.text;
  }
  /** A new draft from outside starts its own undo history, as in a text box. */
  set value(value: string) {
    if (value === this.text) return;
    this.undoStack = [];
    this.redoStack = [];
    this.seen.clear();
    const focused = this.isFocused();
    this.draw(value);
    this.last = undefined;
    if (focused) this.setSelectionRange(value.length, value.length);
  }

  get items(): readonly DraftNativeAttachment[] {
    return this.held;
  }
  set items(items: readonly DraftNativeAttachment[]) {
    this.held = items;
    this.drawChips();
  }

  get selectionStart(): number {
    return this.selected().start;
  }
  get selectionEnd(): number {
    return this.selected().end;
  }

  override focus(options?: FocusOptions): void {
    if (this.isFocused()) return;
    const { start, end } = this.selected();
    super.focus(options);
    this.setSelectionRange(start, end);
  }

  select(): void {
    this.focus();
    this.setSelectionRange(0, this.text.length);
  }

  setSelectionRange(start: number, end: number): void {
    this.last = { start, end };
    if (!this.isFocused()) return;
    document
      .getSelection()
      ?.setBaseAndExtent(...draftPosition(this, start), ...draftPosition(this, end));
  }

  /** As a textarea's: the caller sends the `input` event. */
  setRangeText(text: string, start: number, end: number, _mode?: 'end'): void {
    this.edit(plainDraftText(text), start, end);
  }

  insertText(text: string): void {
    const { start, end } = this.selected();
    this.edit(plainDraftText(text), start, end);
    this.announce();
  }

  /** Puts items at the caret, or after the text when the box has not had one. */
  insertItems(ids: readonly string[]): void {
    const { start, end } = this.selected();
    this.edit(ids.map(draftToken).join(' '), start, end);
    this.announce();
  }

  /** Swaps an item for text where it stands. */
  replaceItem(id: string, text = ''): void {
    const token = draftToken(id);
    const start = this.text.indexOf(token);
    if (start < 0) return;
    this.edit(plainDraftText(text), start, start + token.length);
    this.announce();
  }

  /** Strips rejected tokens (e.g. past the attachment cap) without adding an undo step. */
  dropItems(ids: readonly string[]): void {
    let next = this.text;
    for (const id of ids) next = next.replaceAll(draftToken(id), '');
    if (next === this.text) return;
    const end = Math.min(this.selected().end, next.length);
    this.draw(next);
    this.setSelectionRange(end, end);
  }

  private isFocused(): boolean {
    const root = this.getRootNode();
    return (root instanceof ShadowRoot || root instanceof Document) && root.activeElement === this;
  }

  private selected(): { start: number; end: number } {
    const end = this.text.length;
    return (this.isFocused() ? selectionIn(this) : undefined) ?? this.last ?? { start: end, end };
  }

  private draw(value: string): void {
    this.text = value;
    const chips = new Map(
      [...this.querySelectorAll<HTMLElement>('[data-token]')].map((chip) => [
        chip.dataset.token,
        chip,
      ]),
    );
    this.replaceChildren(
      ...draftParts(value).map((part) => {
        if ('text' in part) return document.createTextNode(part.text);
        const chip = chips.get(part.id) ?? document.createElement('span');
        chip.dataset.token = part.id;
        return chip;
      }),
    );
    this.drawChips();
    drawTail(this);
  }

  private drawChips(): void {
    const byId = new Map(this.held.map((item) => [item.attachmentId, item]));
    for (const id of draftTokenIds(this.text)) {
      const item = byId.get(id);
      if (item) this.seen.set(id, item);
    }
    const items = [...this.seen.values()];
    const labels = draftTokenLabels(this.text, items);
    for (const chip of this.querySelectorAll<HTMLElement>('[data-token]')) {
      const id = chip.dataset.token!;
      const item = byId.get(id) ?? this.seen.get(id);
      if (item) drawChip(chip, item, labels.get(id) ?? '');
    }
    if (this.disabled) this.applyDisabled();
  }

  /** Takes what the browser typed into the draft, redrawing only if it left other elements. */
  private settle(): void {
    const value = readDraft(this);
    const before = draftTokenIds(this.text);
    if (this.composing || isCleanDraft(this)) {
      this.text = value;
      if (!this.composing) drawTail(this);
    } else {
      const at = selectionIn(this);
      this.draw(value);
      if (at) this.setSelectionRange(at.start, at.end);
    }
    if (draftTokenIds(value).join() === before.join()) return;
    this.drawChips();
    this.reportTokens(before);
  }

  private remember(typing = false): void {
    const now = Date.now();
    const continues = typing && now - this.typedAt < TYPING_PAUSE_MS;
    this.typedAt = typing ? now : 0;
    if (continues) return;
    this.undoStack.push({ value: this.text, ...this.selected() });
    if (this.undoStack.length > HISTORY_MAX) this.undoStack.shift();
    this.redoStack = [];
  }

  private edit(text: string, start: number, end: number): void {
    this.remember();
    this.show(this.text.slice(0, start) + text + this.text.slice(end), start + text.length);
  }

  private show(value: string, start: number, end = start): void {
    const before = draftTokenIds(this.text);
    this.draw(value);
    this.setSelectionRange(start, end);
    if (this.isFocused()) revealCaret(this, end);
    this.reportTokens(before);
  }

  private reportTokens(before: readonly string[]): void {
    const after = new Set(draftTokenIds(this.text));
    const removed = before.filter((id) => !after.has(id));
    const holds = new Set([...before, ...this.held.map((item) => item.attachmentId)]);
    const restored = [...after].flatMap((id) => (holds.has(id) ? [] : (this.seen.get(id) ?? [])));
    if (!removed.length && !restored.length) return;
    const detail: TokensChangedDetail = { removed, restored };
    this.dispatchEvent(new CustomEvent(TOKENS_CHANGED, { detail }));
  }

  private announce(): void {
    this.dispatchEvent(new Event('input', { bubbles: true }));
  }

  private travel(from: Snapshot[], to: Snapshot[]): void {
    const target = from.pop();
    if (!target) return;
    to.push({ value: this.text, ...this.selected() });
    this.typedAt = 0;
    this.show(target.value, target.start, target.end);
    this.announce();
  }

  private readonly onInput = (): void => {
    if (readDraft(this) !== this.text || !isCleanDraft(this)) this.settle();
    else if (!this.composing) drawTail(this);
  };

  private readonly onBeforeInput = (event: InputEvent): void => {
    const { inputType } = event;
    if (this.composing || event.isComposing || inputType === 'insertCompositionText') return;
    const [target] = event.getTargetRanges();
    const { start, end } = target
      ? {
          start: draftOffset(this, target.startContainer, target.startOffset),
          end: draftOffset(this, target.endContainer, target.endOffset),
        }
      : this.selected();
    if (inputType === 'insertText' && start === end && !/[\r\n]/.test(event.data ?? '')) {
      this.remember(true);
      return;
    }
    event.preventDefault();
    if (inputType === 'historyUndo') this.travel(this.undoStack, this.redoStack);
    else if (inputType === 'historyRedo') this.travel(this.redoStack, this.undoStack);
    else if (inputType.startsWith('delete')) this.erase(inputType, start, end);
    else {
      const text =
        inputType === 'insertParagraph' || inputType === 'insertLineBreak'
          ? '\n'
          : (event.data ?? event.dataTransfer?.getData('text/plain') ?? '');
      if (!text) return;
      this.edit(plainDraftText(text), start, end);
      this.announce();
    }
  };

  /** The browser's range for the word, line or character, widened to whole chips. */
  private erase(inputType: string, start: number, end: number): void {
    const caret = this.selected();
    let from = start;
    let to = end;
    if (caret.start === caret.end) {
      const beside = this.tokenBeside(caret.start, inputType.endsWith('Backward') ? -1 : 1);
      if (beside && (from === to || inputType.startsWith('deleteContent'))) [from, to] = beside;
    }
    if (from === to) return;
    this.edit('', from, to);
    this.announce();
  }

  private tokenBeside(at: number, direction: -1 | 1): [number, number] | undefined {
    let offset = 0;
    for (const part of draftParts(this.text)) {
      const end = offset + ('id' in part ? draftToken(part.id) : part.text).length;
      if ('id' in part && at === (direction < 0 ? end : offset)) return [offset, end];
      offset = end;
    }
    return undefined;
  }

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    const chip = this.chipOf(event);
    if (chip) {
      const erase = event.key === 'Backspace' || event.key === 'Delete';
      if (erase) {
        event.preventDefault();
        this.removeChip(chip);
      }
      // A chip's button handles its own press; the owner would send the message.
      if (erase || event.key === 'Enter' || event.key === ' ') event.stopImmediatePropagation();
      return;
    }
    const command = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    // The browser has no undo of its own to announce once edits are drawn by script.
    if (command && !event.altKey && (key === 'z' || (key === 'y' && event.ctrlKey))) {
      event.preventDefault();
      if (key === 'y' || event.shiftKey) this.travel(this.redoStack, this.undoStack);
      else this.travel(this.undoStack, this.redoStack);
      return;
    }
    if (command || event.altKey || event.shiftKey) return;
    const direction = key === 'arrowleft' ? -1 : key === 'arrowright' ? 1 : 0;
    const { start, end } = this.selected();
    const beside = direction && start === end && this.tokenBeside(start, direction);
    if (!beside) return;
    event.preventDefault();
    const at = beside[direction < 0 ? 0 : 1];
    this.setSelectionRange(at, at);
    revealCaret(this, at);
  };

  private readonly onCopy = (event: ClipboardEvent): void => {
    const { start, end } = this.selected();
    if (start === end || !event.clipboardData || this.chipOf(event)) return;
    event.preventDefault();
    const draft = this.text.slice(start, end);
    event.clipboardData.setData('text/plain', this.plain(draft));
    if (draftTokenIds(draft).length) event.clipboardData.setData(DRAFT_MIME, draft);
    if (event.type !== 'cut' || this.disabled) return;
    this.edit('', start, end);
    this.announce();
  };

  /** Pastes a cut chip back as itself. False when this is any other paste. */
  pasteDraft(data: DataTransfer | null): boolean {
    const draft = data?.getData(DRAFT_MIME);
    if (!draft) return false;
    const { start, end } = this.selected();
    const kept = this.text.slice(0, start) + this.text.slice(end);
    // Another box's chips, and copies of ones still here, are text.
    if (!draftTokenIds(draft).every((id) => this.seen.has(id) && !kept.includes(draftToken(id))))
      return false;
    this.edit(draft, start, end);
    this.announce();
    return true;
  }

  private plain(draft: string): string {
    const items = [...this.seen.values()];
    const labels = draftTokenLabels(this.text, items);
    const named = draftParts(draft).map((part) => {
      if ('text' in part) return part.text;
      const item = this.seen.get(part.id);
      return item?.pastedText ?? labels.get(part.id) ?? '';
    });
    return named.join('');
  }

  private chipOf(event: Event): HTMLElement | undefined {
    const { target } = event;
    if (!(target instanceof Element) || target === this) return undefined;
    return target.closest<HTMLElement>('[data-token]') ?? undefined;
  }

  private removeChip(chip: HTMLElement): void {
    const token = draftToken(chip.dataset.token!);
    const start = this.text.indexOf(token);
    this.last = { start, end: start };
    this.replaceItem(chip.dataset.token!);
    this.focus();
  }

  private readonly onClick = (event: MouseEvent): void => {
    const chip = this.chipOf(event);
    const { target } = event;
    if (!chip || this.disabled || !(target instanceof Element)) return;
    const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
    if (action === 'remove') this.removeChip(chip);
    else if (action === 'open' || action === 'retry') {
      const detail: TokenActionDetail = { id: chip.dataset.token!, action };
      this.dispatchEvent(new CustomEvent(TOKEN_ACTION, { detail }));
    }
  };
}

declare global {
  interface HTMLElementTagNameMap {
    'inline-token-composer': InlineTokenComposer;
  }
  interface HTMLElementEventMap {
    [TOKENS_CHANGED]: CustomEvent<TokensChangedDetail>;
    [TOKEN_ACTION]: CustomEvent<TokenActionDetail>;
  }
}
