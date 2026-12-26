export const RECIPE_SUITE_NON_EXECUTION_REASONS = [
  'prerequisite_missing',
  'ordering_dependent',
  'needs_manual',
  'oversight',
  // Proved at an earlier commit; the QA result names that proof.
  'carried_forward',
] as const;

export type RecipeSuiteNonExecutionReason = (typeof RECIPE_SUITE_NON_EXECUTION_REASONS)[number];
