// Two operator actions end to end, with real pointer and key input against a private gateway:
// pausing an eval group from Plan, and adopting a PR published outside the publish gate. Desktop
// and phone, light and dark. GitHub is a local fixture; the PR's head is not the reviewed one.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-plan-pause-and-adoption.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GatewayClient } from '../../../packages/cli/src/gateway-client.ts';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  startGateway,
  stopGateway,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';

const at = (...parts) => path.join(temporary, ...parts);
const PASSWORD = 'proof reviewer pass phrase';
const REPO = 'acme/app';
const PR_HEAD = 'c'.repeat(40);
const pullUrl = (number) => `https://github.com/${REPO}/pull/${number}`;
const PR_URL = pullUrl(12);
const pull = (number) => ({
  number,
  html_url: pullUrl(number),
  state: 'open',
  merged_at: null,
  draft: false,
  base: { sha: 'e'.repeat(40), repo: { full_name: REPO } },
  head: { sha: PR_HEAD, ref: `app-${number}-republished`, repo: { full_name: REPO } },
});

const unanswered = [];
const github = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://fixture');
  const body = {
    [`/repos/${REPO}/pulls/12`]: pull(12),
    [`/repos/${REPO}/pulls/13`]: pull(13),
    [`/repos/${REPO}/pulls/12/commits`]: [{ sha: PR_HEAD }],
    [`/repos/${REPO}/pulls`]: [],
  }[pathname];
  if (!body) unanswered.push(`${request.method} ${request.url}`);
  response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body ?? { message: 'Not Found' }));
});
await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));
github.unref();

mkdirSync(at('projects/proof-app'), { recursive: true });
writeFileSync(
  at('projects/proof-app/project.json'),
  JSON.stringify({
    name: 'proof-app',
    default_branch: 'main',
    repo_url: `https://github.com/${REPO}`,
    ci: { repo: REPO },
  }),
);
writeFileSync(at('status.json'), '{"slots":[]}\n');
Object.assign(env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_TEST_STATUS_FILE: at('status.json'),
  FARMSLOT_PROJECTS_DIR: at('projects'),
  FARMSLOT_BACKLOG_FILE: at('backlog.json'),
  FARMSLOT_GITHUB_API_URL: `http://127.0.0.1:${github.address().port}`,
  FARMSLOT_GITHUB_FIXTURE_TOKEN: 'proof',
  PROOF_PASSWORD: PASSWORD,
});

const cell = (capGroupId, suiteId, trialId, priority) => ({
  id: trialId,
  queueKind: 'eval-cell',
  flowType: 'fix-bug',
  project: 'proof-app',
  ticketOrPr: trialId.toUpperCase(),
  label: `Case ${trialId}`,
  allowedSlots: ['proof-1'],
  status: 'queued',
  priority,
  createdAt: new Date(1_700_000_000_000 + priority).toISOString(),
  evalCell: {
    capGroupId,
    suiteId,
    cellId: trialId,
    experimentId: 'experiment',
    experimentManifestPath: at('manifest.json'),
    trialId,
    trialStartParams: {
      project: 'proof-app',
      experimentManifestPath: at('manifest.json'),
      axes: {},
    },
  },
});
writeFileSync(
  env.FARMSLOT_DISPATCH_QUEUE_FILE,
  JSON.stringify([
    cell('suite-login', 'Login regressions', 'login-1', 10),
    cell('suite-login', 'Login regressions', 'login-2', 20),
    cell('suite-search', 'Search quality', 'search-1', 30),
  ]),
);

const STATE = `return {
  groups:ids('plan-cap-group').map(e=>({id:e.dataset.capGroup,text:text(e),button:text(e.querySelector('button'))})),
  cells:all.filter(e=>e.dataset?.testid?.startsWith('plan-queued-item-')&&shown(e)).map(text),
  adopt:id('adopt-pr-open')?{disabled:id('adopt-pr-open').disabled}:null,
  signIn:text(id('adopt-pr-sign-in')),missing:text(id('adopt-pr-missing')),
  form:Boolean(id('adopt-pr-form')),confirm:id('adopt-pr-confirm')?!id('adopt-pr-confirm').disabled:null,
  accepts:text(id('adopt-pr-accepts')),confirmText:text(id('adopt-pr-confirm')),
  error:text(id('adopt-pr-error')),outcome:text(id('adopt-pr-outcome')),
};`;
const toggle = (group) =>
  `ids('plan-cap-group').find(e=>e.dataset.capGroup==='${group}')?.querySelector('button')`;

const VIEWS = [
  ['desktop', 1440, 900, false],
  ['phone', 390, 844, true],
];
/** The same screen on both sizes and in both color schemes; `shot` fails on sideways overflow. */
async function shots({ page, drive }, name, target) {
  for (const [view, width, height, mobile] of VIEWS)
    for (const scheme of ['light', 'dark']) {
      await resize(page, width, height, mobile);
      await page.session.call('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      await until(
        () =>
          drive.read(`const e=${target};e?.scrollIntoView({block:'center'});return Boolean(e);`),
        `${name} on ${view}`,
      );
      await drive.shot(`${name}-${view}-${scheme}`);
    }
  await resize(page, 1440, 900, false);
}

