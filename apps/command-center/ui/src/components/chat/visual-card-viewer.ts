import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  buildVisualCardSrcDoc,
  clampVisualCardHeight,
  formatVisualAnnotationsPrompt,
  type InteractiveCardLink,
  type InteractiveCardReceipt,
  type InteractiveVisualCard,
  parseVisualBridgeMessage,
  resolveCommandCenterCardTarget,
  summarizeVisualAnnotations,
  VISUAL_CARD_DEFAULT_HEIGHT,
  type VisualBridgeHostMessage,
  type VisualCardAnnotation,
  type VisualCardPin,
  type VisualCardTheme,
} from '@farmslot/protocol';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';

export interface PendingVisualSelection {
  selector: string;
  tagName: string;
  textSnippet: string;
}

interface TrackedVisualAnnotation extends VisualCardAnnotation {
  localId: number;
}

interface RegisteredVisualFrame {
  viewer: VisualCardViewerElement;
  isInline: boolean;
}

const visualFrameRegistry = new WeakMap<MessageEventSource, RegisteredVisualFrame>();
let mountedVisualViewerCount = 0;

/** Shared O(1) window message router so mounted visual cards never fan out across all viewers. */
export function routeVisualBridgeMessageEvent(event: MessageEvent): boolean {
  if (!event.source) return false;
  const registration = visualFrameRegistry.get(event.source);
  if (!registration) return false;
  registration.viewer.handleBridgeMessage(event.data, registration.isInline);
  return true;
}

function attachSharedMessageListener(): void {
  if (mountedVisualViewerCount === 0 && typeof window !== 'undefined') {
    window.addEventListener('message', routeVisualBridgeMessageEvent);
  }
  mountedVisualViewerCount += 1;
}

function detachSharedMessageListener(): void {
  mountedVisualViewerCount = Math.max(0, mountedVisualViewerCount - 1);
  if (mountedVisualViewerCount === 0 && typeof window !== 'undefined') {
    window.removeEventListener('message', routeVisualBridgeMessageEvent);
  }
}

@customElement('visual-card-viewer')
export class VisualCardViewerElement extends LitElement {
  @property({ attribute: false }) card?: InteractiveVisualCard;
  @property() cardKey = '';
  @property() theme: VisualCardTheme = 'dark';
  @property({ type: Boolean }) disabled = false;
  @property() disabledReason = '';
  @property({ type: Boolean }) submitting = false;
  @property() error = '';
  @property({ attribute: false }) receipt?: InteractiveCardReceipt;
  @property({ attribute: false }) onSendAnnotations?: (
    replyText: string,
    summary: string,
  ) => Promise<boolean> | boolean;
  @property({ attribute: false }) onDismiss?: () => void;
  @property({ attribute: false }) onNavigateLink?: (
    event: MouseEvent,
    link: InteractiveCardLink,
  ) => void;
  /** When true, skips the inline card wrapper and opens straight into the fullscreen modal. */
  @property({ type: Boolean }) modalOnly = false;
  @property({ attribute: false }) onCloseModal?: () => void;
  @property({ attribute: false }) onJumpToMessage?: () => void;

  @state() private frameHeight = VISUAL_CARD_DEFAULT_HEIGHT;
  @state() private annotateMode = false;
  @state() private expanded = false;
  @state() private pendingSelection: PendingVisualSelection | null = null;
  @state() private pendingNote = '';
  @state() private annotations: TrackedVisualAnnotation[] = [];

  private nextAnnotationId = 1;
  private seededIdentity = '';
  private cachedSrcDocKey = '';
  private cachedSrcDoc = '';
  private expandTrigger: HTMLElement | null = null;
  private registeredInlineSource: MessageEventSource | null = null;
  private registeredModalSource: MessageEventSource | null = null;

