import { css, unsafeCSS } from 'lit';

import { spacing } from '../../styles/theme-tokens.js';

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