async function provePause(ctx) {
  const { drive } = ctx;
  const { reach, click } = drive;
  const isPaused = (group) => (s) =>
    s.groups.find((entry) => entry.id === group)?.button === 'Resume';
  const onDisk = () =>
    JSON.parse(readFileSync(env.FARMSLOT_EVAL_SUITE_CAP_FILE, 'utf8')).find(
      (record) => record.capGroupId === 'suite-login',
    );
  await open(ctx, '#plan?tab=queue');
  const first = await reach((s) => s.groups.length === 2 && s.cells.length === 3, 'both groups');
  assert.match(first.groups[0].text, /Login regressions.*2 queued · 0 running · up to 1 at once/);
  await click(toggle('suite-login'));
  const paused = await reach(isPaused('suite-login'), 'the group paused');
  assert.equal(paused.cells.length, 3, 'every cell stays listed');
  assert.equal(paused.cells.filter((text) => text.includes('Eval group paused')).length, 2);
  assert.equal(paused.groups[1].button, 'Pause', 'the other group is untouched');
  assert.equal(onDisk().paused, true);
  await shots(ctx, '1-plan-paused', toggle('suite-login'));

  await stopGateway();
  await startGateway();
  await reload(ctx);
  await reach(isPaused('suite-login'), 'still paused after a gateway restart');
  await click(toggle('suite-login'));
  const resumed = await reach((s) => s.groups[0]?.button === 'Pause', 'the group resumed');
  assert.equal(resumed.cells.filter((text) => text.includes('Eval group paused')).length, 0);
  assert.equal(onDisk().paused, undefined);
  await drive.shot('2-plan-resumed-desktop');
  log('pause and resume');
}

async function proveAdoption(ctx) {
  const { runs, signIn, token } = ctx;
  await open(ctx, `#run/${runs.gate}`);
  const service = await ctx.drive.reach((s) => s.adopt, 'the action on the gate');
  assert.equal(service.adopt.disabled, true, 'a service token cannot attest');
  assert.match(service.signIn, /Only a person can vouch/);

  const person = await signIn(PASSWORD);
  const { drive } = person;
  await resize(person.page, 1440, 900, false);
  await open(person, `#run/${runs.gate}`);
  await drive.reach((s) => s.adopt?.disabled === false, 'the action for a person');
  await drive.click(`id('adopt-pr-open')`);
  const empty = await drive.reach((s) => s.form, 'the form');
  assert.deepEqual([empty.confirm, empty.missing], [false, 'Enter the GitHub pull request URL.']);
  await drive.type(`id('adopt-pr-url')`, PR_URL);
  await drive.type(`id('adopt-pr-head')`, 'd'.repeat(40));
  await drive.type(`id('adopt-pr-reason')`, 'Reviewed on GitHub after the branch was republished.');
  await drive.reach((s) => s.confirm, 'ready to send');
  await drive.click(`id('adopt-pr-confirm')`);
  await drive.reach(
    (s) => s.error.includes('The attested head is not in this PR history'),
    'the gateway refuses a commit the PR does not have',
  );
  await shots(person, '3-adopt-refused', `id('adopt-pr-form')`);
  await drive.click(`id('adopt-pr-head')`);
  await drive.read(`id('adopt-pr-head').select();`);
  await person.page.session.call('Input.insertText', { text: PR_HEAD });
  await drive.click(`id('adopt-pr-confirm')`);
  const done = await drive.reach((s) => s.outcome, 'the adoption', 60_000);
  assert.match(done.outcome, /Adopted PR #12 at cccccccccc/);
  await shots(person, '4-adopted', `id('adopt-pr-outcome')`);

  // A held review result: adopting accepts it and closes the run, and the form says so first.
  await open(person, `#run/${runs.review}`);
  await drive.reach((s) => s.adopt?.disabled === false, 'the action on a held review');
  await drive.click(`id('adopt-pr-open')`);
  const held = await drive.reach((s) => s.form, 'the form on a held review');
  assert.match(held.accepts, /accepts the review result .* marks the run done and releases/);
  assert.equal(held.confirmText, 'Attest, adopt and close run');
  await shots(person, '5-adopt-held-review', `id('adopt-pr-form')`);
  await drive.type(`id('adopt-pr-url')`, pullUrl(13));
  await drive.type(`id('adopt-pr-head')`, PR_HEAD);
  await drive.type(`id('adopt-pr-reason')`, 'The remaining finding was fixed on GitHub.');
  await drive.click(`id('adopt-pr-confirm')`);
  await drive.reach((s) => /The run is closed/.test(s.outcome), 'the closed run', 60_000);
  await shots(person, '6-held-review-closed', `id('adopt-pr-outcome')`);

  // The first client went with the gateway that was stopped.
  const client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
  const { run } = await client.call('run.get', { runId: runs.gate });
  const { run: closed } = await client.call('run.get', { runId: runs.review });
  client.close();
  assert.deepEqual([closed.status, closed.prNumber], ['done', 13]);
  const receipt = run.engineState.publishGate.humanPublicationAdoption;
  assert.deepEqual(
    [receipt.approver.principalId, receipt.headSha, receipt.prNumber, receipt.match.type],
    [runs.person, PR_HEAD, 12, 'attested'],
  );
  assert.ok(receipt.approver.personSessionId, 'recorded against the person device session');
  log('adoption', done.outcome);
  return done.outcome;
}

await runProof(
  fileURLToPath(new URL('./prove-plan-pause-and-adoption-fixture.mts', import.meta.url)),
  STATE,
  async (ctx) => {
    await resize(ctx.page, 1440, 900, false);
    await provePause(ctx);
    return { outcome: await proveAdoption(ctx), unanswered };
  },
);
process.exit(0);
