// What a parent chat hears about its child chats, and the PRs a chat opens, end to end: a private
// gateway, chats on the fixture runner, the real CLI and a gateway that is stopped and started again.
// Proves that a child that ends its turn in silence sends its parent one message, also when the turn
// ends or the gateway stops halfway, that a child that reports with `chat send --parent` or was
// started with `--no-parent-notify` sends none, that a PR printed by `gh pr create` and an open PR of
// the chat's branch are linked as created without a link call, that a removed one stays removed, and
// that the Sessions page shows the pills newest first.
// Each row of the quiet rollup table and the 30 minute stall check is in lib/child-rollup-proof.mjs.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-child-callbacks.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { proveRollup } from './lib/child-rollup-proof.mjs';
import {
  env,
  fixture,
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

// The sweep that settles children belongs to an orchestrating gateway. The farm is empty: it has no
// project, slot or run to act on.
delete env.FARMSLOT_DISABLE_ORCHESTRATION;
// Its cached PR list, which this proof writes, is never the checkout's.
env.FARMSLOT_DIR = path.join(temporary, 'farm');
mkdirSync(env.FARMSLOT_DIR);

// The fixture runner opens a PR when told to, as a Codex turn that ran `gh pr create` reports it.
const runner = path.join(fixture.cwd, 'codex');
const DONE = "child.kill(); fs.appendFileSync('effects',text+'\\n');";
const script = readFileSync(runner, 'utf8');
const ENDS = '} else timer=setTimeout(()=>{complete();},600);';
const ASKS = "if(text==='approval')";
for (const part of [DONE, ENDS, ASKS])
  assert.ok(script.includes(part), 'the fixture runner ends a turn where this proof expects it');
writeFileSync(
  runner,
  script
    .replace(
      DONE,
      `${DONE}
   const pr=/open-pr (\\S+)/.exec(text);
   if(pr) send({method:'item/completed',params:{threadId:thread,item:{id:'gh',type:'commandExecution',command:'gh pr create --fill',status:'completed',exitCode:0,aggregatedOutput:'Creating pull request\\n'+pr[1]+'\\n'}}});`,
    )
    .replace(
      ASKS,
      `if(text==='question') {send({id:9,method:'item/tool/requestUserInput',params:{threadId:thread,questions:[{id:'q',question:'Which one?'}]}});return;}
  ${ASKS}`,
    )
    // A held turn ends once its `release` file exists: after a report, or while the gateway is down.
    .replace(
      ENDS,
      `} else if(text==='break it') {
   child.kill(); send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'failed',error:{message:'fixture failure'}}}});
  } else if(text.startsWith('held')) {
   timer=setInterval(()=>{if(!fs.existsSync('release-'+text))return;clearInterval(timer);complete();},20);
  ${ENDS}`,
    ),
);

const STATE = `const rows=all.filter(e=>e.dataset?.workbenchRow&&shown(e));
  return {rows:rows.map(e=>({title:text(e.querySelector('.wb-row-title')),
    prs:[...e.querySelectorAll('.wb-row-meta > span')].map(text).filter(t=>/^#\\d/.test(t))}))};`;

const received = (file = 'inputs') => {
  try {
    return readFileSync(path.join(fixture.cwd, file), 'utf8').trim().split('\n');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};
const release = (text) => writeFileSync(path.join(fixture.cwd, `release-${text}`), '');
/** Messages about `name` that reached the runner of any chat. */
const wakes = (name) => received().filter((line) => line.startsWith(`[from: ${name} | `));
/** A second message would arrive with the next change or sweep; this outlasts several changes. */
const settled = () => delay(2_500);

const linksDir = path.join(path.dirname(fixture.root), 'native-session-links/records');
function linksFile(id) {
  const names = readdirSync(linksDir);
  const name = names.find((entry) => entry.startsWith(id));
  assert.ok(name, `a links record of ${id} among ${names.join(' ')}`);
  return path.join(linksDir, name);
}
const linksOf = (id) => JSON.parse(readFileSync(linksFile(id), 'utf8'));

/** The id the gateway gives a turn's message, which the parent's host already knows. */
const commandIdOf = (id, turn) =>
  `child-settled-${createHash('sha256').update(`local\0${id}\0${turn}`).digest('hex').slice(0, 24)}`;

/** Each call is a process of its own: no more than these at once, however many cases run. */
let free = 6;
const queue = [];
async function inTurn(work) {
  if (free) free -= 1;
  else await new Promise((resolve) => queue.push(resolve));
  try {
    return await work();
  } finally {
    const next = queue.shift();
    if (next) next();
    else free += 1;
  }
}

/** The CLI as an agent inside `session` runs it. */
const cli = (args, scope) => inTurn(() => runCli(args, scope));
function runCli(args, { session, input, workRoot } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [
        ...['--import', fileURLToPath(import.meta.resolve('tsx'))],
        path.join(source, 'packages/cli/bin/farmslot.mjs'),
        ...['--url', url, '--json', ...args],
      ],
      {
        cwd: fixture.cwd,
        env: session
          ? {
              ...env,
              FARMSLOT_NATIVE_SESSION_ID: session,
              FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'local',
              ...(workRoot ? { OBSERVABLE_WORK_ROOT: workRoot } : {}),
            }
          : env,
      },
      (error, stdout, stderr) =>
        error
          ? reject(Object.assign(new Error(`${error.message}\n${stdout}${stderr}`), { stdout }))
          : resolve(JSON.parse(stdout).data),
    );
    child.stdin.end(input ?? '');
  });
}

