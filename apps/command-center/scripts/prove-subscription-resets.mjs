// Banked resets end to end: a private gateway, this machine and two real nodes. Two of them hold one
// scripted Codex login, the third an Antigravity one. No real login, credit or keychain is touched.
// Part one drives the RPCs through a signed-in page: refusals, a lost answer, two hosts at once, a
// gateway restart. Part two uses real clicks at 1440x900 and 390x844.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-subscription-resets.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  consumeCalls,
  editAccount,
  readAccount,
  scriptedAccount,
  writeAccount,
} from '../../../scripts/lib/scripted-codex-account.mjs';

import { machineHome } from './lib/scripted-agent-home.mjs';
import {
  base,
  env,
  log,
  open,
  resize,
  runProof,
  source,
  startGateway,
  stopGateway,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';

const EMAIL = 'ann.proof@example.test';
const MASKED = 'a•••@e•••.test';
const LOCAL = hostname();
const JOURNAL = path.join(env.FARMSLOT_HOME, 'account-resets.ndjson');
const shared = path.join(temporary, 'accounts/shared.json');
const other = path.join(temporary, 'accounts/other.json');
writeAccount(shared, scriptedAccount(EMAIL, 'workspace-1'));
writeAccount(other, scriptedAccount('bob.proof@example.test', 'workspace-2'));

const home = (name, runner) =>
  machineHome(temporary, name, runner, { email: EMAIL, account: shared });
const local = home('local', 'codex');
const remotes = { studio: home('studio', 'codex'), attic: home('attic', 'agy') };
Object.assign(env, local.env, { FARMSLOT_ANALYTICS_DIR: path.join(temporary, 'analytics') });
for (const machine of Object.keys(remotes)) {
  const repo = path.join(temporary, `slot-${machine}`);
  mkdirSync(repo);
  const slot = { id: `${machine}-1`, enabled: true, mode: 'manual', session: `${machine}-1`, repo };
  writeFileSync(
    path.join(temporary, 'pool', `${machine}.json`),
    JSON.stringify({ machine, host: `${machine}.invalid`, slots: [slot] }),
  );
}

async function principal(call, subject, roles) {
  const { principal: created } = await call('principal.create', { subject, roles });
  const { secret } = await call('credential.issue', {
    principalId: created.id,
    displayName: subject.displayName,
  });
  return { id: created.id, secret };
}
const globally = (role) => [{ role, scope: { kind: 'global' } }];

async function startNodes(call, started) {
  for (const [machine, remote] of Object.entries(remotes)) {
    const { secret } = await principal(
      call,
      {
        type: 'node',
        displayName: `node-${machine}`,
        machine,
        nativeOwnerPrincipalId: 'test-automation',
      },
      [],
    );
    started.push(
      spawn(process.execPath, ['--import', 'tsx', 'services/node/src/index.ts'], {
        cwd: source,
        stdio: 'ignore',
        env: {
          ...base,
          ...remote.env,
          FARMSLOT_HOME: path.join(temporary, `node-${machine}`),
          FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
          FARMSLOT_NATIVE_STATE_DIR: path.join(temporary, 'node-native', machine),
          FARMSLOT_NODE_TOKEN: secret,
          FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
          SCREEN_CONTROL_SOCKET: path.join(temporary, `${machine}.sock`),
          GATEWAY_URL: url,
          MACHINE_NAME: machine,
          TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
        },
      }),
    );
  }
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
}

const STATE = `const rows=ids('subscription-account');
  const inside=(e,n)=>all.filter(x=>x.dataset?.testid===n&&shown(x));
  const dialog=id('subscription-reset-dialog');
  return {rows:rows.map(e=>({name:text(e.querySelector('[data-testid="subscription-email"]')),
      machines:text(e.querySelector('[data-testid="subscription-machines"]')),
      resets:text(e.querySelector('[data-testid="subscription-reset-count"]')),
      cooling:[...e.querySelectorAll('[data-testid="subscription-cooling"]')].filter(b=>!b.closest('.detail')).length})),
    options:ids('subscription-reset-option').map(text),
    uses:ids('subscription-use-reset').length,
    unresolved:text(id('subscription-reset-unresolved')),
    dialog:text(dialog),result:text(id('subscription-reset-result')),
    dialogOverflow:dialog?dialog.scrollWidth-dialog.clientWidth:0,
    body:all.filter(e=>!e.children.length&&!['STYLE','SCRIPT'].includes(e.tagName)).map(e=>e.textContent+' '+[...e.attributes].map(a=>a.value).join(' ')).join(' ')};`;

/** Requests over the page's own signed-in connection, as Command Center sends them. */
const pageCall = (page) => async (method, params) => {
  const answer = await page.evaluate(`import('/src/gateway-client.ts').then(({gateway}) =>
    gateway.request(${JSON.stringify(method)}, ${JSON.stringify(params)}, 120000)).then(
      (value) => ({value}), (error) => ({code: error.code, message: error.message}))`);
  if (answer.code || answer.message)
    throw Object.assign(new Error(answer.message), { code: answer.code });
  return answer.value;
};
const refused = (promise, code) => assert.rejects(promise, (error) => error.code === code);

async function seats(call, forceRefresh = true) {
  const { machines } = await call('providerAccounts.snapshot', { forceRefresh });
  return Object.fromEntries(
    machines.map(({ machine, runners }) => {
      const row = runners.find(({ runner }) => runner === 'codex');
      return [machine, { row, seat: row?.seats?.[0], runners }];
    }),
  );
}
const spentCredits = () =>
  readAccount(shared).credits.filter((c) => c.status !== 'available').length;

async function proveCalls({ call, page, signIn, person, operator }) {
  const ask = pageCall(page);
  const seen = await until(async () => {
    const now = await seats(ask);
    return now[LOCAL]?.seat?.windows?.length && now.studio?.seat?.windows?.length && now;
  }, 'both hosts report the shared login');
  const ref = seen[LOCAL].seat.accountRef;
  assert.equal(seen.studio.seat.accountRef, ref, 'one login, one reference');
  assert.deepEqual(seen.studio.seat.resetCredits, { availableCount: 2 });
  assert.equal(seen.studio.row.resetSupport, 'ready');
  assert.ok(seen.studio.row.cooling.length, 'a spent account cools');
  assert.ok(!seen.attic.runners.find((r) => r.runner === 'antigravity').resetSupport);
  const reads = () => readFileSync(`${shared}.reads`, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(reads().every((params) => params.excludeResetCreditDetails === true));

  const on = (machine) => ({ machine, runner: 'codex', profile: 'ambient', accountRef: ref });
  const first = await ask('providerAccounts.resetOptions', on('studio'));
  assert.deepEqual(
    first.resetCredits.options.map(({ id }) => id),
    ['credit-1', 'credit-2'],
  );
  assert.ok(reads().some((params) => params.excludeResetCreditDetails === false));
  const use = (machine, extra = {}) => ({
    ...on(machine),
    creditId: 'credit-1',
    requestId: randomUUID(),
    ...extra,
  });

  // Who may: not a service, admin or not, not the CLI, not a person without the admin role.
  await refused(call('providerAccounts.useReset', use('studio')), 'AUTH_FORBIDDEN');
  const { page: operatorPage } = await signIn(operator.secret);
  await refused(pageCall(operatorPage)('providerAccounts.useReset', use(LOCAL)), 'AUTH_FORBIDDEN');
  assert.deepEqual(consumeCalls(shared), []);
  log('non-admin and service callers refused');

  // The host signs in to another account after the operator looked.
  writeFileSync(remotes.studio.pointer, other);
  await refused(ask('providerAccounts.useReset', use('studio')), 'ACCOUNT_CHANGED');
  assert.deepEqual([consumeCalls(shared), consumeCalls(other)], [[], []]);
  writeFileSync(remotes.studio.pointer, shared);
  await seats(ask);
  log('changed login refused');

  // The provider spends the credit but never answers: two clicks here and one for the other host.
  editAccount(shared, (account) => (account.mode = 'silent'));
  const attempt = use('studio');
  const answers = await Promise.allSettled([
    ask('providerAccounts.useReset', attempt),
    ask('providerAccounts.useReset', attempt),
    ask('providerAccounts.useReset', use(LOCAL)),
    refused(
      ask('providerAccounts.useReset', use(LOCAL, { creditId: 'credit-2' })),
      'RESET_IN_PROGRESS',
    ),
  ]);
  assert.deepEqual(
    answers.map(({ status, reason }) => reason?.code ?? status),
    [...Array(3).fill('RESET_OUTCOME_UNKNOWN'), 'fulfilled'],
  );
  assert.equal(consumeCalls(shared).length, 1, 'one request reached the provider');
  assert.ok((await seats(ask)).studio.row.cooling, 'an unknown outcome ends no cooling');
  log('timeout, duplicate clicks and two hosts sent one request');

  await stopGateway();
  await startGateway();
  await until(
    async () => (await ask('nodes.list', {}).catch(() => null))?.nodes.length === 3,
    'nodes return',
    60_000,
  );
  const pending = await ask('providerAccounts.resetOptions', on(LOCAL));
  const key = consumeCalls(shared)[0].idempotencyKey;
  assert.deepEqual(pending.unresolved, { requestId: key, creditId: 'credit-1' });
  await refused(
    ask('providerAccounts.useReset', use(LOCAL, { creditId: 'credit-2' })),
    'RESET_UNRESOLVED',
  );
  editAccount(shared, (account) => (account.mode = 'answer'));
  // A new click, from the other host, after the restart: still the first attempt's key.
  const done = await ask('providerAccounts.useReset', use(LOCAL));
  assert.deepEqual(done, { requestId: key, outcome: 'alreadyRedeemed', limits: 'confirmed' });
  assert.deepEqual(
    consumeCalls(shared).map((c) => c.idempotencyKey),
    [key, key],
  );
  assert.equal(spentCredits(), 1);
  assert.deepEqual(await ask('providerAccounts.useReset', attempt), done, 'and it stays answered');
  assert.equal(consumeCalls(shared).length, 2);
  const after = await seats(ask);
  assert.ok(!after[LOCAL].row.cooling?.length && !after.studio.row.cooling?.length, 'cooling ends');
  log('restart kept the key; cooling ended on the new sample');

  // Applied, but the provider still reports the old limits.
  editAccount(shared, (account) => {
    account.used = { primary: 100, secondary: 90 };
    account.mode = 'stale';
  });
  assert.ok((await seats(ask)).studio.row.cooling.length, 'spent again');
  const stale = await ask('providerAccounts.useReset', use('studio', { creditId: 'credit-2' }));
  assert.deepEqual([stale.outcome, stale.limits], ['reset', 'unconfirmed']);
  assert.ok((await seats(ask)).studio.row.cooling.length, 'an unconfirmed reset ends no cooling');

  const journal = readFileSync(JOURNAL, 'utf8');
  assert.ok(!/example\.test|workspace-/.test(journal), 'the audit trail names no account');
  const lines = journal.trim().split('\n').map(JSON.parse);
  assert.ok(lines.every((line) => line.actor === person.id && line.at && line.accountRef === ref));
  return lines.map(({ event, outcome, limits, reason }) =>
    [event, outcome, limits, reason].filter(Boolean).join(' '),
  );
}

/** Requests without a named credit, and a host that moves to another workspace of the same email. */
async function proveSeparateAttempts({ page }) {
  const ask = pageCall(page);
  const spendAgain = (mode) =>
    editAccount(shared, (account) => {
      account.used = { primary: 100, secondary: 81 };
      account.mode = mode;
    });
  writeAccount(shared, {
    ...scriptedAccount(EMAIL, 'workspace-1', ['joined-1', 'joined-2']),
    mode: 'exit',
  });
  const ref = (await seats(ask))[LOCAL].seat.accountRef;
  const use = (machine, extra = {}, accountRef = ref) => ({
    machine,
    runner: 'codex',
    profile: 'ambient',
    accountRef,
    requestId: randomUUID(),
    ...extra,
  });

  // Two requests share one attempt whose answer is lost; the second one's id must stay tied to it.
  const [first, second] = [use(LOCAL), use('studio')];
  const lost = await Promise.allSettled([
    ask('providerAccounts.useReset', first),
    ask('providerAccounts.useReset', second),
  ]);
  assert.deepEqual(
    lost.map(({ reason }) => reason?.code),
    ['RESET_OUTCOME_UNKNOWN', 'RESET_OUTCOME_UNKNOWN'],
  );
  editAccount(shared, (account) => (account.mode = 'answer'));
  const answer = await ask('providerAccounts.useReset', second);
  assert.equal(answer.outcome, 'alreadyRedeemed');
  spendAgain('answer');
  await seats(ask);
  assert.deepEqual(await ask('providerAccounts.useReset', second), answer);
  assert.deepEqual(await ask('providerAccounts.useReset', first), answer);
  assert.equal(new Set(consumeCalls(shared).map((c) => c.idempotencyKey)).size, 1);
  assert.equal(spentCredits(), 1, 'a joined request cannot spend a second credit');
  log('a joined request stayed tied to its attempt');

  // The last credit is spent and its answer lost, while studio signs in to another workspace.
  spendAgain('exit');
  await refused(
    ask('providerAccounts.useReset', use(LOCAL, { creditId: 'joined-2' })),
    'RESET_OUTCOME_UNKNOWN',
  );
  const sibling = path.join(temporary, 'accounts/sibling.json');
  writeAccount(sibling, scriptedAccount(EMAIL, 'workspace-3', ['joined-2']));
  writeFileSync(remotes.studio.pointer, sibling);
  const moved = (await seats(ask)).studio.seat.accountRef;
  assert.notEqual(moved, ref, 'another workspace is another account');
  const own = await ask(
    'providerAccounts.useReset',
    use('studio', { creditId: 'joined-2' }, moved),
  );
  assert.deepEqual([own.outcome, own.limits], ['reset', 'confirmed']);
  assert.equal(consumeCalls(sibling).length, 1);
  assert.notEqual(
    consumeCalls(sibling)[0].idempotencyKey,
    consumeCalls(shared).at(-1).idempotencyKey,
    'with a key of its own',
  );
  writeFileSync(remotes.studio.pointer, shared);
  await seats(ask);
  log('two workspaces of one email kept separate attempts');
}

/** No credit is left, but the attempt whose answer was lost can still be retried on screen. */
async function proveLastCreditRecovery(ctx) {
  const { drive } = ctx;
  editAccount(shared, (account) => (account.mode = 'answer'));
  const before = consumeCalls(shared).length;
  await open(ctx, '#config/subscriptions');
  const listed = await drive.reach((s) => s.rows.some(({ name }) => name === MASKED), 'the row');
  await drive.click(expand(listed.rows.findIndex(({ name }) => name === MASKED)));
  await drive.reach((s) => s.unresolved, 'the unanswered attempt without any credit left');
  await drive.click(testid('subscription-use-reset'));
  await drive.reach((s) => /Retry the earlier reset/.test(s.dialog), 'the retry');
  await drive.click(testid('subscription-reset-confirm'));
  await drive.reach((s) => s.result, 'its answer', 60_000);
  const calls = consumeCalls(shared);
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).idempotencyKey, calls.at(-2).idempotencyKey);
  await drive.reach((s) => !s.unresolved, 'nothing left to recover');
  log('an attempt with the last credit was recovered on screen');
}

