// Seeds the private gateway of prove-plan-pause-and-adoption.mjs before it boots: a person with a
// password, and a dev run held at its publish gate whose package never reached GitHub.
import { writeFileSync } from 'node:fs';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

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
writeFileSync(process.argv[2]!, JSON.stringify({ gate: run.id, person: person.id }));
process.exit(0);
