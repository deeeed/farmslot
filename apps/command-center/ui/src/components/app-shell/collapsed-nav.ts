// What a link of the collapsed sidebar shows beside its icon: a tooltip, and its digit while the
// jump modifier is held.
import { html, nothing } from 'lit';

import { colors, layout } from '../../styles/theme-tokens.js';
import { parseChord } from '../../utils/keyboard-chord.js';
import { shortcutChord } from '../../utils/keyboard-shortcuts-live.js';
import { navItemTitle, type ShellNavItem } from '../app-shell-nav-model.js';

export const collapsedNavStyles = html`<style>
  /* Collapsed: the digit shows only while its modifier is held. */
  farm-app .fa-jump-key {
    position: absolute;
    right: 0;
    bottom: 0;
    min-width: 13px;
    padding: 0 2px;
    box-sizing: border-box;
    border: 1px solid ${colors.accent};
    border-radius: 4px;
    background: ${colors.bgSurface};
    color: ${colors.textPrimary};
    font-family: inherit;
    font-size: 9px;
    font-weight: 700;
    line-height: 11px;
    text-align: center;
    opacity: 0;
    transform: scale(0.8);
    transition:
      opacity 0.12s ease,
      transform 0.12s ease;
    pointer-events: none;
  }
  farm-app[data-jump-held='Mod'] .fa-jump-key[data-modifier='Mod'],
  farm-app[data-jump-held='Alt'] .fa-jump-key[data-modifier='Alt'] {
    opacity: 1;
    transform: none;
  }
  /* Fixed, so the sidebar's own overflow does not clip it; its row still sets the height. */
  farm-app .fa-nav-tip {
    position: fixed;
    left: calc(${layout.sidebarWidth} + 4px);
    z-index: 30;
    padding: 4px 8px;
    border: 1px solid ${colors.bgCardHover};
    border-radius: 6px;
    background: ${colors.bgSurface};
    color: ${colors.textPrimary};
    font-size: 11px;
    font-weight: 500;
    visibility: hidden;
    pointer-events: none;
  }
  farm-app .fa-nav-btn:hover > .fa-nav-tip,
  farm-app .fa-nav-btn:focus-visible > .fa-nav-tip {
    visibility: visible;
  }
  @media (prefers-reduced-motion: reduce) {
    farm-app .fa-jump-key {
      transition: none;
    }
  }
</style>`;

/** The key alone, such as `1`, over a collapsed icon while its one modifier is held. */
function renderJumpKey(actionId: string) {
  const chord = parseChord(shortcutChord(actionId) ?? '');
  if (!chord || chord.ctrl || chord.shift || chord.mod === chord.alt) return nothing;
  return html`<kbd class="fa-jump-key" aria-hidden="true" data-modifier=${chord.mod ? 'Mod' : 'Alt'}
    >${chord.key}</kbd
  >`;
}

/** `jump` is the action id of the shortcut that opens the link, when it is a numbered one. */
export function renderCollapsedNav(item: Pick<ShellNavItem, 'label' | 'shortcut'>, jump?: string) {
  return html`${jump ? renderJumpKey(jump) : nothing}<span class="fa-nav-tip" role="tooltip"
      >${navItemTitle(item)}</span
    >`;
}
