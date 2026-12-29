// Seeds the private gateway of prove-plan-pause-and-adoption.mjs before it boots: a person with a
// password, a dev run held at its publish gate whose package never reached GitHub, and one whose
// review stopped with a finding.
import { writeFileSync } from 'node:fs';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

import { FLOW_STEPS } from '../../../packages/protocol/src/index.js';
import { buildResultDecision } from '../../../services/gateway/src/run-completion/result-decision.js';
import { makeReadyGatePackage } from '../../../services/gateway/src/run-engine/test-fixtures.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const store = new CredentialStoreRuntime();
const writer = new CredentialStoreWriter(store, true);
const person = writer.createPrincipal({ type: 'person', displayName: 'Proof reviewer' }, [
  { role: 'admin', scope: { kind: 'global' } },
]);
writer.setPersonPassword(person.id, process.env.PROOF_PASSWORD!);

const branch = 'fix/app-12';
const headSha = 'a'.repeat(40);
const run = createRun({ flowType: 'dev', project: 'proof-app', ticketOrPr: 'APP-12', branch });
updateRun(run.id, {
  status: 'human-gating',
  engineState: { publishGate: { publicationStatus: 'not_published' } },
  decisions: [
    {
      id: 'proof-gate',
      type: 'engine_human_gate',
      title: 'Approve publication',
      description: 'The package is ready.',
      actions: [{ id: 'approve-publish', label: 'Approve publish', style: 'primary' }],
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'ready',
        branch,
        diffStat: { files: 1, additions: 2, deletions: 1 },
        artifacts: [],
        prPackage: makeReadyGatePackage({ branch, headSha }),
      },
    },
  ],
});
await persistRunNow(getRun(run.id)!, 'adoption proof seed');

const review = createRun({
  flowType: 'dev',
  project: 'proof-app',
  ticketOrPr: 'APP-13',
  branch: 'fix/app-13',
});
const stop = FLOW_STEPS.dev.indexOf('review');
const held = updateRun(review.id, {
  status: 'failed',
  engineState: { publishGate: { publicationStatus: 'not_published' } },
  steps: FLOW_STEPS.dev.map((name, index) => ({
    name,
    status: index < stop ? ('done' as const) : index === stop ? ('failed' as const) : 'pending',
    ...(index === stop
      ? {
          outputs: {
            verdict: 'issues',
            issues: [{ file: 'src/a.ts', line: 1, description: 'Remaining finding' }],
            retryCount: 4,
            maxRetries: 4,
            reviewSnapshot: { headSha },
          },
        }
      : {}),
  })),
  output: {
    capturedAt: new Date().toISOString(),
    workerFinished: true,
    artifactManifest: [],
    manifestDigest: 'digest',
    reportPath: 'artifacts/pr-description.md',
  },
});
updateRun(review.id, {
  status: 'needs-decision',
  decisions: [await buildResultDecision(held, 'review')],
});
await persistRunNow(getRun(review.id)!, 'held review proof seed');
writeFileSync(
  process.argv[2]!,
  JSON.stringify({ gate: run.id, review: review.id, person: person.id }),
);
process.exit(0);
