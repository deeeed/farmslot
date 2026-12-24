// ADR-084 slice 3, end to end: a real gateway process, the real Command Center in Chrome for two
// members and an administrator, and a local GitHub. Run it from the repository root:
//   node --import tsx scripts/runner-validation/gateway/member-role.mts
// GITHUB_IDENTITY_PROOF_OUTPUT keeps screenshots, logs and results.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  Events,
  isGitHubSignInStartResult,
  isRecord,
  type MemberPRListResult,
  Methods,
  parseGitHubReturn,
  type PRReviewHeldListResult,
  type PRRulesListResult,
} from '@farmslot/protocol';

import {
  type Browser,
  click,
  dismissNews,
  openBrowser,
  read,
  shot,
  shows,
  startChrome,
  type,
} from './github-identity/browser.mjs';
import { bindOrganization, existingStore, seedRuns } from './github-identity/setup.mjs';
import {
  anonymous,
  children,
  client,
  farm,
  github,
  output,
  pass,
  readStore,
  refusal,
  results,
  root,
  startCommandCenter,
  startGateway,
  stop,
  tokenOf,
  ui,
  until,
} from './github-identity/stack.mjs';

const CAM = 201;
const DAN = 202;
/** The collector reads GitHub about every three minutes: a tick inside the raw cache's minute backs off. */
const COLLECTED = 300_000;
const PRIVATE_TITLE = 'Unannounced acquisition';
const NOTE = 'Please look at the retry loop first.';

/** Every frame the gateway sent this person's page. */
async function recordFrames(browser: Browser): Promise<string[]> {
  const frames: string[] = [];
  browser.page.session.on('Network.webSocketFrameReceived', (event) =>
    frames.push(JSON.stringify(event)),
  );
  await browser.page.session.call('Network.enable');
  return frames;
}

async function signInMember(browser: Browser, userId: number): Promise<void> {
  await shows(browser, "return !!id('github-sign-in')", 'GitHub offered');
  github.signedInAs = userId;
  await click(browser, "id('github-sign-in')");
  await shows(browser, "return !!id('member-tab-prs')", 'the member workspace');
}

const ROWS =
  "JSON.stringify(all.filter(e=>e.dataset?.testid==='member-pr'&&shown(e)).map(e=>e.dataset.pr).sort())";

const showsPRs = (browser: Browser, expected: string[], timeout = COLLECTED) =>
  shows(
    browser,
    `return ${ROWS}===${JSON.stringify(JSON.stringify(expected.sort()))}`,
    `the board lists ${expected.join(', ')}`,
    timeout,
  );

const showsTitle = (browser: Browser, title: string) =>
  shows(
    browser,
    `return all.some(e=>e.dataset?.testid==='member-pr'&&e.textContent.includes('${title}'))`,
    `the board shows "${title}"`,
    COLLECTED,
  );

const rowOf = (pr: string, testId: string) =>
  `all.filter(e=>e.dataset?.testid==='member-pr'&&e.dataset.pr==='${pr}').flatMap(e=>[...e.querySelectorAll('[data-testid=${testId}]')]).find(shown)`;

/** A session of this GitHub account outside the browser, through the same sign-in. */
async function gitHubToken(userId: number): Promise<string> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const reply = await anonymous().call(Methods.AUTH_GITHUB_START, { challenge, returnTarget: ui });
  assert.ok(isGitHubSignInStartResult(reply));
  github.signedInAs = userId;
  let next = reply.authorizeUrl;
  for (let hop = 0; hop < 2; hop += 1)
    next = (await fetch(next, { redirect: 'manual' })).headers.get('location') ?? '';
  const back = parseGitHubReturn(new URL(next).hash);
  assert.ok(back && 'code' in back);
  const grant = await tokenOf({ github: { code: back.code, verifier } });
  assert.ok(grant);
  return grant.accessToken;
}

const hears = (frames: readonly string[]) =>
  frames.filter((frame) => frame.includes(Events.MEMBER_WORKSPACE_UPDATED)).length;

