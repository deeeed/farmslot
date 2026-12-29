// Seeds the private gateway of prove-badge-contrast.mjs before it boots: a finished run for every
// runner of the shared palette, every flow but QA among them, and two blind evals. Run in the gateway's environment.
import { writeFileSync } from 'node:fs';

import type { Run } from '@farmslot/protocol';
import { FLOW_LABELS, RUNNER_COLORS } from '@farmslot/theme';

import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

// A QA run needs a farm profile, which this gateway has none of.
const flows = Object.keys(FLOW_LABELS).filter((flow) => flow !== 'qa') as Run['flowType'][];
const runs: Record<string, string> = {};

async function seed(
  name: string,
  runner: string,
  flowType: Run['flowType'],
  more = {},
  status: Run['status'] = 'done',
) {
  const { id } = createRun({
    flowType,
    project: 'badge-proof',
    ticketOrPr: name,
    mode: 'interactive',
    runner,
    model: 'model-1',
    ...more,
  });
  updateRun(id, { status });
  await persistRunNow(getRun(id)!, 'badge proof seed');
  runs[name] = id;
}

for (const [index, runner] of Object.keys(RUNNER_COLORS).entries())
  await seed(`BADGE-${index}`, runner, flows[index % flows.length]!);
// The sidebar counts these two beside Runs.
for (const status of ['running', 'failed'] as const)
  await seed(`COUNT-${status}`, 'pi', 'dev', {}, status);
for (const flowType of ['dev', 'fix-bug'] as const)
  await seed(`EVAL-${flowType}`, 'pi', flowType, {
    lane: 'comparison',
    variant: 'baseline',
    engineState: {
      evalExperiment: {
        display: {
          caseId: 'app-1',
          caseLabel: 'acme/app#1',
          sourceKind: 'merged-pr',
          armLibraries: ['core'],
          blind: true,
          taskSummary: 'Show the badge.',
        },
      },
    },
  });
writeFileSync(process.argv[2]!, JSON.stringify(runs));
process.exit(0);
