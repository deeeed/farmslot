// operator-run.ts: the run an operator read names, as a person sees it.
import { operatorRunView, type Run } from '@farmslot/protocol';

import { getRun, listRuns } from '../runs/store.js';

/**
 * The run `id` (or an id prefix) names. The engine's own send-back hold shows no decision:
 * it is not a person's until the engine hands it over (ADR-065 Amendment 15).
 */
export function resolveOperatorRun(id: string): Run | undefined {
  const run = getRun(id) ?? listRuns({ limit: 500 }).runs.find((entry) => entry.id.startsWith(id));
  return run && operatorRunView(run);
}
