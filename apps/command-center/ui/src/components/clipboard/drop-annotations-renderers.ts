import { html, nothing, type TemplateResult } from 'lit';
import { styleMap } from 'lit/directives/style-map.js';

import {
  DROP_NOTE_INTENT_LABELS,
  DROP_NOTE_INTENTS,
  type DropNote,
  type DropNoteAnchor,
  type DropNoteIntent,
  dropNoteIntent,
  dropNoteLocation,
  type DropNoteRegion,
} from '@farmslot/protocol';

import '../shared/voice-field.js';

import type { DropAnnotationsController } from './drop-annotations-controller.js';
import {
  renderCheckerFrame,
  renderLayoutDrawer,
  renderReviewFrame,
} from './drop-review-renderers.js';

const SHAPE_LABELS = { pin: 'Pin', box: 'Box', inspect: 'Inspect' } as const;

const INTENTS: Record<DropNoteIntent, { does: string; prompt: string }> = {
  ask: { does: 'Answered in Chat; the drop stays as it is', prompt: 'Your question' },
  change: { does: 'The drop is revised in place', prompt: 'What should change' },
  explore: { does: 'This detail is expanded', prompt: 'What to go deeper on' },
};

function plural(count: number): string {
  return `${count} ${count === 1 ? 'note' : 'notes'}`;
}

/** `Annotate` (with the note count) for a drop that takes notes; nothing otherwise. */
export function renderAnnotateToggle(
  ctrl: DropAnnotationsController,
): TemplateResult | typeof nothing {
  if (!ctrl.surface) return nothing;
  const count = ctrl.notes.length;
  return html`<button
      class="btn"
      data-testid="dn-annotate"
      aria-pressed=${ctrl.active}
      title=${ctrl.active ? 'Stop annotating (Escape)' : 'Add review notes to this drop'}
      @click=${() => ctrl.toggle()}
    >
      ${ctrl.active ? 'Done' : 'Annotate'}${count
        ? html`<span class="dn-count" data-testid="dn-count">${count}</span>`
        : nothing}
    </button>
    ${ctrl.active && ctrl.surface === 'overlay'
      ? html`<span class="dn-shape" role="group" aria-label="Note shape">
          ${ctrl.shapes.map(
            (shape) =>
              html`<button
                class="btn"
                data-testid="dn-shape-${shape}"
                aria-pressed=${ctrl.shape === shape}
                @click=${() => ctrl.setShape(shape)}
              >
                ${SHAPE_LABELS[shape]}
              </button>`,
          )}
        </span>`
      : nothing}`;
}

function regionStyle(region: DropNoteRegion) {
  return styleMap({
    left: `${region.xPct}%`,
    top: `${region.yPct}%`,
    ...(region.wPct !== undefined && region.hPct !== undefined
      ? { width: `${region.wPct}%`, height: `${region.hPct}%` }
      : {}),
  });
}

function renderMark(region: DropNoteRegion, label: string, active: boolean) {
  return region.wPct !== undefined
    ? html`<div class="dn-box" ?data-active=${active} style=${regionStyle(region)}>
        <span>${label}</span>
      </div>`
    : html`<div class="dn-pin" ?data-active=${active} style=${regionStyle(region)}>${label}</div>`;
}

/**
 * A sandboxed frame or image under a transparent layer. The layer takes the pointer only while
 * annotating; off, every click and scroll reaches the drop. The frame itself is never touched:
 * Inspect shows a static copy over it, with the layer out of the way.
 */
export function renderOverlayStage(
  ctrl: DropAnnotationsController,
  content: TemplateResult,
  kind: 'frame' | 'image',
): TemplateResult {
  const pending = ctrl.composer?.anchor.region;
  return html`<div class="dn-stage dn-${kind}">
    ${content}${ctrl.inspecting ? renderReviewFrame(ctrl.review) : nothing}
    <div
      class="dn-layer"
      data-testid="dn-layer"
      data-mode=${ctrl.mode}
      @pointerdown=${(event: PointerEvent) => ctrl.pointerDown(event)}
      @pointermove=${(event: PointerEvent) => ctrl.pointerMove(event)}
      @pointerup=${(event: PointerEvent) => ctrl.pointerUp(event)}
      @pointercancel=${(event: PointerEvent) => ctrl.pointerCancel(event)}
      @lostpointercapture=${(event: PointerEvent) => ctrl.pointerCancel(event)}
    >
      ${ctrl.annotating && !ctrl.inspecting
        ? ctrl.currentNotes.map(({ note, number }) =>
            note.region
              ? renderMark(note.region, String(number), ctrl.activeId === note.id)
              : nothing,
          )
        : nothing}
      ${ctrl.gesture.region ? renderMark(ctrl.gesture.region, '', false) : nothing}
      ${pending && !ctrl.composer?.editingId ? renderMark(pending, '…', true) : nothing}
    </div>
  </div>`;
}

