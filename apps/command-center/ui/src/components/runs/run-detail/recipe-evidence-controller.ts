import { html, nothing } from 'lit';

import { type Run } from '@farmslot/protocol';
import { namesRecipeEvidence } from '@farmslot/protocol/surfaces/view-links';

import '../run-recipe-evidence.js';

import { hashParams, navigateHash } from '../../../utils/url-state.js';
import { createRunRecipeHostEntry } from '../../recipe/recipe-quality-hosts.js';
import { renderCollapsiblePanel } from '../../shared/collapsible-panel.js';
import { linkedRunEvidencePin } from '../run-detail-decision-renderers.js';
import { runDetailPanelOpen, toggleRunDetailPanel } from '../run-detail-panels.js';
import { isRunDetailHashForRun, runDetailRecipeEvidenceHash } from '../run-detail-url-state.js';
import { runScreenshotCaptions } from '../run-screenshot-captions.js';

import { pinsCurrentEvidence } from './bundle-digest.js';
import { evaluatePinnedSnapshot } from './pinned-snapshot.js';
import type { RunDetailHost } from './types.js';

function addressNamesRecipe(runId: string): boolean {
  return isRunDetailHashForRun(runId) && namesRecipeEvidence(hashParams());
}

/** An address that names something in the recipe evidence shows it, whatever was folded before. */
export function recipePanelOpen(runId: string): boolean {
  return addressNamesRecipe(runId) || runDetailPanelOpen('run-recipe');
}

function toggleRecipePanel(host: RunDetailHost, run: Run): void {
  if (addressNamesRecipe(run.id)) {
    if (runDetailPanelOpen('run-recipe')) toggleRunDetailPanel('run-recipe');
    navigateHash(runDetailRecipeEvidenceHash(run.id), 'replace');
  } else toggleRunDetailPanel('run-recipe');
  host.requestUpdate();
}

/** Recipe attempts, their evidence and replay. A run without any says so only when asked. */
export function renderRunDetailRecipePanel(host: RunDetailHost, run: Run) {
  // These are the run's current attempts. A link to a saved snapshot shows them, and their replay,
  // only once that snapshot is known to be the current one.
  const pin = linkedRunEvidencePin(run);
  if (pin) {
    const snapshot = evaluatePinnedSnapshot(host, pin, '');
    if (snapshot.status !== 'ready' || !pinsCurrentEvidence(run, pin, snapshot.pinnedDigest))
      return nothing;
  }
  const attempts = host._recipeRuns.length;
  const open = recipePanelOpen(run.id);
  if (!open && !attempts && !createRunRecipeHostEntry(run, run.slotId ?? '')) return nothing;
  return html`<div data-shared-run-panel="recipe" tabindex="-1">
    ${renderCollapsiblePanel({
      id: 'run-recipe',
      label: 'Recipe',
      summary: attempts ? `${attempts} attempt${attempts === 1 ? '' : 's'}` : undefined,
      open,
      onToggle: () => toggleRecipePanel(host, run),
      body: () =>
        html`<run-recipe-evidence
          .run=${run}
          .captions=${runScreenshotCaptions(host.evidenceModel, host._recordedEvidence)}
          @recipe-evidence-settled=${() => host.requestUpdate()}
          .slots=${host._fleetSlots}
          .actionsBlocked=${host._actionsBlocked()}
          .requireCurrentRun=${() => void host._assertRunReady(run.id)}
        ></run-recipe-evidence>`,
    })}
  </div>`;
}
