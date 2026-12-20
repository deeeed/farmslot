// Seeds the private gateway of prove-workspace-picker.mjs before it boots: three farms over two
// nodes, the second node's credential, and a run on two of the slots.
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const SECOND_NODE = 'proof-mini';
const OWNER = 'test-automation';
const output = process.argv[2]!;
const root = path.dirname(output);

const writeJson = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

const slots = new Map<string, string>();
/** One pool file per machine, named after it, so its settings stay unambiguous. */
function pool(
  machine: string,
  host: string,
  farms: Array<[project: string, prefix: string, count: number]>,
) {
  const entries = farms.flatMap(([project, prefix, count]) => {
    writeJson(path.join(root, 'projects', project, 'project.json'), { name: project });
    return Array.from({ length: count }, (_, index) => {
      const id = `${prefix}-${index + 1}`;
      const repo = path.join(root, 'slots', id);
      mkdirSync(repo, { recursive: true });
      slots.set(id, repo);
      return { id, repo, project, session: id, enabled: true };
    });
  });
  writeJson(path.join(root, 'pool', `${machine}.json`), {
    machine,
    host,
    os: 'darwin',
    platform: 'cli',
    slots: entries,
  });
}

pool(hostname(), 'localhost', [
  ['wallet-app', 'wallet', 12],
  ['docs-site', 'docs', 2],
  ['a-farm-with-quite-a-long-project-name', 'long', 8],
]);
// A `localhost` pool would be listed as the gateway's own node.
pool(SECOND_NODE, `${SECOND_NODE}.invalid`, [['wallet-app', 'zeta-wallet', 4]]);

const writer = new CredentialStoreWriter(new CredentialStoreRuntime(process.env), true);
const node = writer.createPrincipal(
  {
    type: 'node',
    displayName: `node-${SECOND_NODE}`,
    machine: SECOND_NODE,
    nativeOwnerPrincipalId: OWNER,
  },
  [],
);

for (const [slotId, project] of [
  ['docs-1', 'docs-site'],
  ['wallet-1', 'wallet-app'],
]) {
  const { id } = createRun({ flowType: 'dev', project, ticketOrPr: `PROOF-${slotId}` });
  updateRun(id, { status: 'monitoring', slotId });
  await persistRunNow(getRun(id)!, 'workspace picker proof seed');
}

writeJson(output, {
  secondNode: { name: SECOND_NODE, secret: writer.issueCredential(node.id, SECOND_NODE).secret },
  slots: Object.fromEntries(slots),
});
process.exit(0);