const assertMasked = ({ body }, label) =>
  assert.ok(!/ann\.proof|bob\.proof/.test(body), `${label} masks emails`);
const testid = (name) => `id(${JSON.stringify(name)})`;
const expand = (index) => `ids('subscription-expand')[${index}]`;

async function proveScreen(ctx, size) {
  const { page, drive } = ctx;
  writeAccount(shared, scriptedAccount(EMAIL, 'workspace-1', [`${size}-a`, `${size}-b`]));
  await pageCall(page)('providerAccounts.snapshot', { forceRefresh: true });
  await open(ctx, '#config/subscriptions');
  const rows = (s) => s.rows.find(({ name }) => name === MASKED);
  const listed = await drive.reach((s) => rows(s)?.cooling && rows(s).resets, 'count and cooling');
  assert.equal(rows(listed).resets, '2 banked resets');
  assertMasked(listed, 'the tab');
  assert.equal(listed.rows.length, 2);

  // Antigravity has no reset operation, so its open row offers none.
  const agy = listed.rows.findIndex(({ name }) => name !== MASKED);
  await drive.click(expand(agy));
  await drive.reach((s) => s.hash.includes('account='), 'the other provider opens');
  assert.equal((await drive.state()).uses, 0);
  await drive.click(expand(agy));

  await drive.click(expand(1 - agy));
  const opened = await drive.reach((s) => s.options.length === 2, 'choices with expiry');
  assert.match(opened.options[0], /Full limit reset expires .+ \(in 3d/);
  await drive.shot(`resets-open-${size}`);
  const before = consumeCalls(shared).length;
  await drive.click(testid('subscription-use-reset'));
  const asked = await drive.reach((s) => s.dialog, 'the confirmation');
  for (const part of [
    MASKED,
    'codex',
    'Full limit reset',
    'expires',
    '5h 100% used',
    'This cannot be undone.',
  ])
    assert.ok(asked.dialog.includes(part), `${part} in: ${asked.dialog}`);
  assert.ok([LOCAL, 'studio'].some((machine) => asked.dialog.includes(machine)));
  assert.equal(asked.dialogOverflow, 0);
  assertMasked(asked, 'the confirmation');
  await drive.shot(`resets-confirm-${size}`);
  await drive.click(testid('subscription-reset-cancel'));
  await drive.reach((s) => !s.dialog, 'cancel closes it');
  assert.equal(consumeCalls(shared).length, before, 'and spends nothing');

  await drive.click(testid('subscription-use-reset'));
  await drive.reach((s) => s.dialog, 'the confirmation again');
  const point = await page.evaluate(
    `(()=>{const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);
      const b=walk(document).find(e=>e.dataset?.testid==='subscription-reset-confirm').getBoundingClientRect();
      return {x:b.left+b.width/2,y:b.top+b.height/2};})()`,
  );
  for (const clickCount of [1, 2])
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.session.call('Input.dispatchMouseEvent', {
        type,
        ...point,
        button: 'left',
        clickCount,
      });
  const used = await drive.reach((s) => s.result, 'the result', 60_000);
  assert.equal(used.result, 'Reset applied. New limits confirmed.');
  assert.equal(consumeCalls(shared).length, before + 1, 'a double click is one request');
  assert.equal(spentCredits(), 1);
  const settled = await drive.reach(
    (s) => !rows(s).cooling && rows(s).resets === '1 banked reset' && s.options.length === 1,
    'the row follows',
    60_000,
  );
  assertMasked(settled, 'the result');
  await drive.shot(`resets-applied-${size}`);
}

async function prove({ call, signIn }) {
  const nodes = [];
  try {
    await startNodes(call, nodes);
    const person = await principal(
      call,
      { type: 'person', displayName: 'owner' },
      globally('admin'),
    );
    const operator = await principal(
      call,
      { type: 'person', displayName: 'operator' },
      globally('operator'),
    );
    await until(async () => (await call('nodes.list', {})).nodes.length === 3, 'three nodes');
    const { page, drive } = await signIn(person.secret);
    const audit = await proveCalls({ call, page, signIn, person, operator });
    await proveSeparateAttempts({ page });
    await proveLastCreditRecovery({ page, drive });
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await resize(page, width, height, width < 720);
      await proveScreen({ page, drive }, `${width}x${height}`);
      log('checked', `${width}x${height}`);
    }
    return { audit };
  } finally {
    await Promise.all(nodes.map(stop));
  }
}

await runProof('apps/command-center/scripts/subscription-resets-seed.mts', STATE, prove);
