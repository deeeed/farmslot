import { css, unsafeCSS } from 'lit';

import { colors, spacing } from '../../styles/theme-tokens.js';

/** The plan list and the open board side by side, each fitted to its own share of the width. */
export const workGraphSplitStyles = css`
  .board-actions {
    align-items: center;
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    justify-content: space-between;
  }

  .board-actions .work-inventory-back:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 2px;
  }

  .work-inventory-layout.split {
    grid-template-columns: minmax(320px, 2fr) minmax(0, 3fr);
  }

  /* The list scrolls in its own frame, so opening a board never moves it. */
  .inventory-panel .work-inventory-scroll {
    max-height: calc(100vh - var(--plan-sticky-top, 0px) - 180px);
    overflow: auto;
  }

  .split > .work-inventory-list-slot {
    align-self: start;
    position: sticky;
    top: var(--plan-sticky-top, 0px);
  }

  .work-inventory-detail-slot {
    container-type: inline-size;
    scroll-margin-top: var(--plan-sticky-top, 0px);
  }

  @container (max-width: 960px) {
    .graph,
    .graph-head,
    .graph-body {
      grid-template-columns: minmax(0, 1fr);
    }

    .badges {
      justify-content: flex-start;
    }
  }
`;

/** Phone-width board: one column that fits, with wide lanes scrolling in their own frame. */
export const workGraphNarrowStyles = css`
  @media (max-width: 720px) {
    :host {
      padding: ${unsafeCSS(spacing.sm)};
    }

    .header {
      flex-wrap: wrap;
    }

    .graph,
    .graph-head,
    .diagram-card {
      grid-template-columns: minmax(0, 1fr);
    }

    .graph-body {
      padding: ${unsafeCSS(spacing.sm)};
    }

    .diagram-toolbar {
      flex-wrap: wrap;
    }
  }
`;
