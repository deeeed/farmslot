// What exists before anybody uses GitHub: an ordinary store from before the upgrade, then the
// organization bound with `farmslot org init`.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import { Methods, parsePersonSessionGrant } from '@farmslot/protocol';

import {
  anonymous,
  capabilities,
  cli,
  client,
  env,
  farmHome,
  github,
  http,
  pass,
  readStore,
  refusal,
  root,
  sha,
  source,
  startGateway,
  stop,
  storeFile,
  tokenOf,
  ui,
} from './stack.mjs';

export const PASSWORD = { ada: 'ada proof password', ben: 'ben proof password' };

// ── Existing single-operator store, GitHub sign-in off ──────────────────────────────────────────

/** Everything a single operator has before the upgrade, with secrets the proof knows. */
async function originalStore(originalEnv: NodeJS.ProcessEnv) {
  const offline = new CredentialStoreWriter(new CredentialStoreRuntime(originalEnv), true);
  const person = (name: string, id: string) =>
    offline.createPrincipal(
      { type: 'person', displayName: name },
      [{ role: 'admin', scope: { kind: 'global' } }],
      id,
    ).id;
  const people = {
    root: person('Proof root', 'proof-root'),
    ada: person('Ada', 'proof-ada'),
    ben: person('Ben', 'proof-ben'),
  };
  const secrets = {
    root: offline.issueCredential(people.root, 'root').secret,
    ada: offline.issueCredential(people.ada, 'ada').secret,
    ben: offline.issueCredential(people.ben, 'ben').secret,
  };
  offline.setPersonPassword(people.ada, PASSWORD.ada);
  offline.setPersonPassword(people.ben, PASSWORD.ben);
  const device = { deviceName: 'Before the upgrade', deviceKind: 'cli' as const };
  const writer = new CredentialStoreWriter(new CredentialStoreRuntime(originalEnv));
  const session = await writer.exchangePersonCredential(secrets.root, device);
  const adaSession = await writer.exchangePersonCredential(secrets.ada, device);
  return { people, secrets, session, adaSession };
}

export async function existingStore() {
  // Every record below exists before the copy; the gateway then runs on the copy only.
  const originalHome = path.join(root, 'original');
  fs.mkdirSync(originalHome, { mode: 0o700 });
  const originalFile = path.join(originalHome, 'credentials.json');
  const operatorStore = process.env.GITHUB_IDENTITY_PROOF_STORE;
  if (operatorStore) {
    fs.copyFileSync(operatorStore, originalFile);
    fs.chmodSync(originalFile, 0o600);
  }
  const made = await originalStore({ ...env, FARMSLOT_HOME: originalHome });
  const { people, secrets, session, adaSession } = made;
  const before = readStore(originalFile);
  assert.equal(before.schemaVersion, 2, 'an unbound store keeps the format older releases read');
  const originalSha = sha(originalFile);
  fs.copyFileSync(originalFile, storeFile);
  fs.chmodSync(storeFile, 0o600);
  env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = people.root;

  const gateway = await startGateway();
  // The session made before the copy, then the credential, the password and a refresh.
  assert.equal((await capabilities(session.accessToken)).githubSignIn, undefined);
  assert.ok(await tokenOf({ credential: secrets.root }));
  assert.ok(await tokenOf({ password: PASSWORD.ada, principalId: people.ada }));
  const refreshed = parsePersonSessionGrant(
    await anonymous().call(Methods.AUTH_SESSION_REFRESH, { refreshToken: session.refreshToken }),
  );
  assert.ok(refreshed);
  assert.match(
    await refusal(
      anonymous().call(Methods.AUTH_GITHUB_START, { challenge: 'a'.repeat(43), returnTarget: ui }),
    ),
    /GITHUB|INVALID|NOT/u,
  );
  await stop(gateway);
  const again = await startGateway();
  for (const token of [adaSession.accessToken, refreshed.accessToken])
    (await client(token)).close();
  await stop(again);
  const after = readStore();
  assert.equal(after.schemaVersion, 2);
  assert.deepEqual(
    after.credentials.map(({ id }) => id),
    before.credentials.map(({ id }) => id),
  );
  assert.equal(after.externalIdentities, undefined);
  assert.equal(sha(originalFile), originalSha, 'the original store was only read');
  assert.equal(github.requests.length, 0, 'GitHub was never asked');
  pass('6 copied v2 store: its own credential, password and live sessions keep working', {
    operatorStore: Boolean(operatorStore),
    principals: after.principals.length,
    schemaVersion: after.schemaVersion,
  });
  return { people, secrets, adaSession };
}

// ── Runs that put pull requests on the farm's board ─────────────────────────────────────────────

