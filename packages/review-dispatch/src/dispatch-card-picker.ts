import type { InteractiveDispatchCard } from '@farmslot/protocol';

import type { ReviewDispatchCatalog } from './types.js';
import { isReviewIdentifier } from './validation.js';
import { ReviewDispatchViewModel } from './view-model.js';

/**
 * Create a single-row chat dispatch picker pre-seeded with valid runner/model/effort hints
 * from an interactive dispatch card, safely ignoring unsupported hints.
 */
export function createSeededDispatchPicker(
  card: InteractiveDispatchCard,
  catalog?: ReviewDispatchCatalog,
): ReviewDispatchViewModel {
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    ...(catalog ? { catalog } : {}),
  });
  const row = picker.rows[0];
  if (!row) return picker;

  const requestedRunner = card.runner?.trim();
  if (
    requestedRunner &&
    requestedRunner !== 'same' &&
    isReviewIdentifier(requestedRunner) &&
    picker.catalog.runners.some((entry) => entry.id === requestedRunner)
  ) {
    picker.setRunner(row.id, requestedRunner);
  }

  const activeRunnerId = picker.rows[0]?.selection.runner;
  const activeRunner = picker.catalog.runners.find((entry) => entry.id === activeRunnerId);
  const requestedModel = card.model?.trim();
  if (
    requestedModel &&
    isReviewIdentifier(requestedModel) &&
    activeRunner &&
    (activeRunner.allowCustomModels !== false ||
      activeRunner.models.some((model) => model.id === requestedModel))
  ) {
    picker.setModel(row.id, requestedModel);
  }

  const requestedEffort = card.effort?.trim();
  if (
    requestedEffort &&
    isReviewIdentifier(requestedEffort) &&
    picker.effortChoices(row.id).some((choice) => choice.value === requestedEffort)
  ) {
    picker.setEffort(row.id, requestedEffort);
  }

  return picker;
}
