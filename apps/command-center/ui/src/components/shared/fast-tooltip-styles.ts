import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

/**
 * Reusable fast dark-themed hover and `:focus-visible` tooltips driven by `[data-tooltip]`.
 *
 * Placement defaults to centered above the target; set `data-tooltip-pos` to `top-start`,
 * `top-end`, `bottom`, `bottom-start`, `bottom-end`, or `right` to keep top-edge toolbars,
 * pane headers, and narrow rails unclipped.
 */
export const fastTooltipStyles = css`
  :where([data-tooltip]:not([data-tooltip=''])) {
    position: relative;
  }

  [data-tooltip]:not([data-tooltip=''])::after {
    content: attr(data-tooltip);
    position: absolute;
    bottom: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    width: max-content;
    max-width: 260px;
    padding: 4px 8px;
    border: 1px solid #35355a;
    border-radius: ${unsafeCSS(radii.sm)};
    background: #141426;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    font-weight: 500;
    line-height: 1.35;
    letter-spacing: normal;
    text-transform: none;
    text-align: left;
    white-space: normal;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
    pointer-events: none;
    z-index: 120;
    opacity: 0;
    visibility: hidden;
    transition:
      opacity 90ms ease 110ms,
      visibility 90ms ease 110ms;
  }

  [data-tooltip]:not([data-tooltip=''])[data-tooltip-pos='top-start']::after {
    left: 0;
    right: auto;
    transform: none;
  }

  [data-tooltip]:not([data-tooltip=''])[data-tooltip-pos='top-end']::after {
    left: auto;
    right: 0;
    transform: none;
  }

  [data-tooltip]:not([data-tooltip=''])[data-tooltip-pos='bottom']::after {
    top: calc(100% + 6px);
    bottom: auto;
    left: 50%;
    right: auto;
    transform: translateX(-50%);
  }

  [data-tooltip]:not([data-tooltip=''])[data-tooltip-pos='bottom-start']::after {
    top: calc(100% + 6px);
    bottom: auto;
    left: 0;
    right: auto;
    transform: none;
  }

  [data-tooltip]:not([data-tooltip=''])[data-tooltip-pos='bottom-end']::after {
    top: calc(100% + 6px);
    bottom: auto;
    left: auto;
    right: 0;
    transform: none;
  }

  [data-tooltip]:not([data-tooltip=''])[data-tooltip-pos='right']::after {
    top: 50%;
    bottom: auto;
    left: calc(100% + 6px);
    right: auto;
    transform: translateY(-50%);
  }

  [data-tooltip]:not([data-tooltip='']):hover,
  [data-tooltip]:not([data-tooltip='']):focus-visible {
    z-index: 60;
  }

  [data-tooltip]:not([data-tooltip='']):hover::after,
  [data-tooltip]:not([data-tooltip='']):focus-visible::after {
    opacity: 1;
    visibility: visible;
  }

  [data-tooltip]:not([data-tooltip='']):focus-visible::after {
    transition-delay: 0ms;
  }

  @media (prefers-reduced-motion: reduce) {
    [data-tooltip]:not([data-tooltip=''])::after {
      transition: none;
    }
  }
`;
