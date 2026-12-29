import { css, html, unsafeCSS } from 'lit';

import type { EVAL_DATASET_VIEW, EvalsTab } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import { planningChoiceStyles } from '../shared/planning-controls.js';

const TABS: readonly { tab: EvalsTab; label: string; hint: string }[] = [
  { tab: 'datasets', label: 'Datasets', hint: 'Browse and edit saved cases' },
  { tab: 'plan', label: 'Launch', hint: 'Plan cases and arms' },
  { tab: 'results', label: 'Results', hint: 'Follow trials by case and compare setups' },
];

/** The one header of the Evals page. */
export function renderEvalTopBar(
  active: EvalsTab,
  open: (tab: EvalsTab) => void,
  guide: { open: boolean; toggle: () => void },
) {
  return html`<header class="evals-bar">
    <h1>Evals</h1>
    <nav aria-label="Evals sections">
      ${TABS.map(
        ({ tab, label, hint }) =>
          html`<button
            type="button"
            data-testid=${`evals-tab-${tab}`}
            aria-current=${tab === active ? 'page' : 'false'}
            title=${hint}
            @click=${() => open(tab)}
          >
            ${label}
          </button>`,
      )}
    </nav>
    <button
      type="button"
      class="guide-toggle"
      data-testid="evals-guide-toggle"
      aria-expanded=${guide.open}
      aria-controls="evals-guide"
      title="How to use Evals"
      @click=${guide.toggle}
    >
      ? Guide
    </button>
  </header>`;
}

type ResultsMode = ReturnType<typeof EVAL_DATASET_VIEW.mode.read>;

const MODE_HINTS: Record<ResultsMode, string> = {
  live: 'Every trial under the task it ran, with what changed on each relaunch.',
  eval: 'How each runner, model and harness scores over its trials, with and without recipes.',
};

export function renderEvalResultsSwitch(mode: ResultsMode, select: (mode: ResultsMode) => void) {
  return html`<div class="evals-switch">
    ${renderChoiceButtons({
      options: ['live', 'eval'] as const,
      value: mode,
      labels: { live: 'Cases', eval: 'By setup' },
      ariaLabel: 'Results view',
      testId: 'evals-results',
      keys: true,
      onSelect: select,
    })}
    <p data-testid="evals-results-hint">${MODE_HINTS[mode]}</p>
  </div>`;
}

export const evalPageStyles = [
  planningChoiceStyles,
  css`
    .evals-page {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      min-width: 0;
    }
    .evals-page > :last-child {
      flex: 1;
      min-height: 0;
      min-width: 0;
    }
    .evals-bar {
      display: flex;
      align-items: center;
      gap: 4px 20px;
      flex-wrap: wrap;
      padding: 8px 16px 0;
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}44;
    }
    .evals-bar h1 {
      margin: 0;
      font-size: 16px;
    }
    .evals-bar nav {
      display: flex;
      min-width: 0;
    }
    .evals-bar button {
      font: inherit;
      font-size: 13px;
      padding: 10px 14px;
      cursor: pointer;
      color: ${unsafeCSS(colors.textSecondary)};
      background: transparent;
      border: 0;
      border-bottom: 2px solid transparent;
    }
    .evals-bar .guide-toggle {
      margin-left: auto;
    }
    .evals-bar .guide-toggle[aria-expanded='true'] {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .evals-bar button:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .evals-bar button[aria-current='page'] {
      color: ${unsafeCSS(colors.textPrimary)};
      border-bottom-color: ${unsafeCSS(colors.accent)};
    }
    .evals-switch {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 12px;
      padding: 10px 16px 0;
    }
    .evals-switch p {
      margin: 0;
      font-size: 12px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .choice-button {
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      padding: 6px 10px;
    }
    .choice-button:hover:not(:disabled),
    .eval-button:hover:not(:disabled),
    .step:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    :is(button, a, input, select, textarea, summary):focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accent)};
      outline-offset: 2px;
    }
    @media (max-width: 640px) {
      .evals-bar {
        padding: 8px 8px 0;
      }
      .evals-bar nav {
        order: 1;
        width: 100%;
      }
      .evals-bar button {
        flex: 1 1 auto;
        padding: 10px 6px;
        font-size: 12px;
      }
      .evals-bar .guide-toggle {
        flex: none;
      }
      .evals-switch {
        padding: 8px 8px 0;
      }
    }
  `,
];

/** Case, split and build badges, for every surface that lists eval cases. */
export const evalCaseBadgeStyles = css`
  .profile-badge,
  .split-badge,
  .coverage-badge {
    display: inline-block;
    padding: 1px 7px;
    border-radius: 4px;
    border: 1px solid ${unsafeCSS(colors.textMuted)}88;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    font-weight: 600;
    text-transform: none;
    letter-spacing: 0;
    white-space: normal;
  }
  .profile-badge.fix-bug {
    border-color: ${unsafeCSS(colors.statusWarn)}88;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .profile-badge.dev {
    border-color: ${unsafeCSS(colors.accentHover)};
    color: color-mix(in srgb, ${unsafeCSS(colors.accentHover)} 62%, white);
  }
  .profile-badge.review {
    border-color: ${unsafeCSS(colors.accent)};
    color: color-mix(in srgb, ${unsafeCSS(colors.accent)} 62%, white);
  }
  .profile-badge.proof,
  .coverage-badge.covered {
    border-color: ${unsafeCSS(colors.statusOk)}88;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .coverage-badge.missing-native-build {
    border-color: ${unsafeCSS(colors.statusFail)};
    color: color-mix(in srgb, ${unsafeCSS(colors.statusFail)} 72%, white);
  }
  .coverage-badge.unverified {
    border-color: ${unsafeCSS(colors.statusWarn)}88;
    color: ${unsafeCSS(colors.statusWarn)};
  }
`;
