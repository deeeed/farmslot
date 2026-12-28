// The search and filters of an Evals list, which stay in reach while the list scrolls under them,
// and the table headers that stop right below.
import { css, type LitElement, type ReactiveController, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';

/**
 * Tells every `.eval-scroll` how tall its own bar is. Filters wrap and fold, so no fixed offset
 * keeps a header clear of them.
 */
export class EvalStickyController implements ReactiveController {
  private observer?: ResizeObserver;
  private watched = new WeakSet<Element>();

  constructor(private readonly host: LitElement) {
    host.addController(this);
  }

  hostConnected(): void {
    this.observer = new ResizeObserver(() => this.measure());
  }

  hostDisconnected(): void {
    this.observer?.disconnect();
    this.watched = new WeakSet();
  }

  hostUpdated(): void {
    let added = false;
    for (const element of this.host.renderRoot.querySelectorAll('.eval-scroll, .eval-sticky')) {
      if (this.watched.has(element)) continue;
      this.watched.add(element);
      this.observer?.observe(element);
      added = true;
    }
    // A bar that left the list is not resized, so its last height would stay behind.
    if (!added) this.measure();
  }

  private measure(): void {
    const sizes = [...this.host.renderRoot.querySelectorAll<HTMLElement>('.eval-scroll')].map(
      (list) => {
        const bar = list.querySelector<HTMLElement>('.eval-sticky');
        return [list, bar?.offsetHeight ?? 0, list.clientHeight] as const;
      },
    );
    for (const [list, bar, height] of sizes) {
      list.style.setProperty('--eval-bar-height', `${bar}px`);
      list.style.setProperty('--eval-list-height', `${height}px`);
    }
  }
}

export const evalStickyStyles = css`
  .eval-scroll {
    --eval-pad: 16px;
    display: flex;
    flex-direction: column;
    /* The bar has to reach the very top, so the first child brings the space instead. */
    padding: 0 var(--eval-pad) 48px;
    scroll-padding-top: var(--eval-bar-height, 0px);
    container-type: inline-size;
  }
  .eval-scroll > * {
    flex: none;
  }
  .eval-scroll > :first-child {
    margin-top: var(--eval-pad);
  }
  .eval-sticky {
    position: sticky;
    top: 0;
    z-index: 3;
    display: grid;
    gap: 8px;
    margin-inline: calc(-1 * var(--eval-pad));
    padding: 8px var(--eval-pad);
    background: ${unsafeCSS(colors.bgSurface)};
    border-block: 1px solid ${unsafeCSS(colors.textMuted)}44;
  }
  .eval-scroll .table-scroll,
  .eval-scroll .matrix {
    /* As tall as the room below the bar, so the header of a wide table stays in view with it. */
    max-height: max(
      240px,
      calc(var(--eval-list-height, 100vh) - var(--eval-bar-height, 0px) - 24px)
    );
    overflow: auto;
  }
  .eval-scroll thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: ${unsafeCSS(colors.bgCard)};
  }
  /* A table that needs no sideways scrolling scrolls with the list, its header below the bar. */
  .eval-scroll .matrix.flat {
    max-height: none;
    overflow: visible;
  }
  .eval-scroll .matrix.flat thead th {
    top: var(--eval-bar-height, 0px);
  }
  @container (min-width: 980px) {
    .eval-scroll .table-scroll {
      max-height: none;
      overflow: visible;
    }
    .eval-scroll .table-scroll thead th {
      top: var(--eval-bar-height, 0px);
    }
  }
  @media (max-width: 640px) {
    .eval-scroll {
      --eval-pad: 8px;
      padding-bottom: 40px;
    }
  }
`;