/** Rendered markdown with a `+` on the hovered block and `Add note` on a selection. */
export function renderMarkdownAnnotations(
  ctrl: DropAnnotationsController,
  doc: TemplateResult,
): TemplateResult {
  const trigger = ctrl.trigger;
  return html`<div
    class="dn-md"
    ?data-active=${ctrl.active}
    @mousemove=${(event: MouseEvent) =>
      event.currentTarget instanceof Element && ctrl.hoverBlock(event, event.currentTarget)}
    @mouseup=${(event: MouseEvent) =>
      event.currentTarget instanceof Element && ctrl.checkSelection(event.currentTarget)}
    @scroll=${{ handleEvent: () => ctrl.hideTrigger(), capture: true }}
  >
    ${doc}
    ${trigger
      ? html`<button
          class="dn-trigger"
          data-testid=${trigger.label === '+' ? 'dn-block-note' : 'dn-selection-note'}
          title="Add a note here"
          style=${styleMap({ top: `${trigger.top}px`, left: `${trigger.left}px` })}
          @mousedown=${(event: Event) => event.preventDefault()}
          @click=${() => ctrl.begin(trigger.anchor)}
        >
          ${trigger.label}
        </button>`
      : nothing}
  </div>`;
}

/** The page's own words, always as text. */
function renderQuote(anchor: DropNoteAnchor) {
  const quote = anchor.dom?.quote ?? anchor.quote;
  return quote ? html`<span class="dn-quote">“${quote}”</span>` : nothing;
}

/** What the session should do with the note. */
function renderIntents(ctrl: DropAnnotationsController, chosen: DropNoteIntent) {
  return html`<div class="dn-row" role="group" aria-label="What this note asks for">
    ${DROP_NOTE_INTENTS.map(
      (intent) =>
        html`<button
          class="btn"
          data-testid="dn-intent-${intent}"
          aria-pressed=${intent === chosen}
          title=${INTENTS[intent].does}
          @click=${() => ctrl.setIntent(intent)}
        >
          ${DROP_NOTE_INTENT_LABELS[intent]}
        </button>`,
    )}
    <span class="dn-where" data-testid="dn-intent-does">${INTENTS[chosen].does}</span>
  </div>`;
}

function renderComposer(ctrl: DropAnnotationsController) {
  const composer = ctrl.composer;
  if (!composer) return nothing;
  const save = (event: Event) => {
    const form =
      event.currentTarget instanceof Element ? event.currentTarget.closest('.dn-compose') : null;
    const field = form?.querySelector('textarea');
    if (field) ctrl.save(field.value);
  };
  return html`<div class="dn-compose" data-testid="dn-composer-box">
    <div class="dn-where">
      ${composer.editingId ? 'Edit note' : 'New note'} · ${dropNoteLocation(composer.anchor)}
    </div>
    ${renderQuote(composer.anchor)}${renderIntents(ctrl, composer.intent)}
    <voice-field .subject=${composer.editingId ?? dropNoteLocation(composer.anchor)}>
      <textarea
        data-dn="composer"
        data-testid="dn-composer"
        placeholder="${INTENTS[composer.intent].prompt} (Cmd/Ctrl+Enter to save, Escape to cancel)"
        .value=${composer.text}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save(event);
          }
        }}
      ></textarea>
    </voice-field>
    <div class="dn-row">
      <button class="btn primary" data-testid="dn-save" @click=${save}>Save note</button>
      <button class="btn" data-testid="dn-cancel" @click=${() => ctrl.cancel()}>Cancel</button>
    </div>
  </div>`;
}

function renderNote(ctrl: DropAnnotationsController, note: DropNote, number: number) {
  const stale = note.sha256 !== ctrl.version;
  const intent = dropNoteIntent(note);
  return html`<li class="dn-note" data-testid="dn-note" ?data-active=${ctrl.activeId === note.id}>
    <span class="dn-note-num">${number}</span>
    <button class="dn-note-main" data-testid="dn-note-jump" @click=${() => ctrl.jumpTo(note.id)}>
      <span class="dn-where"
        ><strong data-testid="dn-note-intent" data-intent=${intent}
          >${DROP_NOTE_INTENT_LABELS[intent]}</strong
        >
        · ${dropNoteLocation(note)}${stale ? ' · earlier version' : ''}</span
      >
      ${renderQuote(note)}
      <span data-testid="dn-note-text">${note.text}</span>
    </button>
    ${ctrl.review.reattach?.noteId === note.id
      ? html`<button
          class="btn primary"
          data-testid="dn-note-reattach"
          title="Found once in this version: ${dropNoteLocation({
            dom: ctrl.review.reattach.target,
          })}"
          @click=${() => ctrl.reattach()}
        >
          Reattach
        </button>`
      : nothing}
    <button
      class="btn"
      data-testid="dn-note-edit"
      ?disabled=${ctrl.sending}
      @click=${() => ctrl.edit(note.id)}
    >
      Edit
    </button>
    <button
      class="btn"
      data-testid="dn-note-delete"
      aria-label="Delete note ${number}"
      ?disabled=${ctrl.sending}
      @click=${() => ctrl.remove(note.id)}
    >
      Delete
    </button>
  </li>`;
}

