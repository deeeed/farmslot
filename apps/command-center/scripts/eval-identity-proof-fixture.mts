// Seeds the private gateway of prove-eval-identity.mjs before it boots: a blind trial from before the
// display was recorded, which only its manifest can name, a trial that recorded one, a trial whose
// manifest is gone, a review and a proof trial, and an ordinary run. Run in the gateway's environment.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  buildEvalRunDisplay,
  type EvalCaseDefinition,
  type EvalExperimentManifest,
  type Run,
} from '@farmslot/protocol';

import { writeEvalExperimentManifest } from '../../../services/gateway/src/evals/experiment-manifest.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const output = process.argv[2]!;
const root = path.dirname(output);
const at = new Date().toISOString();
const BOILERPLATE = 'This run is an isolated blind eval task.';

function evalCase(prNumber: number, title: string, headRef: string, task: string) {
  return {
    caseId: `mob-${prNumber}`,
    source: {
      kind: 'merged-pr',
      repo: 'example/mobile',
      prNumber,
      title,
      headRef,
      url: `https://example.org/example/mobile/pull/${prNumber}`,
    },
    taskProfile: 'dev',
    objectiveHash: 'objective',
    problemStatement: `${BOILERPLATE}\n${task}`,
    referencePackageId: 'package',
    referencePackageHash: 'hash',
    referencePackagePath: '/evals/reference.json',
  } satisfies EvalCaseDefinition;
}

const carousel = evalCase(
  40348,
  'feat: add Tron and Stellar to Explore Sites Ecosystems carousel',
  'feature/carousel',
  'The carousel lists every supported network. Tapping one opens its site.',
);
const social = evalCase(
  41020,
  'fix: keep <Feed> position after a token opens',
  'fix/assets-4452-feed',
  'The feed jumps to the top when the reader comes back.',
);
const manifestFile = path.join(root, 'experiment-manifest.json');
const manifest: EvalExperimentManifest = {
  version: 1,
  kind: 'eval-experiment',
  experimentId: 'experiment-proof',
  experimentKey: 'proof',
  createdAt: at,
  updatedAt: at,
  project: 'demo',
  familyId: 'experiment-proof',
  case: carousel,
  rubric: { taskProfile: 'dev', rubricId: 'r', rubricVersion: '1', requiredEvidence: [] },
  candidateStrategies: [
    { strategyId: 's', label: 'ecosystems wave', candidateStrategyFingerprint: 'print' },
  ],
  trials: [
    {
      trialId: 'earlier',
      strategyId: 's',
      caseId: 'mob-40348',
      status: 'running',
      missingData: [],
    },
  ],
  missingData: [],
};
await writeEvalExperimentManifest(manifestFile, manifest);

async function seed(ticketOrPr: string, summary: string, change: Partial<Run>) {
  const { id } = createRun({ flowType: 'dev', project: 'demo', ticketOrPr, mode: 'interactive' });
  updateRun(id, { status: 'done', summary, ...change });
  await persistRunNow(getRun(id)!, 'eval identity proof seed');
  return id;
}

const blind = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'problem',
  referenceCommits: [],
  referencePatchId: 'patch',
  forbiddenInputs: ['https://example.org/example/mobile/pull/40348'],
} satisfies Experiment['blind'];

type Experiment = NonNullable<NonNullable<Run['engineState']>['evalExperiment']>;
function trial(trialId: string, arms: string[], change: Partial<Experiment>): Partial<Run> {
  return {
    lane: 'comparison',
    engineState: {
      evalExperiment: {
        experimentId: 'experiment-proof',
        experimentKey: 'proof',
        experimentManifestPath: manifestFile,
        packagePath: '/evals/candidate.json',
        candidateStrategyFingerprint: 'print',
        trialId,
        recipeLibraries: { requested: arms, resolved: [], harnessLibraries: '' },
        blind,
        ...change,
      },
    },
  };
}

const earlier = await seed(
  'EVAL-40A1B2C3D4E5',
  BOILERPLATE,
  trial('earlier', ['core', 'assets'], {}),
);
const recorded = await seed(
  'EVAL-41F6E5D4C3B2',
  BOILERPLATE,
  trial('recorded', ['core', 'social-ai'], {
    display: buildEvalRunDisplay(social, {
      label: 'feed wave',
      recipeLibraries: { requested: ['core', 'social-ai'], resolved: [], harnessLibraries: '' },
      blind,
    }),
  }),
);
const lost = await seed(
  'EVAL-49999999AAAA',
  BOILERPLATE,
  trial('lost', ['core'], { experimentManifestPath: path.join(root, 'gone.json') }),
);
// The kinds of trial their flow only carries, named by the display alone, as on every list row.
const review = await seed(
  'EVAL-42B3C4D5E6F7',
  BOILERPLATE,
  trial('review', ['core'], {
    display: {
      ...buildEvalRunDisplay(
        evalCase(41500, 'fix: round the balance', 'fix/balance', 'Review the balance change.'),
        { blind },
      ),
      armLibraries: ['core'],
      reviewRange: { baseCommit: 'b'.repeat(40), headCommit: 'c'.repeat(40) },
    },
  }),
);
const proof = await seed('EVAL-43C4D5E6F7A8', BOILERPLATE, {
  flowType: 'qa',
  ...trial('proof', ['core'], {
    display: {
      ...buildEvalRunDisplay(
        evalCase(41600, 'fix: sort the markets', 'fix/markets', 'Prove the markets order.'),
        { blind },
      ),
      armLibraries: ['core'],
    },
  }),
});
const plain = await seed('APP-7', 'Keep totals after a reload', {});
writeFileSync(output, JSON.stringify({ earlier, recorded, lost, review, proof, plain }));
process.exit(0);