interface SeededRun {
  project: string;
  pr: number;
  owner: string;
  /** Makes it a review this person asked for instead of a run that created the PR. */
  reviewAskedBy?: string;
}

/** Finished runs, one PR each. The board lists PRs that runs, slots or monitors name. */
export function seedRuns(runs: readonly SeededRun[]): void {
  const seed = path.join(root, 'seed.mts');
  const gatewaySource = (file: string) =>
    JSON.stringify(path.join(source, 'services/gateway/src', file));
  fs.writeFileSync(
    seed,
    `const { createRun, persistRunNow, updateRun, getRun } = await import(${gatewaySource('runs/store.ts')});
     const { runWithPrincipalOwner } = await import(${gatewaySource('security/work-originator.ts')});
     for (const { project, pr, owner, reviewAskedBy } of ${JSON.stringify(runs)}) {
       const run = runWithPrincipalOwner({ ownerId: owner }, () => createRun({
         project, mode: 'autonomous', transport: 'tmux',
         ...(reviewAskedBy ? { flowType: 'review-pr', ticketOrPr: 'acme/' + project + '#' + pr } : { flowType: 'dev', ticketOrPr: 'APP-' + pr }),
       }));
       updateRun(run.id, {
         prNumber: pr, status: 'done', completedAt: new Date().toISOString(),
         ...(reviewAskedBy ? { requestedByPrincipalId: reviewAskedBy } : {}),
       });
       await persistRunNow(getRun(run.id));
     }
     process.exit(0);`,
  );
  execFileSync(process.execPath, ['--import', 'tsx', seed], {
    cwd: source,
    env: { ...env, TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json') },
    stdio: 'inherit',
  });
}

// ── farmslot org init ───────────────────────────────────────────────────────────────────────────

export async function bindOrganization() {
  const args = ['org', 'init', 'acme', '--public-url', http, '--return-target', ui, '--no-browser'];
  const before = sha(storeFile);
  const refused = await cli(args, { FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '' });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr + refused.stdout, /FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID/u);
  assert.equal(sha(storeFile), before);
  assert.equal(github.requests.length, 0, 'the refusal came before anything was created');

  // The two pages an organization owner confirms, answered as their browser would.
  const visit = async (address: string) => {
    const page = await fetch(address);
    const action = /action="([^"]+)"/u.exec(await page.text())?.[1];
    if (!action) return;
    const plain = (value: string) =>
      value.replace(/&#(\d+);/gu, (_, code) => String.fromCharCode(Number(code)));
    const html = await (await fetch(address)).text();
    const manifest = /name="manifest" value="([^"]+)"/u.exec(html)?.[1] ?? '';
    await fetch(plain(action), {
      method: 'POST',
      body: new URLSearchParams({ manifest: plain(manifest) }),
    });
  };
  const failures: unknown[] = [];
  const bound = await cli(
    args,
    {},
    (url) => void visit(url).catch((error) => failures.push(error)),
  );
  assert.deepEqual(failures, []);
  assert.equal(bound.code, 0, bound.stderr);
  const store = readStore();
  assert.equal(store.schemaVersion, 3);
  assert.equal(store.organization?.login, 'acme');
  const text = fs.readFileSync(storeFile, 'utf8') + bound.stdout + bound.stderr;
  for (const secret of [github.clientSecret, github.webhookSecret, 'PRIVATE KEY'])
    assert.ok(!text.includes(secret), 'App secrets stay out of the store and the output');

  // A gateway that came up during the setup refuses the binding and keeps the keys in use.
  const keySet = store.organization?.app.keySet;
  const clientSecret = path.join(farmHome, `github-app-${keySet}-client.secret`);
  const kept = [sha(storeFile), sha(clientSecret)];
  const replacement = path.join(root, 'replacement.secret');
  fs.writeFileSync(replacement, 'replacement-client-secret');
  github.installed = false;
  const {
    promise: running,
    resolve: started,
    reject: failed,
  } = Promise.withResolvers<ChildProcess>();
  // The command prints the install page after its first read of the store, and then waits.
  const refusedBinding = await cli([...args, '--client-secret-file', replacement], {}, () => {
    startGateway().then((gateway) => {
      github.installed = true;
      started(gateway);
    }, failed);
  });
  const gateway = await running;
  assert.equal(refusedBinding.code, 1, refusedBinding.stdout);
  assert.match(refusedBinding.stderr + refusedBinding.stdout, /stop them/u);
  assert.deepEqual([sha(storeFile), sha(clientSecret)], kept);
  await stop(gateway);
  pass('org init refuses without a native owner, then registers and binds the App', {
    manifest: github.manifests[0],
  });
}
