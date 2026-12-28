import { getRunnerDefinition, isKnownRunner } from './registry.js';

/** The pool a model draws on, or undefined when the runner has one pool or the model is unknown. */
export function modelQuotaPool(
  runner: string,
  model: string | null | undefined,
): string | undefined {
  if (!model || !isKnownRunner(runner)) return undefined;
  return getRunnerDefinition(runner).quotaPools?.find(({ models }) => models.test(model))?.group;
}
