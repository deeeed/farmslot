// Loaded with --import into every process of a batched run-tsx-tests invocation. `node --test`
// starts one child process per file; each child takes the private TMPDIR, fleet status file and
// tmux sandbox the runner prepared for that file, and the NODE_TEST_CONTEXT=1 of a file run on its
// own. The child then reports as a file run directly does, and its exit status is the file's verdict.
import { readFileSync, realpathSync } from 'node:fs';

export const BATCH_PLAN_ENV = 'FARMSLOT_TSX_BATCH_PLAN';

const planFile = process.env[BATCH_PLAN_ENV];
// The `node --test` parent has no NODE_TEST_CONTEXT; it only starts the children.
if (planFile && process.env.NODE_TEST_CONTEXT?.startsWith('child')) {
  const plan = JSON.parse(readFileSync(planFile, 'utf8'));
  const file = realpathSync(process.argv[1]);
  if (!plan[file]) throw new Error(`[tsx-tests] ${file} is not in the batch plan ${planFile}`);
  delete process.env[BATCH_PLAN_ENV];
  Object.assign(process.env, plan[file]);
}
