import { html, nothing } from 'lit';

import {
  saveTerminalNativePanes,
  saveTerminalSessionTints,
} from '../../../utils/terminal-split-storage.js';
import { renderChatGlyph } from '../../shared/chat-icon.js';
import { renderTerminalGlyph } from '../../shared/terminal-icon.js';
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

/** Displayed pane keys in visual order, and whether this grid may be reordered. */
export interface PaneKeys {
  visible: readonly string[];
  reorderable: boolean;
}

/** Panes beyond layout capacity keep their relative order after the displayed ones. */
function commitPaneOrder(host: TerminalSplitViewHost, visible: string[]): void {
  host._selectedNativeSessions = sortByKeys(
    host._selectedNativeSessions,
    visible,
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
      class="worker-chip-btn pane-icon-btn tint-toggle"
      aria-expanded=${open ? 'true' : 'false'}
      aria-label=${`Session color for ${name}`}
      data-tooltip=${open ? nothing : 'Session color'}
      data-tooltip-pos="bottom-end"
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
            aria-label="Default color"
            data-tooltip="Default"
            data-tooltip-pos="bottom-end"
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
                aria-label=${`${tint.label} color`}
                data-tooltip=${tint.label}
                data-tooltip-pos="bottom-end"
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
  if (!paneKeys.reorderable || index < 0) return nothing;
  const shift = (delta: -1 | 1) => commitPaneOrder(host, shiftPaneKey(keys, key, delta));
  return html`<span class="pane-move">
    <span
      class="pane-grip"
      draggable="true"
      tabindex="0"
      role="button"
      data-pane-grip=${key}
      aria-label=${`Move pane ${name}, position ${index + 1} of ${keys.length}. Arrow keys move it.`}
      data-tooltip="Drag to reorder (arrow keys move)"
      data-tooltip-pos="bottom-start"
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
      class="worker-chip-btn pane-icon-btn pane-move-btn"
      aria-label=${`Move ${name} earlier`}
      data-tooltip="Move pane earlier"
      data-tooltip-pos="bottom-start"
      data-pane-move="earlier"
      ?disabled=${index === 0}
      @click=${() => shift(-1)}
    >
      ‹
    </button>
    <button
      type="button"
      class="worker-chip-btn pane-icon-btn pane-move-btn"
      aria-label=${`Move ${name} later`}
      data-tooltip="Move pane later"
      data-tooltip-pos="bottom-start"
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
      if (!keys.reorderable || !host._draggingPane || host._draggingPane === key) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    },
    drop: (event: DragEvent) => {
      const from = event.dataTransfer?.getData(PANE_DRAG_TYPE) || host._draggingPane;
      host._draggingPane = null;
      if (!keys.reorderable || !from || from === key) return;
      event.preventDefault();
      commitPaneOrder(host, movePaneKey(keys.visible, from, key));
    },
  };
}

/**
 * Name and tint strip above terminal panes (chat panes carry these in their own header).
 * `onClose` is for tiles without a live `<terminal-view>`, which brings its own close button.
 */
export function renderPaneArrangeBar(
  host: TerminalSplitViewHost,
  key: string,
  tintKey: string | null,
  name: string,
  kind: 'chat' | 'tmux' = 'tmux',
  onClose?: () => void,
) {
  const isChat = kind === 'chat';
  const label = isChat ? 'Native chat session' : 'CLI terminal (tmux) pane';
  return html`<div class="pane-arrange-bar" data-pane-arrange=${key}>
    <span
      class="session-kind-badge ${isChat ? 'native' : 'tmux'} icon-only"
      role="img"
      aria-label=${label}
      data-tooltip=${label}
      data-tooltip-pos="bottom-start"
      >${isChat ? renderChatGlyph(12) : renderTerminalGlyph(12)}</span
    >
    <span class="pane-arrange-name session-name" title=${name}>${name}</span>
    ${tintKey ? renderSessionTintPicker(host, tintKey, name, 'pane') : nothing}
    ${onClose
      ? html`<button
          type="button"
          class="worker-chip-btn pane-icon-btn"
          data-testid="pane-arrange-close"
          aria-label=${`Close pane ${name}`}
          data-tooltip="Close pane"
          data-tooltip-pos="bottom-end"
          @click=${onClose}
        >
          ×
        </button>`
      : nothing}
  </div>`;
}