async function boardChecks(cam: Browser, dan: Browser) {
  const danFrames = await recordFrames(dan);
  await signInMember(cam, CAM);
  await signInMember(dan, DAN);
  await showsPRs(cam, ['acme/app#1', 'acme/app#2', 'acme/secret#3']);
  await showsPRs(dan, ['acme/app#1', 'acme/app#2']);
  const created = readStore().principals.filter(({ id }) => id.startsWith('gh-'));
  assert.deepEqual(created.map(({ id, roles }) => [id, roles.map(({ role }) => role)]).sort(), [
    [`gh-${CAM}`, ['member']],
    [`gh-${DAN}`, ['member']],
  ]);
  await shot(cam, 'member-prs-cam');
  await shot(dan, 'member-prs-dan');
  pass('a first GitHub sign-in makes a member who sees only their own workspace');

  // No administrator has connected since the gateway started.
  const [first, second, secret] = github.pullRequests;
  first.title = 'Retry the upload (renamed)';
  await showsTitle(cam, '(renamed)');
  await showsTitle(dan, '(renamed)');
  pass("1 with no admin connected, a member's board still updates");

  const heard = hears(danFrames);
  secret.title = `${PRIVATE_TITLE}, take two`;
  await showsTitle(cam, 'take two');
  assert.equal(hears(danFrames), heard, 'a private change is not even announced to Dan');
  second.title = 'Renamed by somebody else';
  await showsTitle(dan, second.title);
  assert.ok(hears(danFrames) > heard, 'Dan hears about a change to a repository they can read');
  const danClient = await client(await gitHubToken(DAN));
  const direct = await danClient.call<MemberPRListResult>(Methods.MEMBER_PR_LIST, {});
  assert.deepEqual([...new Set(direct.prs.map(({ repo }) => repo))], ['acme/app']);
  assert.ok(danFrames.length > 5, 'the page was recorded');
  for (const secretWord of ['acme/secret', PRIVATE_TITLE])
    assert.ok(!danFrames.some((frame) => frame.includes(secretWord)), `Dan received ${secretWord}`);
  assert.equal(
    await refusal(danClient.call(Methods.PR_REVIEW_HOLD, { repo: 'acme/secret', pr: 3 })),
    'NOT_FOUND',
  );
  pass(
    '2 a private repository reaches neither the reads nor the pushes of a member without access',
    {
      frames: danFrames.length,
    },
  );
  return danClient;
}