  static override styles = css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    * {
      box-sizing: border-box;
    }
    .card {
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #323254;
      border-radius: ${unsafeCSS(radii.lg)};
      padding: 14px 16px;
      box-shadow: ${unsafeCSS(shadows.card)};
      display: grid;
      gap: 12px;
    }
    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .header-main {
      min-width: 0;
      flex: 1 1 220px;
      display: grid;
      gap: 4px;
    }
    .header-controls {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .eyebrow-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      border: 1px solid rgba(99, 102, 241, 0.45);
      background: rgba(99, 102, 241, 0.16);
      color: ${unsafeCSS(colors.accentHover)};
      white-space: nowrap;
    }
    .pill--ok {
      border-color: rgba(0, 255, 136, 0.38);
      background: rgba(0, 255, 136, 0.12);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .pill--warn {
      border-color: rgba(245, 158, 11, 0.48);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .pill--muted {
      border-color: #35355a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .title {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeMd)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
      line-height: 1.35;
    }
    .summary {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.45;
      white-space: pre-wrap;
    }
    .frame-shell {
      position: relative;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2b2b4a;
      background: ${unsafeCSS(colors.bgBase)};
      overflow: hidden;
    }
    .frame-shell--annotating {
      border-color: ${unsafeCSS(colors.accent)};
      box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.35);
    }
    .visual-iframe {
      display: block;
      width: 100%;
      border: 0;
      background: ${unsafeCSS(colors.bgBase)};
      transition: height 0.12s ease;
    }
    .annotate-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      font-size: 11px;
      color: ${unsafeCSS(colors.accentHover)};
      background: rgba(99, 102, 241, 0.14);
      border-bottom: 1px solid rgba(99, 102, 241, 0.32);
    }
    .composer {
      display: grid;
      gap: 8px;
      padding: 10px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid rgba(99, 102, 241, 0.45);
      background: rgba(99, 102, 241, 0.08);
    }
    .composer-target {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 11px;
    }
    .selector-chip {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid #35355a;
      color: ${unsafeCSS(colors.accentHover)};
      font-size: 11px;
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .snippet-preview {
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 11px;
      overflow-wrap: anywhere;
    }
    .composer-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .note-input {
      flex: 1 1 200px;
      padding: 7px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #30304d;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    .note-input:focus {
      outline: none;
      border-color: ${unsafeCSS(colors.accent)};
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.24);
    }
    .annotation-list {
      display: grid;
      gap: 6px;
    }
    .annotation-item {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2b2b4a;
      background: ${unsafeCSS(colors.bgCard)};
    }
    .annotation-index {
      flex: none;
      width: 20px;
      height: 20px;
      border-radius: 999px;
      background: ${unsafeCSS(colors.accent)};
      color: #ffffff;
      font-size: 11px;
      font-weight: 700;
      display: inline-grid;
      place-items: center;
    }
    .annotation-body {
      flex: 1;
      min-width: 0;
      display: grid;
      gap: 3px;
    }
    .annotation-note {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textPrimary)};
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .btn {
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      padding: 6px 11px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      cursor: pointer;
      transition:
        border-color 0.14s ease,
        background 0.14s ease;
    }
    .btn:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .btn:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .btn--active {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.28);
      color: #ffffff;
    }
    .btn--primary {
      background: rgba(99, 102, 241, 0.26);
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .btn--primary:hover:not(:disabled) {
      background: rgba(99, 102, 241, 0.38);
    }
    .btn--ghost {
      background: transparent;
      border-color: #2b2b46;
      color: ${unsafeCSS(colors.textSecondary)};
      font-weight: 500;
    }
    .btn--ghost:hover:not(:disabled) {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: #46466d;
      background: rgba(255, 255, 255, 0.04);
    }
    .btn--icon {
      padding: 3px 7px;
      font-size: 11px;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding-top: 2px;
    }
    .actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .nav-links {
      display: grid;
      gap: 6px;
    }
    .nav-link {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2e2e4f;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      text-decoration: none;
    }
    .nav-link:hover {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .nav-link-label {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      color: ${unsafeCSS(colors.accentHover)};
    }
    .nav-link-desc {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .muted {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .error {
      font-size: 11px;
      color: ${unsafeCSS(colors.statusFail)};
    }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 1200;
      background: rgba(5, 5, 12, 0.84);
      display: grid;
      place-items: center;
      padding: ${unsafeCSS(spacing.xl)};
    }
    .modal-dialog {
      width: min(1160px, 96vw);
      max-height: 92vh;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #35355c;
      border-radius: ${unsafeCSS(radii.lg)};
      box-shadow: ${unsafeCSS(shadows.elevated)};
      padding: 16px;
      display: grid;
      grid-template-rows: auto minmax(260px, 1fr) auto;
      gap: 12px;
      overflow: hidden;
    }
    .modal-frame-shell {
      min-height: 260px;
      height: 100%;
      display: flex;
      flex-direction: column;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2b2b4a;
      background: ${unsafeCSS(colors.bgBase)};
      overflow: hidden;
    }
    .modal-iframe {
      flex: 1 1 auto;
      width: 100%;
      min-height: 360px;
      border: 0;
      background: ${unsafeCSS(colors.bgBase)};
    }
    .modal-annotations {
      max-height: 240px;
      overflow-y: auto;
      display: grid;
      gap: 8px;
    }
  `;

  private get effectiveCardId(): string {
    return this.card?.id || this.cardKey || 'visual-card';
  }

  private currentIdentity(): string {
    return this.card ? `${this.cardKey}::${JSON.stringify(this.card)}` : '';
  }

  private get srcDoc(): string {
    const card = this.card;
    if (!card) return '';
    const key = `${this.effectiveCardId}::${this.theme}::${card.annotatable}::${card.html}`;
    if (key !== this.cachedSrcDocKey) {
      this.cachedSrcDocKey = key;
      this.cachedSrcDoc = buildVisualCardSrcDoc({
        html: card.html,
        theme: this.theme,
        cardId: this.effectiveCardId,
        annotatable: card.annotatable,
      });
    }
    return this.cachedSrcDoc;
  }

  private registerFrameWindow(source: MessageEventSource | null, isInline: boolean): void {
    const previous = isInline ? this.registeredInlineSource : this.registeredModalSource;
    if (previous && previous !== source) {
      visualFrameRegistry.delete(previous);
    }
    if (isInline) {
      this.registeredInlineSource = source;
    } else {
      this.registeredModalSource = source;
    }
    if (source) {
      visualFrameRegistry.set(source, { viewer: this, isInline });
    }
  }

  private unregisterAllFrames(): void {
    if (this.registeredInlineSource) {
      visualFrameRegistry.delete(this.registeredInlineSource);
      this.registeredInlineSource = null;
    }
    if (this.registeredModalSource) {
      visualFrameRegistry.delete(this.registeredModalSource);
      this.registeredModalSource = null;
    }
  }

  private syncFrameRegistrations(): void {
    const inlineFrame = this.shadowRoot?.querySelector<HTMLIFrameElement>(
      '[data-testid="visual-card-iframe"]',
    );
    const modalFrame = this.shadowRoot?.querySelector<HTMLIFrameElement>(
      '[data-testid="visual-card-modal-iframe"]',
    );
    this.registerFrameWindow(inlineFrame?.contentWindow ?? null, true);
    this.registerFrameWindow(modalFrame?.contentWindow ?? null, false);
  }

  /** Handle a bridge message already verified to originate from one of this viewer's iframes. */
  handleBridgeMessage(rawData: unknown, fromInline: boolean): void {
    const msg = parseVisualBridgeMessage(rawData);
    if (!msg || msg.cardId !== this.effectiveCardId) return;

    if (msg.type === 'farmslot-visual:height') {
      if (fromInline) {
        this.frameHeight = clampVisualCardHeight(msg.height);
      }
      return;
    }

    if (msg.type === 'farmslot-visual:select') {
      if (!this.card?.annotatable || !this.annotateMode) return;
      this.pendingSelection = {
        selector: msg.selector,
        tagName: msg.tagName,
        textSnippet: msg.textSnippet,
      };
      this.pendingNote = '';
      void this.updateComplete.then(() => {
        const input = this.shadowRoot?.querySelector<HTMLInputElement>(
          '[data-testid="visual-annotation-input"]',
        );
        input?.focus();
      });
    }
  }

  private readonly handleKeydown = (event: KeyboardEvent): void => {
    if (this.expanded && event.key === 'Escape') {
      event.preventDefault();
      this.closeExpanded();
    }
  };

  override connectedCallback(): void {
    super.connectedCallback();
    attachSharedMessageListener();
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleKeydown);
    }
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unregisterAllFrames();
    detachSharedMessageListener();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeydown);
    }
    this.expandTrigger = null;
  }

  protected override updated(): void {
    this.syncFrameRegistrations();
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('card') || changed.has('cardKey') || changed.has('modalOnly')) {
      const nextIdentity = this.currentIdentity();
      if (nextIdentity !== this.seededIdentity) {
        this.seededIdentity = nextIdentity;
        this.frameHeight = clampVisualCardHeight(this.card?.height ?? VISUAL_CARD_DEFAULT_HEIGHT);
        this.annotateMode = false;
        this.expanded = this.modalOnly;
        this.pendingSelection = null;
        this.pendingNote = '';
        this.annotations = [];
      } else if (this.modalOnly && !this.expanded) {
        this.expanded = true;
      }
    }
  }

  private currentPins(): VisualCardPin[] {
    const pins: VisualCardPin[] = this.annotations.map((entry, idx) => ({
      selector: entry.selector,
      index: idx + 1,
    }));
    if (this.pendingSelection) {
      pins.push({ selector: this.pendingSelection.selector, index: pins.length + 1 });
    }
    return pins;
  }

  private postToFrames(message: VisualBridgeHostMessage): void {
    const frames = this.shadowRoot?.querySelectorAll<HTMLIFrameElement>(
      '[data-testid="visual-card-iframe"], [data-testid="visual-card-modal-iframe"]',
    );
    if (!frames) return;
    for (const frame of frames) {
      try {
        frame.contentWindow?.postMessage(message, '*');
      } catch {
        // Ignore detached iframe windows.
      }
    }
  }

  private syncFrameState(): void {
    this.syncFrameRegistrations();
    this.postToFrames({ type: 'farmslot-visual:set-annotate', enabled: this.annotateMode });
    this.postToFrames({ type: 'farmslot-visual:sync-pins', pins: this.currentPins() });
  }

  private toggleAnnotate(): void {
    if (!this.card?.annotatable) return;
    this.annotateMode = !this.annotateMode;
    if (!this.annotateMode) {
      this.pendingSelection = null;
      this.pendingNote = '';
    }
    this.syncFrameState();
  }

  private openExpanded(trigger?: HTMLElement | null): void {
    this.expandTrigger = trigger ?? null;
    this.expanded = true;
    void this.updateComplete.then(() => {
      const closeBtn = this.shadowRoot?.querySelector<HTMLButtonElement>(
        '[data-testid="visual-card-modal-close"]',
      );
      closeBtn?.focus();
    });
  }

  private closeExpanded(): void {
    const trigger = this.expandTrigger;
    this.expanded = false;
    this.expandTrigger = null;
    this.registerFrameWindow(null, false);
    if (trigger && typeof trigger.focus === 'function') {
      trigger.focus();
    }
    this.onCloseModal?.();
  }

  private pinPendingAnnotation(): void {
    const selection = this.pendingSelection;
    const note = this.pendingNote.trim();
    if (!selection || !note) return;
    const localId = this.nextAnnotationId;
    this.nextAnnotationId += 1;
    this.annotations = [
      ...this.annotations,
      {
        localId,
        selector: selection.selector,
        tagName: selection.tagName,
        ...(selection.textSnippet ? { textSnippet: selection.textSnippet } : {}),
        note,
      },
    ];
    this.pendingSelection = null;
    this.pendingNote = '';
    this.syncFrameState();
  }

  private cancelPendingSelection(): void {
    this.pendingSelection = null;
    this.pendingNote = '';
    this.syncFrameState();
  }

  private removeAnnotation(index: number): void {
    this.annotations = this.annotations.filter((_, idx) => idx !== index);
    this.syncFrameState();
  }

  private clearAnnotations(): void {
    this.annotations = [];
    this.pendingSelection = null;
    this.pendingNote = '';
    this.postToFrames({ type: 'farmslot-visual:clear-pins' });
  }

  private async sendAnnotations(): Promise<void> {
    const card = this.card;
    if (!card || this.disabled || this.submitting || this.annotations.length === 0) return;
    const snapshot = [...this.annotations];
    const sentIds = new Set(snapshot.map((entry) => entry.localId));
    const replyText = formatVisualAnnotationsPrompt({
      title: card.title,
      annotations: snapshot,
    });
    const summary = summarizeVisualAnnotations(snapshot);
    const ok = this.onSendAnnotations ? await this.onSendAnnotations(replyText, summary) : true;
    if (ok !== false) {
      const remaining = this.annotations.filter((entry) => !sentIds.has(entry.localId));
      this.annotations = remaining;
      const hasUnsentWork = remaining.length > 0 || this.pendingSelection !== null;
      if (!hasUnsentWork) {
        this.annotateMode = false;
        this.expanded = false;
        this.registerFrameWindow(null, false);
      }
      this.syncFrameState();
    }
  }

  private renderAnnotationPanel() {
    const count = this.annotations.length;
    const sendLabel =
      count === 1 ? 'Send 1 annotation to agent' : `Send ${count} annotations to agent`;
    const sendBlocked = this.disabled || this.submitting || this.receipt?.phase === 'queued';

    return html`
      ${this.pendingSelection
        ? html`<div class="composer" data-testid="visual-annotation-composer">
            <div class="composer-target">
              <span class="pill">Pin #${count + 1}</span>
              <code class="selector-chip">${this.pendingSelection.selector}</code>
              <span class="muted">&lt;${this.pendingSelection.tagName}&gt;</span>
              ${this.pendingSelection.textSnippet
                ? html`<span class="snippet-preview">"${this.pendingSelection.textSnippet}"</span>`
                : nothing}
            </div>
            <div class="composer-row">
              <input
                type="text"
                class="note-input"
                data-testid="visual-annotation-input"
                aria-label="Annotation note"
                placeholder="Describe what to change or clarify here…"
                .value=${this.pendingNote}
                @input=${(event: Event) => {
                  this.pendingNote = (event.target as HTMLInputElement).value;
                }}
                @keydown=${(event: KeyboardEvent) => {
                  if (event.key === 'Enter' && this.pendingNote.trim()) {
                    event.preventDefault();
                    this.pinPendingAnnotation();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    this.cancelPendingSelection();
                  }
                }}
              />
              <button
                type="button"
                class="btn btn--primary"
                data-testid="visual-annotation-pin"
                ?disabled=${!this.pendingNote.trim()}
                @click=${() => this.pinPendingAnnotation()}
              >
                Pin note
              </button>
              <button
                type="button"
                class="btn btn--ghost"
                data-testid="visual-annotation-cancel"
                @click=${() => this.cancelPendingSelection()}
              >
                Cancel
              </button>
            </div>
          </div>`
        : nothing}
      ${count > 0
        ? html`<div class="annotation-list" data-testid="visual-annotation-list">
              ${this.annotations.map(
                (item, idx) =>
                  html`<div class="annotation-item" data-testid="visual-annotation-item">
                    <span class="annotation-index" aria-hidden="true">${idx + 1}</span>
                    <div class="annotation-body">
                      <div class="composer-target">
                        <code class="selector-chip">${item.selector}</code>
                        ${item.textSnippet
                          ? html`<span class="snippet-preview">"${item.textSnippet}"</span>`
                          : nothing}
                      </div>
                      <div class="annotation-note">${item.note}</div>
                    </div>
                    <button
                      type="button"
                      class="btn btn--ghost btn--icon"
                      data-testid="visual-annotation-remove"
                      aria-label=${`Remove annotation ${idx + 1}`}
                      @click=${() => this.removeAnnotation(idx)}
                    >
                      ×
                    </button>
                  </div>`,
              )}
            </div>
            <div class="actions">
              <button
                type="button"
                class="btn btn--primary"
                data-testid="visual-annotation-send"
                ?disabled=${sendBlocked}
                @click=${() => void this.sendAnnotations()}
              >
                ${this.submitting ? 'Sending…' : sendLabel}
              </button>
              <button
                type="button"
                class="btn btn--ghost"
                data-testid="visual-annotation-clear"
                ?disabled=${this.submitting}
                @click=${() => this.clearAnnotations()}
              >
                Clear
              </button>
            </div>`
        : nothing}
    `;
  }

  private renderLinks(links?: readonly InteractiveCardLink[]) {
    if (!links?.length) return nothing;
    return html`<div class="nav-links" data-testid="interactive-card-links">
      ${links.map((link) => {
        const hash = resolveCommandCenterCardTarget(link.target);
        return html`<a
          class="nav-link"
          data-testid="interactive-card-link"
          data-target-view=${link.target.view}
          href=${hash}
          @click=${(event: MouseEvent) => this.onNavigateLink?.(event, link)}
        >
          <span>
            <span class="nav-link-label">${link.label}</span>
            ${link.description
              ? html`<div class="nav-link-desc">${link.description}</div>`
              : nothing}
          </span>
          <span class="muted" aria-hidden="true">→</span>
        </a>`;
      })}
    </div>`;
  }

  private renderExpandedModal(card: InteractiveVisualCard) {
    if (!this.expanded) return nothing;
    return html`<div
      class="modal-backdrop"
      data-testid="visual-card-modal"
      role="dialog"
      aria-modal="true"
      aria-label=${card.title}
      @click=${(event: Event) => {
        if (event.target === event.currentTarget) this.closeExpanded();
      }}
    >
      <div class="modal-dialog">
        <div class="header">
          <div class="header-main">
            <div class="eyebrow-row">
              <span class="pill">Visual</span>
              ${this.annotateMode ? html`<span class="pill pill--ok">Annotate On</span>` : nothing}
            </div>
            <h4 class="title">${card.title}</h4>
            ${card.summary || card.detail
              ? html`<p class="summary">${card.summary ?? card.detail}</p>`
              : nothing}
          </div>
          <div class="header-controls">
            ${this.onJumpToMessage
              ? html`<button
                  type="button"
                  class="btn btn--ghost"
                  data-testid="visual-card-modal-jump"
                  @click=${() => this.onJumpToMessage?.()}
                >
                  Jump to message
                </button>`
              : nothing}
            ${card.annotatable
              ? html`<button
                  type="button"
                  class="btn ${this.annotateMode ? 'btn--active' : ''}"
                  data-testid="visual-card-modal-annotate"
                  aria-pressed=${String(this.annotateMode)}
                  @click=${() => this.toggleAnnotate()}
                >
                  ${this.annotateMode ? 'Annotating' : 'Annotate'}
                </button>`
              : nothing}
            <button
              type="button"
              class="btn btn--ghost"
              data-testid="visual-card-modal-close"
              @click=${() => this.closeExpanded()}
            >
              Close
            </button>
          </div>
        </div>
        <div class="modal-frame-shell ${this.annotateMode ? 'frame-shell--annotating' : ''}">
          ${this.annotateMode
            ? html`<div class="annotate-banner">
                <span>Click any element inside the visual to pin feedback.</span>
                <span>${this.annotations.length} pinned</span>
              </div>`
            : nothing}
          <iframe
            class="modal-iframe"
            data-testid="visual-card-modal-iframe"
            title=${`${card.title} (expanded)`}
            sandbox="allow-scripts"
            referrerpolicy="no-referrer"
            .srcdoc=${this.srcDoc}
            @load=${() => this.syncFrameState()}
          ></iframe>
        </div>
        <div class="modal-annotations">
          ${this.renderAnnotationPanel()}
          ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
        </div>
      </div>
    </div>`;
  }

  override render() {
    const card = this.card;
    if (!card) return nothing;
    if (this.modalOnly) {
      return this.renderExpandedModal(card);
    }
    const summaryText = card.summary ?? card.detail;
    const receiptBadge =
      this.receipt?.phase === 'submitted'
        ? html`<span class="pill pill--ok" data-testid="visual-card-receipt"
            >Sent · ${this.receipt.summary}</span
          >`
        : this.receipt?.phase === 'queued'
          ? html`<span class="pill pill--warn" data-testid="visual-card-receipt"
              >Queued · ${this.receipt.summary}</span
            >`
          : nothing;

    return html`<section
      class="card"
      data-testid="native-interactive-card"
      data-card-kind="visual"
      data-card-phase=${this.receipt?.phase ?? 'open'}
      aria-label=${card.title}
    >
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">Visual</span>
            ${receiptBadge}
            ${this.annotateMode
              ? html`<span class="pill pill--ok" data-testid="visual-annotate-active"
                  >Annotate On</span
                >`
              : nothing}
          </div>
          <h4 class="title">${card.title}</h4>
          ${summaryText ? html`<p class="summary">${summaryText}</p>` : nothing}
        </div>
        <div class="header-controls">
          ${card.annotatable
            ? html`<button
                type="button"
                class="btn ${this.annotateMode ? 'btn--active' : ''}"
                data-testid="visual-card-annotate-toggle"
                aria-pressed=${String(this.annotateMode)}
                @click=${() => this.toggleAnnotate()}
              >
                ${this.annotateMode ? 'Annotating' : 'Annotate'}
              </button>`
            : nothing}
          <button
            type="button"
            class="btn"
            data-testid="visual-card-expand"
            @click=${(event: Event) =>
              this.openExpanded(
                event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
              )}
          >
            Expand
          </button>
        </div>
      </div>

      <div class="frame-shell ${this.annotateMode ? 'frame-shell--annotating' : ''}">
        ${this.annotateMode
          ? html`<div class="annotate-banner" data-testid="visual-annotate-banner">
              <span>Click any element inside the visual to pin feedback.</span>
              <span>${this.annotations.length} pinned</span>
            </div>`
          : nothing}
        <iframe
          class="visual-iframe"
          data-testid="visual-card-iframe"
          title=${card.title}
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          style=${`height: ${this.frameHeight}px;`}
          .srcdoc=${this.srcDoc}
          @load=${() => this.syncFrameState()}
        ></iframe>
      </div>

      ${!this.expanded ? this.renderAnnotationPanel() : nothing} ${this.renderLinks(card.links)}
      ${this.error && !this.expanded
        ? html`<div class="error" role="alert">${this.error}</div>`
        : nothing}

      <div class="footer">
        <div class="actions">
          ${this.onDismiss
            ? html`<button
                type="button"
                class="btn btn--ghost"
                data-testid="interactive-card-dismiss"
                ?disabled=${this.submitting || this.receipt?.phase === 'queued'}
                @click=${() => this.onDismiss?.()}
              >
                Dismiss
              </button>`
            : nothing}
        </div>
        ${this.disabled && this.disabledReason
          ? html`<span class="muted">${this.disabledReason}</span>`
          : nothing}
      </div>
      ${this.renderExpandedModal(card)}
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'visual-card-viewer': VisualCardViewerElement;
  }
}
