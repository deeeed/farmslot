import { html, type TemplateResult } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

/**
 * Hover and keyboard-focus tooltip for Settings controls (WCAG 1.4.13): the tip stays open while
 * hovered, Escape dismisses it without moving focus, and the trigger names it through
 * `aria-describedby`, so `trigger` must carry `aria-describedby=${id}`.
 */
export function renderConfigTip(id: string, trigger: TemplateResult, text: string) {
  return html`<span
    class="cp-tip-anchor"
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === 'Escape' && event.currentTarget instanceof HTMLElement)
        event.currentTarget.classList.add('is-dismissed');
    }}
    @mouseenter=${openTip}
    @focusin=${placeTip}
    @focusout=${dismissReset}
    @mouseleave=${closeHoverTip}
    >${trigger}<span class="cp-tip" role="tooltip" id=${id}>${text}</span></span
  >`;
}

/** Small "?" button whose tooltip explains a section or setting. */
export function renderConfigHelp(id: string, topic: string, text: string) {
  return renderConfigTip(
    id,
    html`<button
      type="button"
      class="cp-help-btn"
      aria-label=${`About ${topic}`}
      aria-describedby=${id}
    >
      ?
    </button>`,
    text,
  );
}

let hoveredAnchor: HTMLElement | null = null;

/** A hovered tip closes on Escape wherever focus is. */
const dismissHovered = (event: KeyboardEvent): void => {
  if (event.key === 'Escape' && liveHoveredAnchor()) hoveredAnchor?.classList.add('is-dismissed');
};

/** A scroll moves the trigger, so the fixed tip follows it. */
const followHovered = (): void => {
  const anchor = liveHoveredAnchor();
  if (anchor) positionTip(anchor);
};

/** A re-render can remove the hovered anchor without `mouseleave`; drop the listeners then. */
function liveHoveredAnchor(): HTMLElement | null {
  if (hoveredAnchor?.isConnected) return hoveredAnchor;
  releaseHover();
  return null;
}

function releaseHover(): void {
  hoveredAnchor = null;
  document.removeEventListener('keydown', dismissHovered);
  document.removeEventListener('scroll', followHovered, { capture: true });
}

function openTip(event: Event): void {
  if (event.currentTarget instanceof HTMLElement) hoveredAnchor = event.currentTarget;
  document.addEventListener('keydown', dismissHovered);
  document.addEventListener('scroll', followHovered, { capture: true, passive: true });
  placeTip(event);
}

function closeHoverTip(event: Event): void {
  if (hoveredAnchor === event.currentTarget) releaseHover();
  dismissReset(event);
}

const TIP_GAP_PX = 4;
const TIP_EDGE_PX = 8;

function placeTip(event: Event): void {
  if (event.currentTarget instanceof HTMLElement) positionTip(event.currentTarget);
}

/**
 * Tips are `position: fixed` so they never widen a scroller or get clipped by one; this places the
 * tip under its trigger, or above it near the bottom edge, and keeps it inside the viewport.
 */
function positionTip(anchor: HTMLElement, retry = true): void {
  const tip = anchor.querySelector<HTMLElement>(':scope > .cp-tip');
  const trigger = anchor.firstElementChild;
  if (!tip || !trigger) return;
  tip.style.maxWidth = `${Math.min(280, window.innerWidth - 2 * TIP_EDGE_PX)}px`;
  const { offsetWidth: width, offsetHeight: height } = tip;
  // Keyboard focus shows the tip only after `:focus-visible` applies, one frame later.
  if (!width) {
    if (retry) requestAnimationFrame(() => positionTip(anchor, false));
    return;
  }
  const box = trigger.getBoundingClientRect();
  const above = box.bottom + TIP_GAP_PX + height > window.innerHeight - TIP_EDGE_PX;
  tip.classList.toggle('is-above', above);
  tip.style.top = `${above ? Math.max(TIP_EDGE_PX, box.top - TIP_GAP_PX - height) : box.bottom + TIP_GAP_PX}px`;
  tip.style.left = `${Math.max(TIP_EDGE_PX, Math.min(box.left, window.innerWidth - width - TIP_EDGE_PX))}px`;
}

function dismissReset(event: Event): void {
  if (event.currentTarget instanceof HTMLElement)
    event.currentTarget.classList.remove('is-dismissed');
}

/** A DOM id fragment for free-form names such as machine or project names. */
export function tipIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export const CONFIG_TIP_CSS = `
  config-panel .cp-tip-anchor { display: block; }
  config-panel .cp-tip-anchor:has(> .cp-help-btn) { display: inline-block; }
  config-panel .cp-tip {
    position: fixed;
    z-index: 30;
    width: max-content;
    max-width: 280px;
    padding: 6px 8px;
    border: 1px solid ${colors.accentHover};
    border-radius: ${radii.sm};
    background: ${colors.bgCard};
    color: ${colors.textPrimary};
    font-family: ${fonts.mono};
    font-size: ${fonts.sizeXs};
    font-weight: 400;
    letter-spacing: 0;
    line-height: 1.45;
    text-transform: none;
    white-space: normal;
    display: none;
  }
  config-panel .cp-tip-anchor:hover > .cp-tip,
  config-panel .cp-tip-anchor:has(> :focus-visible) > .cp-tip {
    display: block;
  }
  /* Bridges the offset so the pointer can move onto the tip without closing it. */
  config-panel .cp-tip::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -6px;
    height: 6px;
  }
  config-panel .cp-tip.is-above::before {
    top: auto;
    bottom: -6px;
  }
  config-panel .cp-tip-anchor.is-dismissed > .cp-tip {
    display: none;
  }
  config-panel .cp-help-btn {
    width: 18px;
    height: 18px;
    padding: 0;
    border: 1px solid ${configText.muted};
    border-radius: 50%;
    background: transparent;
    color: ${configText.muted};
    font-family: ${fonts.mono};
    font-size: ${fonts.sizeXs};
    line-height: 1;
    cursor: help;
  }
  config-panel .cp-help-btn:hover,
  config-panel .cp-help-btn:focus-visible {
    border-color: ${configText.accent};
    color: ${configText.accent};
  }
  config-panel :is(.cp-sidebar-item, .cp-help-btn, .cp-btn-sm, .cp-action-btn, .cp-jump-link):focus-visible {
    outline: 2px solid ${configText.accent};
    outline-offset: 2px;
  }
`;
