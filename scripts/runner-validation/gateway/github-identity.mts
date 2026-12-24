// ADR-084 slice 2, end to end: a real gateway process, the real CLI, the real Command Center in
// Chrome, and a local GitHub. Run it from the repository root:
//   node --import tsx scripts/runner-validation/gateway/github-identity.mts
// GITHUB_IDENTITY_PROOF_OUTPUT keeps screenshots, logs and results. GITHUB_IDENTITY_PROOF_STORE
// names a credentials.json to copy for the existing-store check; the original is only read.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import {
  isGitHubSignInStartResult,
  isRecord,
  Methods,
  parseGitHubReturn,
} from '@farmslot/protocol';

import type { GatewayConnection } from '../../../packages/cli/src/gateway-client.js';

import {
  click,
  dismissNews,
  linkAccount,
  minePRs,
  openBrowser,
  openMine,
  read,
  shot,
  shows,
  signInWithGitHub,
  startChrome,
} from './github-identity/browser.mjs';
import {
  anonymous,
  capabilities,
  children,
  cli,
  client,
  env,
  github,
  http,
  output,
  pass,
  port,
  readStore,
  refusal,
  results,
  root,
  sha,
  source,
  startGateway,
  stop,
  storeFile,
  tokenOf,
  ui,
  uiPort,
  until,
} from './github-identity/stack.mjs';

const DAY = 24 * 60 * 60_000;
const PASSWORD = { ada: 'ada proof password', ben: 'ben proof password' };
const ADA = 101;
const BEN = 102;

// ── Existing single-operator store, GitHub sign-in off ──────────────────────────────────────────

async function existingStore() {
  const copy = process.env.GITHUB_IDENTITY_PROOF_STORE;
  if (copy) {
    fs.copyFileSync(copy, storeFile);
    fs.chmodSync(storeFile, 0o600);
  }
  const writer = new CredentialStoreWriter(new CredentialStoreRuntime(env), !copy);
  const person = (name: string, id: string) =>
    writer.createPrincipal(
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
    root: writer.issueCredential(people.root, 'root').secret,
    ada: writer.issueCredential(people.ada, 'ada').secret,
    ben: writer.issueCredential(people.ben, 'ben').secret,
  };
  writer.setPersonPassword(people.ada, PASSWORD.ada);
  writer.setPersonPassword(people.ben, PASSWORD.ben);
  env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = people.root;
  assert.equal(
    readStore().schemaVersion,
    2,
    'an unbound store keeps the format older releases read',
  );
  const before = readStore();

  const gateway = await startGateway();
  const session = await tokenOf({ credential: secrets.root });
  assert.ok(session);
  const byPassword = await tokenOf({ password: PASSWORD.ada, principalId: people.ada });
  assert.ok(byPassword);
  assert.equal((await capabilities(session.accessToken)).githubSignIn, undefined);
  assert.match(
    await refusal(
      anonymous().call(Methods.AUTH_GITHUB_START, { challenge: 'a'.repeat(43), returnTarget: ui }),
    ),
    /GITHUB|INVALID|NOT/u,
  );
  await stop(gateway);
  const again = await startGateway();
  const kept = await client(byPassword.accessToken);
  kept.close();
  await stop(again);
  const after = readStore();
  assert.equal(after.schemaVersion, 2);
  assert.deepEqual(after.credentials.length, before.credentials.length);
  assert.equal(after.externalIdentities, undefined);
  assert.equal(github.requests.length, 0, 'GitHub was never asked');
  pass('6 existing v2 store: credential, password and live session work across a restart', {
    copiedStore: Boolean(copy),
    principals: after.principals.length,
    schemaVersion: after.schemaVersion,
  });
  return { people, secrets, adaSession: byPassword };
}

// ── farmslot org init ───────────────────────────────────────────────────────────────────────────

async function bindOrganization() {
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
  pass('org init refuses without a native owner, then registers and binds the App', {
    manifest: github.manifests[0],
  });
}

// ── The proof ───────────────────────────────────────────────────────────────────────────────────

