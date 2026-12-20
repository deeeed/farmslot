// Seeds the private gateway of prove-sessions-parity.mjs before it boots: the five workbench
// archetypes, a run nested under the chat that started it, another principal's run on a shared
// device, and the runs the run inventory filters, compares, archives, deletes and cleans up.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { CopilotRuntimeStore } from '../../../services/gateway/src/copilot-runtime/session-store.js';
import { getOrchestratorTaskRoot } from '../../../services/gateway/src/core/config.js';
import { ensureSessionLinksRecord } from '../../../services/gateway/src/native-control/session-links.js';
import { outputManifestDigest } from '../../../services/gateway/src/run-completion/output.js';
import { retainRunArtifacts } from '../../../services/gateway/src/run-completion/retained-artifacts.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';
import {
  acquireShared,
  sharedFixture,
} from '../../../services/gateway/src/runtime-capabilities/shared-devices/fixture.test-support.js';

const output = process.argv[2]!;
const cleanups: Array<() => unknown> = [];
const owner = 'test-automation';
const now = new Date().toISOString();
const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
const project = 'parity-proof';

async function seed(
  ticketOrPr: string,
  change: Parameters<typeof updateRun>[1],
  params: Partial<Parameters<typeof createRun>[0]> = {},
  options: Parameters<typeof createRun>[1] = {},
): Promise<string> {
  const { id } = createRun({ flowType: 'dev', project, ticketOrPr, ...params }, options);
  updateRun(id, change);
  const run = getRun(id)!;
  // An update stamps the run as changed now; cleanup takes runs left alone for a week.
  if (change.updatedAt) run.updatedAt = change.updatedAt;
  await persistRunNow(run, 'parity proof seed');
  return id;
}

const LEAD = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const COPILOT = '33333333-3333-4333-8333-333333333333';
const chat = (id: string, name: string) =>
  ({
    id,
    executionNodeId: 'local',
    ownerPrincipalId: owner,
    name,
    state: 'idle',
    generation: `gen-${id.slice(0, 4)}`,
  }) as const;
const links = { project, prs: [], tickets: [], dropIds: [] };

const nested = await seed(
  'PARITY-NESTED',
  { status: 'monitoring', summary: 'Started from the lead chat' },
  {},
  {
    createdByPrincipalId: owner,
    origin: {
      executionNodeId: 'local',
      sessionId: LEAD,
      sessionGeneration: 'gen-1111',
      principalId: owner,
      verifiedAt: now,
    },
  },
);
const linked = await seed('PARITY-LINKED', { status: 'monitoring' });
const foreign = await seed(
  'SECRET-TICKET',
  { status: 'monitoring', summary: 'Secret wallet fix', branch: 'secret/branch' },
  {},
  { createdByPrincipalId: 'bob' },
);
const familyRoot = await seed(
  'PARITY-FAMILY',
  { status: 'done', completedAt: now, summary: 'Family root' },
  { tags: ['parity'] },
);
const sibling = await seed(
  'PARITY-FAMILY',
  { status: 'done', completedAt: now, summary: 'Family sibling' },
  { familyId: familyRoot, parentRunId: familyRoot, tags: ['parity'] },
);
const failed = await seed(
  'PARITY-FIX',
  { status: 'failed', completedAt: now },
  { flowType: 'fix-bug', tags: ['parity'] },
);
// The failed run kept a report, which a row, a link and the run page all lead to.
const taskDir = path.join(getOrchestratorTaskRoot(project), 'parity-fix');
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
writeFileSync(path.join(taskDir, 'TASK.md'), '# Parity fix\n');
writeFileSync(
  path.join(taskDir, 'artifacts/report.md'),
  '# Parity report\n\nPARITY-EVIDENCE-BODY\n',
);
const report = { path: 'artifacts/report.md', purpose: 'report', type: 'markdown' } as const;
const failedRun: Run = getRun(failed)!;
updateRun(failed, {
  taskFile: path.join(taskDir, 'TASK.md'),
  steps: failedRun.steps.map((step) =>
    step.name === 'monitor' ? { ...step, status: 'done', outputs: { artifacts: [report] } } : step,
  ),
  output: {
    capturedAt: now,
    workerFinished: true,
    artifactManifest: [report],
    manifestDigest: outputManifestDigest([report]),
  },
});
await persistRunNow(getRun(failed)!, 'parity proof evidence');
await retainRunArtifacts(failed);
const archive = await seed('PARITY-ARCHIVE', { status: 'done', completedAt: now });
const remove = await seed('PARITY-DELETE', { status: 'done', completedAt: now });
const stale = await seed('PARITY-STALE', { status: 'cancelled', completedAt: old, updatedAt: old });

ensureSessionLinksRecord(chat(LEAD, 'Parity lead'), { workLinks: { ...links, runIds: [linked] } });
ensureSessionLinksRecord(chat(CHILD, 'Parity worker chat'), {
  workLinks: { ...links, runIds: [] },
  hierarchy: { parentSessionId: LEAD, parentExecutionNodeId: 'local', laneLabel: 'lane-a' },
});
ensureSessionLinksRecord(chat(COPILOT, 'Parity Co-Pilot'));

await new CopilotRuntimeStore().save({
  schemaVersion: 1,
  nativeOwnerPrincipalId: owner,
  stoppedNativeSessionId: COPILOT,
  operatorStopped: true,
  session: {
    runtimeId: 'gateway-copilot',
    status: 'stopped',
    nativeSession: { sessionId: COPILOT, executionNodeId: 'local' },
    runner: 'codex',
    model: 'proof',
    autostart: false,
    safetyTier: 'sandboxed',
    displayName: 'Parity Co-Pilot',
    checkout: { path: '/tmp', branch: 'main', head: 'abc', dirtyFileCount: 0, dirtyPaths: [] },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 0,
        total: 0,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: { id: 'none', state: 'idle', requestedAt: now },
    updatedAt: now,
    dangerousLaunch: {
      fingerprint: 'proof',
      typedPhrase: 'CONFIRM',
      warning: '',
      checkout: '/tmp',
      branch: 'main',
      head: 'abc',
      dirtyFileCount: 0,
      runner: 'codex',
      model: 'proof',
      safetyTier: 'dangerous',
    },
  },
});

const fixture = await sharedFixture({ after: (fn: () => unknown) => cleanups.push(fn) });
const registry = fixture.open();
await acquireShared(registry, 'slot-b', foreign);
await acquireShared(registry, 'slot-a', nested, true);
const { capabilityStore } = currentFarmPaths('gateway').state;
mkdirSync(path.dirname(capabilityStore), { recursive: true });
copyFileSync(fixture.storePath, capabilityStore);
for (const cleanup of cleanups) await cleanup();

writeFileSync(
  output,
  JSON.stringify({
    nested,
    linked,
    foreign,
    familyRoot,
    sibling,
    failed,
    archive,
    remove,
    stale,
    chats: { lead: LEAD, child: CHILD, copilot: COPILOT },
  }),
);
process.exit(0);