async function proveWakes({ call, parent, child, results, seedPrList }) {
  const links = { linksOf, linksDir };
  const table = proveRollup({ call, parent, child, cli, wakes, received, release, ...links });
  // Its failure is thrown where it is awaited, below.
  table.catch(() => {});
  // 1. Silent and idle: one message, with the last words and a link.
  const silent = await child('silent');
  await cli(['chat', 'send', silent.id, '--message', 'do the work']);
  await until(() => wakes('silent').length, 'the parent hears about a silent child');
  await settled();
  const [first, ...more] = wakes('silent');
  assert.deepEqual(more, [], 'one message for one turn');
  assert.match(first, /^\[from: silent \| idle\] silent \(/);
  assert.match(first, /Last message: "x{20,}/);
  assert.ok(first.includes('farmslot://view/#native?sessionId='), first);
  await until(() => !linksOf(silent.id).settlement.wakes, 'the sent message is forgotten');
  results.wake = first;
  log('silent child', first.slice(0, 120));

  // A failed turn leaves the chat ready for input, and a PR opened in the turn is named.
  const broken = await child('broken');
  await cli(['chat', 'send', broken.id, '--message', 'break it']);
  const opener = await child('opener');
  await cli(['chat', 'send', opener.id, '--message', `open-pr ${PR(201)}`]);
  await until(() => wakes('broken').length && wakes('opener').length, 'both are told');
  assert.match(wakes('broken')[0], /^\[from: broken \| failed\]/);
  assert.ok(wakes('opener')[0].includes(`PRs: ${PR(201)}`), wakes('opener')[0]);
  log('failed turn, opened PR', 'both named');

  // 2. It reports itself: the gateway finds the parent and stays silent.
  const reporter = await child('reporter');
  await cli(['chat', 'send', reporter.id, '--message', 'held work']);
  const sent = await cli(['chat', 'send', '--parent', '--queue', '--message-file', '-'], {
    session: reporter.id,
    input: 'All done.\n',
  });
  assert.equal(sent.target.sessionId, parent.id, 'the gateway resolved the parent');
  await until(() => received().includes('[from: reporter] All done.'), 'the report arrives');
  release('held work');
  const muted = await child('muted', '--no-parent-notify');
  assert.equal(linksOf(muted.id).hierarchy.parentNotify, false, 'the opt-out is stored');
  await cli(['chat', 'send', muted.id, '--message', 'quiet work']);
  await until(() => linksOf(reporter.id).settlement?.settledTurn, 'its turn is settled');
  await until(() => received('effects').includes('quiet work'), 'the muted child ended its turn');
  await settled();
  assert.deepEqual([wakes('reporter'), wakes('muted')], [[], []], 'no message about either');
  // The next turn is a new one: silence again tells the parent.
  await cli(['chat', 'send', reporter.id, '--message', 'more work']);
  await until(() => wakes('reporter').length === 1, 'a later silent turn is told');
  for (const [args, session] of [
    [['chat', 'send', parent.id, '--parent', '--message', 'x'], silent.id],
    [['chat', 'send', '--parent', '--message', 'x'], undefined],
    [['chat', 'send', '--parent', '--message', 'x'], parent.id],
  ])
    await assert.rejects(cli(args, { session }), args.join(' '));
  log('reporting child', 'parent resolved by the gateway, no second message');

  const rollup = await table;

  // 3. The turn ends while the gateway is down: told once after it is back.
  const across = await child('across');
  const unsent = await child('unsent');
  await cli(['chat', 'send', across.id, '--message', 'held restart']);
  // No sweep has to see the turn run: the input was noted before it went out.
  assert.ok(linksOf(across.id).settlement.input ?? linksOf(across.id).settlement.openTurn);
  await stopGateway();
  release('held restart');
  await until(() => received('effects').includes('held restart'), 'the turn ends meanwhile');
  assert.deepEqual(wakes('across'), []);
  // As if the gateway had died between sending a message and forgetting it, and before sending one.
  const { settledTurn } = linksOf(silent.id).settlement;
  const wake = (commandId, text) => ({ commandId, text, at: new Date().toISOString() });
  const edit = (id, change) =>
    writeFileSync(linksFile(id), JSON.stringify({ ...linksOf(id), ...change(linksOf(id)) }));
  const put = (id, settlement) => edit(id, () => ({ settlement }));
  rollup.age(edit);
  put(silent.id, { settledTurn, wakes: [wake(commandIdOf(silent.id, settledTurn), first)] });
  put(unsent.id, {
    settledTurn: '',
    openTurn: 'unread by any gateway',
    wakes: [wake('child-settled-one', '[from: unsent | idle] turn one')],
    // Its own report, forwarded but never confirmed: the last turn is reported, not silent.
    reports: [{ commandId: 'report-two', turn: 'unread', text: '[from: unsent | report] two' }],
  });
  seedPrList();
  await startGateway();
  await until(() => wakes('across').length, 'the turn that ended meanwhile is told', 60_000);
  await until(() => wakes('unsent').length === 2, 'unsent messages go out', 60_000);
  await until(() => !linksOf(silent.id).settlement.wakes, 'the repeated send is settled', 60_000);
  await settled();
  assert.deepEqual(
    [wakes('across').length, wakes('unsent').length, wakes('silent').length],
    [1, 2, 1],
    'nothing dropped, nothing doubled',
  );
  results.restart = { across: wakes('across'), silent: wakes('silent').length };
  log('gateway restart', 'one message each');
  results.rollup = await rollup.proveStall();
}

let branchPrOpenedAt;
const PR = (number) => `https://github.com/acme/app/pull/${number}`;

/** The farm's PR list as the gateway last collected it: one PR of the chat's branch, one merged. */
function seedPrList() {
  const at = new Date().toISOString();
  const row = (pr, extra) => ({
    ...{ pr, title: `PR ${pr}`, summary: null, repo: 'acme/app', headRef: 'feat/pills' },
    ...{ project: 'app', slot: null, session: null, checks: [], botComments: [] },
    ...{ checkSummary: { passed: 0, failed: 0, pending: 0, skipped: 0, total: 0 } },
    ...{ allPassed: true, anyFailed: false, failedNames: [], actionableBotComments: [] },
    ...{ prState: 'OPEN', merged: false, createdAt: branchPrOpenedAt, ...extra },
  });
  const prs = [
    row(103),
    row(101, { prState: 'MERGED', merged: true }),
    row(50, { createdAt: '2020-01-01T00:00:00.000Z' }),
  ];
  const cache = path.join(env.FARMSLOT_DIR, '.farm-cache');
  mkdirSync(cache, { recursive: true });
  // Marked as just attempted, so this gateway does not replace it with GitHub's answer.
  writeFileSync(
    path.join(cache, 'pr-list.json'),
    JSON.stringify({ version: 1, fetchedAt: at, attemptedAt: Date.now() + 600_000, prs }),
  );
}

async function provePills({ call, page, drive, results }, restart) {
  const repo = path.join(temporary, 'lane');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=p', '-c', 'user.email=p@example.org', ...args], {
      cwd: repo,
    });
  git('init', '-q', '-b', 'feat/pills');
  git('remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first');
  const { session } = await cli([
    'chat',
    'new',
    '--runner',
    'codex',
    '--node',
    'local',
    '--cwd',
    repo,
    '--name',
    'pills',
  ]);
  const pills = (label, ...expected) =>
    drive
      .reach(
        (s) => String(s.rows.find((row) => row.title === 'pills')?.prs) === String(expected),
        label,
        60_000,
      )
      .then(() => {
        results.pills.push({ label, shown: expected });
        log(label, expected.join(' '));
      });
  await resize(page, 1280, 860, false);
  await open({ page }, '#sessions');
  await drive.click("id('sessions-workbench-enable-btn')");
  await pills('no PR yet');
  await page.evaluate('window.__sameDocument=true');
  const openPr = (number) =>
    cli(['chat', 'send', session.id, '--message', `open-pr ${PR(number)}`]);
  await openPr(101);
  await pills('gh pr create links the PR', '#101');
  await call('native.session.links.update', {
    ...{ sessionId: session.id, executionNodeId: 'local' },
    add: { prs: [{ host: 'github.com', repo: 'acme/app', number: 90, url: PR(90) }] },
  });
  await pills('a PR that is only named comes after', '#101', '#90');
  branchPrOpenedAt = new Date().toISOString();
  await openPr(102);
  await pills('the newest one is first', '#102', '#101', '#90');
  assert.equal(await page.evaluate('window.__sameDocument'), true, 'never reloaded');
  const stored = linksOf(session.id).workLinks.prs;
  assert.deepEqual(
    stored.map(({ number, role, source }) => [number, role ?? null, source]),
    [
      [101, 'created', 'auto'],
      [90, null, 'manual'],
      [102, 'created', 'auto'],
    ],
  );
  await drive.shot('pills');

  await restart();

  await open({ page }, '#sessions');
  // A row shows three; the merged one is the fourth until one is removed.
  await pills('an open PR of the branch, and the merged one last', '#103', '#102', '#90');
  const links = {
    ...{ sessionId: session.id, executionNodeId: 'local' },
    remove: { prs: [{ repo: 'acme/app', number: 102 }] },
  };
  // The restart closed this proof's own connection; the CLI opens one per call.
  await cli(['rpc', 'native.session.links.update', JSON.stringify(links)]);
  await pills('a removed PR', '#103', '#90', '#101');
  await openPr(102);
  await until(
    () => readFileSync(path.join(repo, 'effects'), 'utf8').split('102').length === 3,
    'the same PR is printed again',
  );
  await settled();
  await pills('stays removed', '#103', '#90', '#101');
  await drive.shot('pills-after-restart');
}

async function prove({ client, call, create, page, drive }) {
  const { session: parent } = await until(() => create({ name: 'lead' }), 'chat', 90_000);
  const child = async (name, ...flags) =>
    (
      await cli([
        ...['chat', 'new', '--runner', 'codex', '--node', 'local', '--cwd', fixture.cwd],
        ...['--name', name, '--parent', parent.id, ...flags],
      ])
    ).session;
  const results = { pills: [] };
  await provePills({ call, page, drive, results }, () =>
    proveWakes({ call, parent, child, results, seedPrList }),
  );
  assert.ok(client);
  return results;
}

await runProof(
  fileURLToPath(new URL('./prove-child-callbacks-fixture.mts', import.meta.url)),
  STATE,
  prove,
);