/** Finished runs that created one PR each: two for Ada's and Ben's own PRs, one started by each. */
function seedRuns(people: Record<'root' | 'ada' | 'ben', string>): void {
  const seed = path.join(root, 'seed.mts');
  fs.writeFileSync(
    seed,
    `const { createRun, persistRunNow, updateRun, getRun } = await import(${JSON.stringify(path.join(source, 'services/gateway/src/runs/store.ts'))});
     const { runWithPrincipalOwner } = await import(${JSON.stringify(path.join(source, 'services/gateway/src/security/work-originator.ts'))});
     for (const [number, owner] of ${JSON.stringify([
       [1, people.root],
       [2, people.root],
       [3, people.ada],
       [4, people.ben],
     ])}) {
       const run = runWithPrincipalOwner({ ownerId: owner }, () => createRun({ project: 'app', flowType: 'dev', mode: 'autonomous', ticketOrPr: 'APP-' + number, transport: 'tmux' }));
       updateRun(run.id, { prNumber: number, status: 'done', completedAt: new Date().toISOString() });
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

async function refusedSignIns() {
  const begin = async (returnTarget: string) => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const reply = await anonymous().call(Methods.AUTH_GITHUB_START, { challenge, returnTarget });
    assert.ok(isGitHubSignInStartResult(reply));
    let next = reply.authorizeUrl;
    for (let hop = 0; hop < 2; hop += 1)
      next = (await fetch(next, { redirect: 'manual' })).headers.get('location') ?? '';
    const back = parseGitHubReturn(new URL(next).hash);
    assert.ok(back && 'code' in back);
    return { verifier, code: back.code };
  };
  github.signedInAs = ADA;
  const wrong = await begin(ui);
  const verifier = randomBytes(32).toString('base64url');
  const good = await begin(ui);
  assert.ok(await tokenOf({ github: good }));
  const codes = {
    wrongVerifier: await refusal(tokenOf({ github: { code: wrong.code, verifier } })),
    replayed: await refusal(tokenOf({ github: good })),
    unlistedTarget: await refusal(begin(`${ui}elsewhere`)),
    otherOrigin: await refusal(begin('https://evil.example/')),
  };
  for (const [attempt, code] of Object.entries(codes)) assert.notEqual(code, 'accepted', attempt);
  pass('2 replayed code, wrong verifier and unlisted return targets are refused', codes);
}

async function cliSignIn() {
  github.signedInAs = ADA;
  const profile = { FARMSLOT_HOME: path.join(root, 'cli-home') };
  fs.mkdirSync(profile.FARMSLOT_HOME, { mode: 0o700 });
  const added = await cli(['gateway', 'add', 'proof', http.replace('http', 'ws')], profile);
  assert.equal(added.code, 0, added.stderr);
  const failures: unknown[] = [];
  const login = await cli(['login', 'proof', '--github', '--no-browser'], profile, (url) => {
    void fetch(url).catch((error) => failures.push(error));
  });
  assert.deepEqual(failures, []);
  assert.equal(login.code, 0, login.stderr + login.stdout);
  assert.match(login.stdout, /authenticated .* as Ada/u);
  pass('farmslot login --github signs the CLI in');
}

/** A notify rule per person, scanned every minute by the gateway's own loop. */
async function saveRule(connection: GatewayConnection, name: 'ada' | 'ben'): Promise<void> {
  const saved = await connection.call<{ team: { id: string } }>(Methods.PR_TEAM_SAVE, {
    config: {
      name,
      account: { host: 'github.com', login: 'fixture' },
      sources: [{ kind: 'repository', repo: `acme/${name}-app` }],
      predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
      repositories: [],
      githubTeams: [],
      notificationPrincipalIds: [],
    },
  });
  const { rule } = await connection.call<{ rule: { id: string; revision: number } }>(
    Methods.PR_RULE_SAVE,
    {
      config: {
        name,
        teamId: saved.team.id,
        predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
        actions: [{ kind: 'notify' }],
        pollIntervalMs: 60_000,
        maxAdmissionsPerScan: 1,
        rereviewOnHeadChange: false,
      },
    },
  );
  await connection.call(Methods.PR_RULE_SET_ENABLED, {
    id: rule.id,
    revision: rule.revision,
    enabled: true,
    backfill: false,
  });
}

/** How often GitHub was asked for the PRs a person's rule watches. */
const scans = (person: 'ada' | 'ben') => github.listed.get(`acme/${person}-app`) ?? 0;

const identity = (person: string) => {
  const found = readStore().externalIdentities?.find((entry) => entry.principalId === person);
  assert.ok(found, `${person} has a linked account`);
  return found;
};

function backdate(person: string, lastCheckedAt: string): void {
  const store = readStore();
  for (const entry of store.externalIdentities ?? [])
    if (entry.principalId === person) entry.lastCheckedAt = lastCheckedAt;
  fs.writeFileSync(storeFile, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

async function prove() {
  const { people, secrets, adaSession } = await existingStore();
  await bindOrganization();
  github.addUser(ADA, 'ada-gh');
  github.addUser(BEN, 'ben-gh');
  github.pullRequests.push(
    { number: 1, title: 'Written by Ada', author: 'ada-gh' },
    { number: 2, title: 'Written by Ben', author: 'ben-gh' },
    { number: 3, title: 'Created by a run Ada started', author: 'farm-bot' },
    { number: 4, title: 'Created by a run Ben started', author: 'farm-bot' },
  );
  seedRuns(people);

  let gateway = await startGateway();
  assert.deepEqual((await capabilities(adaSession.accessToken)).githubSignIn, {
    organization: 'acme',
  });
  pass('a session from before org init keeps working');

  Object.assign(process.env, { GATEWAY_PORT: String(port), FARMSLOT_DEV_UI_HMR: '0' });
  const vite = await import('vite');
  const server = await vite.createServer({
    configFile: path.join(source, 'apps/command-center/ui/vite.config.ts'),
    logLevel: 'error',
    cacheDir: path.join(root, 'vite-cache'),
    define: { 'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify('') },
    server: { host: '127.0.0.1', port: uiPort, strictPort: true, hmr: false },
  });
  await server.listen();
  server.httpServer?.on('connection', (socket) =>
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    }),
  );
  try {
    await startChrome();
    const ada = await openBrowser();
    const ben = await openBrowser();
    github.signedInAs = ADA;
    await linkAccount(ada, secrets.ada, PASSWORD.ada, 'ada-gh');
    github.signedInAs = BEN;
    await linkAccount(ben, secrets.ben, PASSWORD.ben, 'ben-gh');
    pass('two people link their GitHub accounts from the account menu');

    await openMine(ada);
    await openMine(ben);
    await minePRs(ada, [1, 3]);
    await minePRs(ben, [2, 4]);
    await shot(ada, 'mine-ada');
    await shot(ben, 'mine-ben');
    pass('1 two GitHub accounts see different Mine lists', { ada: [1, 3], ben: [2, 4] });

    // Ada takes over Ben's PR; the choice follows Ada to another browser and never reaches Ben.
    await ada.page.evaluate("location.hash='#prs?prScope=all'");
    await click(ada, "all.find(e=>e.dataset?.prKey?.endsWith('#2')&&shown(e))");
    await click(ada, "id('pr-guard-toggle')");
    await shows(ada, "return id('pr-guard-toggle')?.textContent.includes('Release')", 'taken over');
    const second = await openBrowser();
    github.signedInAs = ADA;
    await signInWithGitHub(second);
    await dismissNews(second);
    await openMine(second);
    await minePRs(second, [1, 2, 3]);
    await shot(second, 'mine-ada-second-device');
    await minePRs(ben, [2, 4]);
    pass('GitHub sign-in on a second browser, with the PR Ada took over', [1, 2, 3]);

    await refusedSignIns();
    await cliSignIn();

    const adaClient = await client(
      (await tokenOf({ password: PASSWORD.ada, principalId: people.ada }))?.accessToken ?? '',
    );
    const benGrant = await tokenOf({ password: PASSWORD.ben, principalId: people.ben });
    assert.ok(benGrant);
    const benClient = await client(benGrant.accessToken);
    await saveRule(adaClient, 'ada');
    await saveRule(benClient, 'ben');

    github.installed = false;
    await github.deliver(http, 'installation', { action: 'deleted' });
    const uninstalled = { ada: scans('ada'), ben: scans('ben') };
    await until(
      () => scans('ada') > uninstalled.ada && scans('ben') > uninstalled.ben,
      'both rules scan while the App is uninstalled',
      150_000,
    );
    await benClient.call(Methods.PR_RULES_LIST, {});
    assert.ok(await tokenOf({ password: PASSWORD.ben, principalId: people.ben }));
    assert.equal(identity(people.ben).suspendedAt ?? null, null);
    pass('4 uninstalling the App ends no session and pauses no rule');
    github.installed = true;

    github.setMembership(BEN, 'none');
    await github.deliver(http, 'organization', {
      action: 'member_removed',
      membership: { user: { id: BEN } },
    });
    await until(() => identity(people.ben).suspendedAt, 'suspended');
    await shows(ben, "return !!id('github-sign-in')", 'the browser is signed out');
    await shot(ben, 'removed-ben');
    const removed = {
      passwordSession: await refusal(client(benGrant.accessToken)),
      password: await refusal(tokenOf({ password: PASSWORD.ben, principalId: people.ben })),
      credential: await refusal(tokenOf({ credential: secrets.ben })),
      refresh: await refusal(
        anonymous().call(Methods.AUTH_SESSION_REFRESH, { refreshToken: benGrant.refreshToken }),
      ),
    };
    for (const [attempt, code] of Object.entries(removed))
      assert.notEqual(code, 'accepted', attempt);
    const left = { ada: scans('ada'), ben: scans('ben') };
    await until(() => scans('ada') >= left.ada + 2, "Ada's rule keeps scanning", 200_000);
    assert.equal(scans('ben'), left.ben, "Ben's rule stopped");
    await adaClient.call(Methods.PR_RULES_LIST, {});
    pass('3 leaving the organization ends password sessions and pauses rules', removed);
    adaClient.close();
    benClient.close();

    // Less than a minute before Ada's 24 hours end, GitHub is down and the gateway restarts.
    github.outage = true;
    await stop(gateway);
    const lastCheckedAt = Date.now() - DAY + 45_000;
    backdate(people.ada, new Date(lastCheckedAt).toISOString());
    const deadline = lastCheckedAt + DAY;
    gateway = await startGateway();
    const alive = await tokenOf({ password: PASSWORD.ada, principalId: people.ada });
    assert.ok(Date.now() < deadline, 'the gateway came back before the deadline');
    assert.ok(alive);
    const connected = await client(alive.accessToken);
    await until(() => Date.now() > deadline + 1000, 'deadline', 60_000);
    const over = {
      openConnection: await refusal(connected.call(Methods.PR_RULES_LIST, {})),
      session: await refusal(client(alive.accessToken)),
      password: await refusal(tokenOf({ password: PASSWORD.ada, principalId: people.ada })),
    };
    connected.close();
    for (const [attempt, code] of Object.entries(over)) assert.notEqual(code, 'accepted', attempt);
    assert.equal(over.password, 'AUTH_MEMBERSHIP_UNVERIFIED');
    await ada.page.session.call('Page.reload', {});
    await shows(ada, "return !!id('github-sign-in')", 'Ada is asked to sign in');
    assert.match(String(await read(ada, "return css('.auth-error')?.textContent")), /24 hours/u);
    await shot(ada, 'outage-ada');
    await stop(gateway);
    gateway = await startGateway();
    assert.equal(
      await refusal(tokenOf({ password: PASSWORD.ada, principalId: people.ada })),
      'AUTH_MEMBERSHIP_UNVERIFIED',
      'another restart buys no time',
    );
    assert.equal(
      Date.parse(identity(people.ada).lastCheckedAt),
      lastCheckedAt,
      'the deadline never moved',
    );
    const rootGrant = await tokenOf({ credential: secrets.root });
    assert.ok(rootGrant, 'the break-glass admin still gets in');
    github.outage = false;
    await stop(gateway);
    gateway = await startGateway();
    const back = await until(async () => {
      const reply = await tokenOf({ password: PASSWORD.ada, principalId: people.ada }).catch(
        (error: unknown) => {
          if (isRecord(error) && error.code === 'AUTH_MEMBERSHIP_UNVERIFIED') return null;
          throw error;
        },
      );
      return reply;
    }, 'access returns with GitHub');
    assert.ok(back);
    pass('5 a restart during a GitHub outage keeps the original 24 h deadline', {
      deadline: new Date(deadline).toISOString(),
      ...over,
    });
    assert.deepEqual([...ada.errors, ...ben.errors, ...second.errors], [], 'no page errors');
    assert.equal(github.liveUserTokens.size, 0, 'no GitHub user token outlived its sign-in');
  } finally {
    await server.close();
  }
}

try {
  await prove();
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`PASS ${output}`);
} finally {
  for (const child of children.reverse()) await stop(child);
  await github.close();
  if (process.env.GITHUB_IDENTITY_PROOF_OUTPUT) fs.rmSync(root, { recursive: true, force: true });
}
process.exit(0);
