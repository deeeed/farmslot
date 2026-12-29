// The three steps of the Evals page, for an operator who has not used it yet.
import { css, html, unsafeCSS } from 'lit';

import type { EvalsTab } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { colors } from '../../styles/theme-tokens.js';
import { safeLsGet, safeLsSet } from '../../utils/storage.js';

const DISMISSED_KEY = 'farmslot:evals-guide-dismissed';

/** What the operator last chose; null before any choice. */
export function evalGuideChoice(): boolean | null {
  const dismissed = safeLsGet(DISMISSED_KEY);
  return dismissed === null ? null : dismissed !== 'true';
}

/** Where storage is blocked the choice lasts as long as the page. */
export function setEvalGuideOpen(open: boolean): void {
  safeLsSet(DISMISSED_KEY, String(!open));
}

/**
 * How many rows a list is known to hold. A saved or half-read list can say this gateway is in use,
 * but only a complete read says it is empty.
 */
export function evalKnownCount<T>(
  state: ResourceQueryState<T>,
  count: (data: T) => number,
  complete = state.status === 'ready',
): number | undefined {
  const held = state.data && count(state.data);
  return held || complete ? held : undefined;
}

/** One list read in full. A gateway that sends no changes for it answers `unsupported` with the rows. */
export function evalListIsRead({ status, error }: ResourceQueryState<unknown>): boolean {
  return status === 'ready' || (status === 'unsupported' && !error);
}

/**
 * Whether the guide starts open for someone who never chose: only on a gateway that holds neither a
 * dataset nor a live trial. Null until both lists are read, unless one already answers.
 */
export function evalGuideStartsOpen(
  datasets: number | undefined,
  trials: number | undefined,
): boolean | null {
  if (datasets || trials) return false;
  return datasets === undefined || trials === undefined ? null : true;
}

const STEPS: readonly { tab: EvalsTab; title: string; text: string; action: string }[] = [
  {
    tab: 'datasets',
    title: 'Pick a dataset',
    text: 'Select or create a dataset of blind cases, or import cases from past runs.',
    action: 'Datasets',
  },
  {
    tab: 'plan',
    title: 'Launch arms',
    text: 'Run each case with several arms to compare models, recipes or harnesses.',
    action: 'Launch',
  },
  {
    tab: 'results',
    title: 'Inspect results',
    text: 'Open live trials and scorecards in the right panel, beside their list.',
    action: 'Live matrix',
  },
];

export function renderEvalGuide(open: (tab: EvalsTab) => void, dismiss: () => void) {
  return html`<section
    class="evals-guide"
    id="evals-guide"
    aria-label="How to use Evals"
    data-testid="evals-guide"
  >
    <ol>
      ${STEPS.map(
        ({ tab, title, text, action }) =>
          html`<li>
            <div>
              <strong>${title}</strong>
              <p>${text}</p>
              <button type="button" data-testid=${`evals-guide-${tab}`} @click=${() => open(tab)}>
                ${action} →
              </button>
            </div>
          </li>`,
      )}
    </ol>
    <button
      type="button"
      class="dismiss"
      data-testid="evals-guide-dismiss"
      aria-label="Dismiss guide"
      title="Dismiss. ? Guide opens it again."
      @click=${dismiss}
    >
      ×
    </button>
  </section>`;
}

export const evalGuideStyles = css`
  .evals-guide {
    position: relative;
    flex: none;
    padding: 10px 44px 10px 16px;
    background: ${unsafeCSS(colors.accent)}14;
    border-bottom: 1px solid ${unsafeCSS(colors.accent)}66;
  }
  .evals-guide ol {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px 24px;
    margin: 0;
    padding: 0;
    list-style: none;
    counter-reset: step;
  }
  .evals-guide li {
    display: flex;
    gap: 10px;
    counter-increment: step;
    font-size: 12px;
    line-height: 1.45;
  }
  .evals-guide li::before {
    content: counter(step);
    flex: none;
    width: 22px;
    height: 22px;
    border: 1px solid ${unsafeCSS(colors.accent)};
    border-radius: 50%;
    line-height: 22px;
    text-align: center;
    font-weight: 700;
  }
  .evals-guide p {
    margin: 2px 0;
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .evals-guide button {
    padding: 2px 0;
    font: inherit;
    cursor: pointer;
    color: color-mix(in srgb, ${unsafeCSS(colors.accentHover)} 62%, white);
    background: transparent;
    border: 0;
  }
  .evals-guide button:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .evals-guide .dismiss {
    position: absolute;
    top: 4px;
    right: 8px;
    width: 32px;
    height: 32px;
    font-size: 18px;
  }
  @media (max-width: 640px) {
    .evals-guide {
      padding: 8px 40px 8px 8px;
    }
    .evals-guide ol {
      grid-template-columns: minmax(0, 1fr);
    }
    .evals-guide li > div {
      display: grid;
      flex: 1;
      grid-template-columns: minmax(0, 1fr) auto;
    }
    .evals-guide p {
      grid-area: 2 / 1 / 3 / 3;
      margin: 0;
    }
  }
`;