function trayHint(ctrl: DropAnnotationsController): string {
  if (ctrl.surface === 'markdown') return 'Select text or use + beside a block.';
  return ctrl.inspecting
    ? 'Click an element or a diagram part, or select text.'
    : 'Click to pin, or drag a box.';
}

/** Notes, where they go, and Send / Copy. Hidden while there is nothing to show. */
export function renderNotesTray(ctrl: DropAnnotationsController): TemplateResult | typeof nothing {
  const count = ctrl.notes.length;
  const idle = !count && !ctrl.active && !ctrl.composer && !ctrl.canUndo;
  const layout = renderLayoutDrawer(ctrl);
  if (!ctrl.surface || (idle && layout === nothing && !ctrl.error && !ctrl.notice)) return nothing;
  const { options } = ctrl.targets;
  const target = ctrl.target;
  return html`<section class="dn-tray" data-testid="dn-tray" aria-label="Review notes">
    <div class="dn-row">
      <button
        class="btn"
        data-testid="dn-tray-toggle"
        aria-expanded=${ctrl.trayOpen}
        @click=${() => ctrl.toggleTray()}
      >
        ${plural(count)} ${ctrl.trayOpen ? '▾' : '▸'}
      </button>
      <span class="dn-grow">
        ${ctrl.notice
          ? html`<span class="dn-notice" role="status" data-testid="dn-notice"
              >${ctrl.notice}</span
            >`
          : !count && ctrl.active
            ? trayHint(ctrl)
            : nothing}
      </span>
      ${ctrl.canUndo
        ? html`<button class="btn" data-testid="dn-undo" @click=${() => ctrl.undo()}>Undo</button>`
        : nothing}
      ${count
        ? html`<button
            class="btn primary"
            data-testid="dn-send"
            ?disabled=${ctrl.sending || !target || Boolean(ctrl.composer)}
            @click=${() => void ctrl.send()}
          >
            ${ctrl.sending ? 'Sending…' : `Send ${plural(count)}`}
          </button>`
        : nothing}
    </div>
    ${ctrl.error
      ? html`<div class="dn-error" role="alert" data-testid="dn-error">${ctrl.error}</div>`
      : nothing}
    ${renderComposer(ctrl)}${layout}
    ${ctrl.trayOpen && count
      ? html`<ol class="dn-notes">
          ${ctrl.notes.map((note, index) => renderNote(ctrl, note, index + 1))}
        </ol>`
      : nothing}
    ${count
      ? html`<div class="dn-row">
          <label class="dn-grow">
            Send to
            <select
              data-testid="dn-target"
              .value=${target?.key ?? ''}
              @change=${(event: Event) =>
                event.target instanceof HTMLSelectElement && ctrl.selectTarget(event.target.value)}
            >
              ${target
                ? nothing
                : html`<option value="" selected>
                    ${options.length ? 'Choose a session' : 'No live chat session'}
                  </option>`}
              ${options.map(
                (option) =>
                  html`<option value=${option.key} ?selected=${option.key === target?.key}>
                    ${option.label}
                  </option>`,
              )}
            </select>
          </label>
          <button class="btn" data-testid="dn-copy" @click=${() => void ctrl.copy()}>
            Copy as Markdown
          </button>
        </div>`
      : nothing}
  </section>`;
}

/**
 * The previewed drop with its notes tray. While pins and boxes are drawn, the tray floats over the
 * bottom of an HTML or image preview, so the preview's size (and every mark's place) holds still;
 * otherwise it sits below, and the whole drop stays reachable. A `cover` hides both, still mounted.
 */
export function renderAnnotatedBody(
  ctrl: DropAnnotationsController,
  body: TemplateResult,
  cover?: TemplateResult,
): TemplateResult {
  return html`<div
    class="dn-body"
    ?data-covered=${Boolean(cover)}
    ?data-floating-tray=${ctrl.surface === 'overlay' && ctrl.annotating && !ctrl.inspecting}
  >
    ${body}${renderNotesTray(ctrl)}${renderCheckerFrame(ctrl.review)}${cover ?? nothing}
  </div>`;
}
