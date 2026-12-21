import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cssDeclarations } from '../../testing/css-rules.js';
import { needsYouStyles } from '../decisions/needs-you-styles.js';
import { slotCardStyles } from '../fleet-map/slot-card-styles.js';
import { familyObservabilityEvidenceStyles } from '../runs/family-observability-evidence-styles.js';
import { runCompareStyles } from '../runs/run-compare-styles.js';
import { runListHeaderStyles } from '../runs/run-list-header-styles.js';
import { workbenchStyles } from '../sessions/workbench-styles.js';

const SHEETS = {
  needsYou: [needsYouStyles.cssText, ['.ny-chip', '.ny-bucket-link', '.ny-open']],
  workbench: [workbenchStyles.cssText, ['.wb-tab', '.wb-link-btn', '.wb-pr-link']],
  runs: [runListHeaderStyles.cssText, ['a.count']],
  slotCard: [slotCardStyles.cssText, ['.run-family-link']],
  family: [
    familyObservabilityEvidenceStyles.cssText,
    ['.run-item', '.comparison-card', '.token-session-link'],
  ],
} satisfies Record<string, [string, string[]]>;

test('list rows, tabs and links have hover and keyboard focus rules', () => {
  for (const [sheet, [css, selectors]] of Object.entries(SHEETS)) {
    for (const selector of selectors) {
      const hover = cssDeclarations(css, `${selector}:hover`);
      assert.ok(Object.keys(hover).length > 0, `${sheet} ${selector}:hover`);
      assert.ok(cssDeclarations(css, `${selector}:focus-visible`).outline, `${sheet} ${selector}`);
    }
  }
  // A comparison step is one button whose two cells carry the background.
  const step = (selector: string) => cssDeclarations(runCompareStyles.cssText, selector);
  assert.ok(step('.step-row.clickable:hover .step-cell').background);
  assert.ok(step('.step-row.clickable:focus-visible').outline);
});