async function prove() {
  fs.mkdirSync(path.join(farm, 'projects/secret'));
  fs.writeFileSync(
    path.join(farm, 'projects/secret/project.json'),
    JSON.stringify({ name: 'secret', defaultBranch: 'main', ci: { repo: 'acme/secret' } }),
  );
  const { people, secrets } = await existingStore();
  await bindOrganization();
  github.addUser(CAM, 'cam-gh');
  github.addUser(DAN, 'dan-gh');
  github.repositories.set('acme/secret', { id: 7002, readers: new Set([CAM]) });
  github.pullRequests.push(
    { number: 1, title: 'Retry the upload', author: 'cam-gh' },
    { number: 2, title: 'Written by somebody else', author: 'someone-else' },
    { number: 3, title: PRIVATE_TITLE, author: 'cam-gh', repo: 'acme/secret' },
  );
  seedRuns([
    { project: 'app', pr: 1, owner: people.root },
    { project: 'app', pr: 2, owner: people.root },
    { project: 'secret', pr: 3, owner: people.root },
  ]);
  const gateway = await startGateway();
  const server = await startCommandCenter();
  try {
    await startChrome();
    const cam = await openBrowser();
    const dan = await openBrowser();
    const danClient = await boardChecks(cam, dan);

    const refused = {
      prList: await refusal(danClient.call(Methods.PR_LIST, {})),
      runCreate: await refusal(danClient.call(Methods.RUN_CREATE, { project: 'app' })),
      pairSomebodyElse: await refusal(
        danClient.call(Methods.PAIRING_CREATE, {
          gatewayUrl: 'ws://127.0.0.1:1',
          authority: { kind: 'existing-principal', principalId: people.root },
        }),
      ),
      pairSelfAsRoot: await refusal(
        danClient.call(Methods.PAIRING_CREATE_SELF, {
          gatewayUrl: 'ws://127.0.0.1:1',
          principalId: people.root,
        }),
      ),
      accept: await refusal(danClient.call(Methods.PR_REVIEW_HELD_LIST, {})),
    };
    assert.deepEqual(refused, {
      prList: 'AUTH_FORBIDDEN',
      runCreate: 'AUTH_FORBIDDEN',
      pairSomebodyElse: 'AUTH_FORBIDDEN',
      pairSelfAsRoot: 'INVALID_PARAMS',
      accept: 'AUTH_FORBIDDEN',
    });
    pass('a member cannot list farm PRs, start runs, pair others or accept requests', refused);

    // Dan's request comes first in the owner's list, then the one Cam makes in the page.
    await danClient.call(Methods.PR_REVIEW_HOLD, { repo: 'acme/app', pr: 2, note: 'Low risk.' });
    await click(cam, rowOf('acme/app#1', 'member-request-review'));
    await type(cam, "id('member-review-note')", NOTE);
    await shot(cam, 'member-request-form');
    await click(cam, "id('member-review-send')");
    await click(cam, "id('member-tab-requests')");
    const status = (value: string) =>
      `return id('member-request')?.dataset.status===${JSON.stringify(value)}`;
    await shows(cam, status('open'), 'the request waits');

    const admin = await client((await tokenOf({ credential: secrets.root }))?.accessToken ?? '');
    const saveTeam = (name: string, saved?: { id: string; revision: number }) =>
      admin.call<{ team: { id: string; revision: number } }>(Methods.PR_TEAM_SAVE, {
        ...saved,
        config: {
          name,
          account: { host: 'github.com', login: 'fixture' },
          sources: [{ kind: 'repository', repo: 'acme/app' }],
          predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
          repositories: [
            { repo: 'acme/app', project: 'app', reviewProfile: 'standard', excludedLabels: [] },
          ],
          githubTeams: [],
          notificationPrincipalIds: [],
        },
      });
    const { team } = await saveTeam('App reviewers');
    await saveTeam('Second team');

    const forged = { principalId: people.root, generation: 0, login: 'root' };
    const held = await admin.call<PRReviewHeldListResult>(Methods.PR_REVIEW_HELD_LIST, {});
    const waiting = held.requests.find(({ pr }) => pr === 1);
    assert.ok(waiting);
    const submission = {
      teamId: team.id,
      pr: { host: 'github.com', repo: 'acme/app', number: 1 },
      idempotencyKey: 'forged',
      autoStart: false,
      source: { client: 'proof', reference: 'forged' },
    };
    const submitted = (params: object) =>
      admin.call(Methods.PR_REVIEW_REQUEST, params).then(() => 'accepted', String);
    const forgeries = {
      request: await refusal(
        danClient.call(Methods.PR_REVIEW_HOLD, { repo: 'acme/app', pr: 1, requestedBy: forged }),
      ),
      submission: await submitted({ request: { ...submission, requestedBy: forged } }),
      besideSubmission: await submitted({ request: submission, requestedBy: forged }),
      acceptance: await refusal(
        admin.call(Methods.PR_REVIEW_HELD_ACCEPT, {
          id: waiting.id,
          teamId: team.id,
          teamRevision: 1,
          headSha: waiting.headSha,
          includeNote: false,
          requestedBy: forged,
        }),
      ),
    };
    assert.equal(forgeries.request, 'INVALID_PARAMS');
    assert.match(forgeries.submission, /Unsupported property: requestedBy/u);
    assert.match(forgeries.besideSubmission, /Unsupported property: requestedBy/u);
    assert.equal(forgeries.acceptance, 'INVALID_PARAMS');
    pass('3 a forged requestedBy is refused', forgeries);

    const rules = () => admin.call<PRRulesListResult>(Methods.PR_RULES_LIST, {});
    const before = await rules();
    assert.deepEqual([before.submissions ?? [], before.intents], [[], []]);

    // The team owner answers both requests on the Pull Requests page.
    const owner = await openBrowser();
    await shows(owner, "return !!css('.auth-secret')", 'sign-in');
    await type(owner, "css('.auth-secret')", secrets.root);
    await click(owner, "css('.auth-submit[type=submit]')");
    await shows(owner, "return !!css('.fa-main')", 'signed-in shell');
    await dismissNews(owner);
    await owner.page.evaluate("location.hash='#prs'");
    const inRequest = (id: string, find: string) =>
      `all.filter(e=>e.dataset?.requestId==='${id}').flatMap(e=>[...e.querySelectorAll('[data-testid=${find}]')]).find(shown)`;
    const other = held.requests.find(({ pr }) => pr === 2);
    assert.ok(other);
    await shows(owner, `return !!${inRequest(other.id, 'held-decline')}`, 'held requests');
    await shot(owner, 'held-requests');
    await click(owner, inRequest(other.id, 'held-include-note'));
    await click(owner, inRequest(other.id, 'held-decline'));
    await shows(owner, `return !${inRequest(other.id, 'held-decline')}`, 'declined');
    assert.deepEqual((await rules()).submissions ?? [], [], 'declining submits nothing');
    await shows(
      owner,
      `return ${inRequest(waiting.id, 'held-include-note')}?.checked===false`,
      'consent for one note does not move to the next request',
    );
    // Two teams fit, so the owner chooses. Saving that team again moves it to the end of the list.
    const select = inRequest(waiting.id, 'held-team');
    const selected = `${select}?.selectedOptions[0]?.text`;
    assert.equal(await read(owner, `return ${selected}`), 'Choose a team');
    await read(owner, `${select}.focus()`);
    await owner.page.session.call('Input.dispatchKeyEvent', { type: 'char', text: 'A' });
    await shows(owner, `return ${selected}==='App reviewers'`, 'the chosen team');
    await click(owner, inRequest(waiting.id, 'held-include-note'));
    const { team: saved } = await saveTeam('App reviewers', { id: team.id, revision: 1 });
    assert.equal(saved.revision, 2);
    await shows(
      owner,
      `return ${select}?.options[2]?.value==='${team.id}'`,
      'teams in a new order',
    );
    assert.equal(await read(owner, `return ${selected}`), 'App reviewers');
    assert.equal(
      await read(owner, `return ${inRequest(waiting.id, 'held-include-note')}.checked`),
      true,
    );
    await shot(owner, 'held-team-chosen');
    await click(owner, inRequest(waiting.id, 'held-accept'));
    await shows(cam, status('accepted'), 'Cam is told', 30_000);
    await shot(cam, 'member-request-accepted');

    const contribution = await until(async () => {
      const { intents, submissions = [] } = await rules();
      assert.equal(submissions[0]?.error, undefined, 'the accepted request was observed');
      return intents.flatMap(({ contributions }) => contributions).find((c) => c.requestedBy);
    }, 'the review names its requester');
    assert.equal(contribution.requestedBy?.principalId, `gh-${CAM}`);
    assert.equal(contribution.requestedBy?.login, 'cam-gh');
    assert.equal(contribution.requesterNote, NOTE);
    assert.equal(contribution.teamId, team.id);
    assert.equal(contribution.teamRevision, 2);
    assert.equal(contribution.ownerId, people.root);
    const { submissions = [] } = await rules();
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].accepted?.headSha, waiting.headSha);
    pass('4 a request creates no submission until accepted, and then names who asked', {
      requestedBy: contribution.requestedBy,
    });

    // Cam pairs a device from the page; the code signs in Cam and nobody else.
    await click(cam, "id('member-tab-machines')");
    await click(cam, "id('member-pair-device')");
    await shows(cam, "return !!id('member-pairing-link')", 'a pairing code');
    await shot(cam, 'member-pairing');
    const link = String(await read(cam, "return id('member-pairing-link').href"));
    const code = /[A-Za-z0-9_-]{32}(?=%22|")/u.exec(decodeURIComponent(link))?.[0];
    assert.ok(code, link);
    const device = await tokenOf({ code });
    assert.ok(device);
    const reply = await anonymous().call(Methods.AUTH_CONNECT, {
      clientKind: 'companion',
      token: device.accessToken,
    });
    assert.ok(isRecord(reply) && isRecord(reply.principal));
    assert.equal(reply.principal.id, `gh-${CAM}`);
    assert.notEqual(await refusal(tokenOf({ code })), 'accepted', 'a code works once');
    pass('a member pairs their own device from the page');

    danClient.close();
    admin.close();
    assert.deepEqual([...cam.errors, ...dan.errors, ...owner.errors], [], 'no page errors');

    // Without the gateway nobody can say that access still holds.
    await click(cam, "id('member-tab-prs')");
    await showsPRs(cam, ['acme/app#1', 'acme/app#2', 'acme/secret#3']);
    await stop(gateway);
    await showsPRs(cam, []);
    await shot(cam, 'member-disconnected');
    pass('a page that lost the gateway keeps no pull request on screen');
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
