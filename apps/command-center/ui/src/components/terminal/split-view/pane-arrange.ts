import { html, nothing } from 'lit';

import {
  saveTerminalNativePanes,
  saveTerminalPaneOrder,
  saveTerminalSessionTints,
} from '../../../utils/terminal-split-storage.js';
import { encodeNativePaneKey } from '../split-view-model.js';

import { movePaneKey, shiftPaneKey, sortByKeys } from './pane-order.js';
import {
  SESSION_TINTS,
  sessionTintAccent,
  type SessionTintId,
  withSessionTint,
} from './session-tint.js';
import type { TerminalSplitViewHost } from './types.js';

const PANE_DRAG_TYPE = 'application/x-farmslot-pane';

/** Displayed pane keys in visual order, plus every selected pane (some may exceed capacity). */
export interface PaneKeys {
  visible: readonly string[];
  all: readonly string[];
}

/**
 * Reorders touch displayed panes only; panes beyond layout capacity keep their place after them.
 * Chat panes are also reordered in the canonical selection, which the Sessions URL
 * (\`nativePanes\`) records as a new history entry, so copied links and Back/Forward keep it.
 */
function commitPaneOrder(host: TerminalSplitViewHost, keys: PaneKeys, visible: string[]): void {
  const next = [...visible, ...keys.all.filter((key) => !visible.includes(key))];
  host._paneOrder = next;
  saveTerminalPaneOrder(next);
  host._selectedNativeSessions = sortByKeys(
    host._selectedNativeSessions,
    next,
    encodeNativePaneKey,
  );
  saveTerminalNativePanes(host._selectedNativeSessions);
}

export function setSessionTint(
  host: TerminalSplitViewHost,
  key: string,
  tint: SessionTintId | null,
): void {
  host._sessionTints = withSessionTint(host._sessionTints, key, tint);
  host._tintPickerOpen = null;
  saveTerminalSessionTints(host._sessionTints);
}

export function renderSessionTintPicker(
  host: TerminalSplitViewHost,
  key: string,
  name: string,
  surface: 'card' | 'pane',
) {
  const current = host._sessionTints[key];
  // Card and pane share the tint but each opens its own swatch row.
  const pickerId = `${surface}:${key}`;
  const open = host._tintPickerOpen === pickerId;
  return html`<span class="tint-picker" data-tint-picker=${key}>
    <button
      type="button"
      class="worker-chip-btn tint-toggle"
      aria-expanded=${open ? 'true' : 'false'}
      aria-label=${`Session color for ${name}`}
      title="Session color"
      data-tint-toggle=${key}
      @click=${() => {
        host._tintPickerOpen = open ? null : pickerId;
      }}
    >
      <span
        class="tint-swatch ${current ? '' : 'none'}"
        style=${current ? `--swatch:${sessionTintAccent(current)}` : ''}
      ></span>
    </button>
    ${open
      ? html`<span class="tint-options" role="group" aria-label="Session colors">
          <button
            type="button"
            class="tint-option reset"
            title="Default"
            aria-label="Default color"
            aria-pressed=${current ? 'false' : 'true'}
            data-tint-option="none"
            @click=${() => setSessionTint(host, key, null)}
          >
            <span class="tint-swatch none"></span>
          </button>
          ${SESSION_TINTS.map(
            (tint) =>
              html`<button
                type="button"
                class="tint-option"
                title=${tint.label}
                aria-label=${`${tint.label} color`}
                aria-pressed=${current === tint.id ? 'true' : 'false'}
                data-tint-option=${tint.id}
                @click=${() => setSessionTint(host, key, tint.id)}
              >
                <span class="tint-swatch" style=${`--swatch:${tint.accent}`}></span>
              </button>`,
          )}
        </span>`
      : nothing}
  </span>`;
}

/** Drag handle with an accessible keyboard and button fallback. */
export function renderPaneMoveControls(
  host: TerminalSplitViewHost,
  key: string,
  paneKeys: PaneKeys,
  name: string,
) {
  const keys = paneKeys.visible;
  const index = keys.indexOf(key);
  if (keys.length < 2 || index < 0) return nothing;
  const shift = (delta: -1 | 1) => commitPaneOrder(host, paneKeys, shiftPaneKey(keys, key, delta));
  return html`<span class="pane-move">
    <span
      class="pane-grip"
      draggable="true"
      tabindex="0"
      role="button"
      data-pane-grip=${key}
      aria-label=${`Move pane ${name}, position ${index + 1} of ${keys.length}. Arrow keys move it.`}
      title="Drag to reorder (arrow keys move)"
      @dragstart=${(event: DragEvent) => {
        host._draggingPane = key;
        event.dataTransfer?.setData(PANE_DRAG_TYPE, key);
        event.dataTransfer?.setData('text/plain', key);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      }}
      @dragend=${() => {
        host._draggingPane = null;
      }}
      @keydown=${(event: KeyboardEvent) => {
        const delta =
          event.key === 'ArrowLeft' || event.key === 'ArrowUp'
            ? -1
            : event.key === 'ArrowRight' || event.key === 'ArrowDown'
              ? 1
              : 0;
        if (!delta) return;
        event.preventDefault();
        shift(delta);
      }}
      >⠿</span
    >
    <button
      type="button"
      class="worker-chip-btn pane-move-btn"
      aria-label=${`Move ${name} earlier`}
      title="Move earlier"
      data-pane-move="earlier"
      ?disabled=${index === 0}
      @click=${() => shift(-1)}
    >
      ‹
    </button>
    <button
      type="button"
      class="worker-chip-btn pane-move-btn"
      aria-label=${`Move ${name} later`}
      title="Move later"
      data-pane-move="later"
      ?disabled=${index === keys.length - 1}
      @click=${() => shift(1)}
    >
      ›
    </button>
  </span>`;
}

/** Drop target handlers for one grid cell. */
export function paneDropHandlers(host: TerminalSplitViewHost, key: string, keys: PaneKeys) {
  return {
    dragover: (event: DragEvent) => {
      if (!host._draggingPane || host._draggingPane === key) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    },
    drop: (event: DragEvent) => {
      const from = event.dataTransfer?.getData(PANE_DRAG_TYPE) || host._draggingPane;
      host._draggingPane = null;
      if (!from || from === key) return;
      event.preventDefault();
      commitPaneOrder(host, keys, movePaneKey(keys.visible, from, key));
    },
  };
}

/** Reorder and tint strip above terminal panes (chat panes carry these in their own header). */
export function renderPaneArrangeBar(
  host: TerminalSplitViewHost,
  key: string,
  tintKey: string | null,
  keys: PaneKeys,
  name: string,
) {
  return html`<div class="pane-arrange-bar" data-pane-arrange=${key}>
    ${renderPaneMoveControls(host, key, keys, name)}
    <span class="pane-arrange-name session-name" title=${name}>${name}</span>
    ${tintKey ? renderSessionTintPicker(host, tintKey, name, 'pane') : nothing}
  </div>`;
}
