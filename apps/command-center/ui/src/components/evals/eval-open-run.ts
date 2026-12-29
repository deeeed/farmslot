// The run open beside an Evals list, as the link keeps it.
import {
  EVAL_DATASET_VIEW,
  type ViewStateField,
  type ViewStateValues,
  viewTextField,
} from '@farmslot/protocol';

import { buildHash, parseHashRoute } from '../../utils/url-state.js';
import { runInventoryHashFromDetail } from '../runs/run-detail-url-state.js';

const RUN = viewTextField('run');
/** The open run, under the parameter run detail knows. Older links name it as a held candidate. */
export const EVAL_OPEN_RUN: ViewStateField<string> = {
  key: RUN.key,
  read: (params) => RUN.read(params) || EVAL_DATASET_VIEW.hold.read(params),
  write: (params, runId) => {
    // The step, files and evidence picked in one run mean nothing in the next, or in the list.
    const kept = parseHashRoute(runInventoryHashFromDetail(buildHash('evals', params))).params;
    for (const key of [...params.keys()]) if (!kept.has(key)) params.delete(key);
    EVAL_DATASET_VIEW.hold.write(params, '');
    RUN.write(params, runId);
  },
};

const RUN_TAB = viewTextField('tab');

/** Opens a run in the panel, on its diff if asked. */
export function openEvalRun(values: ViewStateValues, runId: string, diff = false): void {
  values.set(EVAL_OPEN_RUN, runId);
  if (diff) values.set(RUN_TAB, 'diff');
}
