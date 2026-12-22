// Observable Work of a chat, end to end on the built bundle: a private gateway, a parent chat and a
// child lane started by the real CLI, and a unit driven only by real `farmslot work` calls. Proves
// that the open Sessions page follows init, step, an open question, its answer, a captured proof and
// done without a reload, that Verified shows only while the proof is about the current commit, that
// the workbench row, the chat header and the switcher say the same, and that the parent, a plain
// chat without a unit, shows nothing.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-observable-work-sessions.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  env,
  log,
  open,
  resize,
  runProof,
  source,
  temporary,
  ui,
  url,
} from './lib/sessions-proof-stack.mjs';

// The gateway and every `farmslot work` call share this state root, never the operator's.
env.XDG_STATE_HOME = path.join(temporary, 'state');
delete env.OBSERVABLE_WORK_ROOT;

const STATE = `const strips=ids('observable-work').map(e=>{const r=e.shadowRoot;
    const q=n=>r.querySelector('[data-testid='+n+']');
    return {counts:text(r.querySelector('.counts')),item:text(r.querySelector('.item')),
      state:q('work-state')?.dataset.state,decision:Boolean(q('work-decision')),
      verified:Boolean(q('work-verified')),
      width:r.querySelector('.fill')?.style.width??null,
      row:text(e.closest('.dir-row,button,.native-header')).slice(0,60)};});
  const pick=id('native-session-select');
  return {strips,cards:ids('session-card-name').map(text),rows:text(id('workbench-row-list')),
    options:[...(pick?.shadowRoot?.querySelectorAll('.option')??[])].map(e=>({text:text(e),
      width:e.querySelector('.option-track span')?.style.width??null}))};`;

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );

async function prove({ call, create, page, drive }) {
  const repo = path.join(temporary, 'lane');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  const farmslot = async (...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        fileURLToPath(import.meta.resolve('tsx')),
        path.join(source, 'packages/cli/bin/farmslot.mjs'),
        '--url',
        url,
        '--json',
        ...args,
      ],
      { cwd: repo, env },
    );
    return JSON.parse(stdout).data;
  };
  const { session: parent } = await create({ name: 'Plain parent' });
  const { session: lane } = await farmslot(
    ...['chat', 'new', '--runner', 'codex', '--cwd', repo, '--name', 'Child lane'],
    ...['--parent', parent.id, '--node', 'local'],
  );
  assert.equal(lane.observableWorkGuidance, true, 'a child lane gets the rule by default');
  log('chat new --parent', 'rule on without a flag');

  await resize(page, 1280, 860, false);
  await open({ page }, '#sessions');
  const plain = await drive.reach((s) => s.cards.length >= 2, 'both chats listed');
  assert.deepEqual(plain.strips, [], 'no unit, no extra chrome');
  assert.equal(existsSync(env.XDG_STATE_HOME), false, 'observing created nothing');

  // `load` counters reset on a reload; this mark proves that every change arrives live.
  await page.evaluate('window.__sameDocument=true');
  const live = [];
  let unit;
  const follow = async (label, expected, [verb, ...args]) => {
    const since = Date.now();
    const target = unit ? [unit.id, '--if-seq', String(unit.seq)] : [];
    unit = (await farmslot('work', verb, ...target, ...args)).snapshot;
    const written = Date.now();
    const { strips } = await drive.reach(
      (s) =>
        s.strips.length === 1 &&
        Object.entries(expected).every(([key, value]) => s.strips[0][key] === value),
      label,
    );
    const [{ row: _row, ...strip }] = strips;
    live.push({ label, command: written - since, shownAfter: Date.now() - written, ...strip });
    log(label, JSON.stringify(live.at(-1)));
    await drive.shot(`row-${live.length}-${label.replaceAll(' ', '-')}`);
  };
  const quiet = { decision: false, verified: false };
  await follow('init', { ...quiet, item: 'Ship the strip', state: 'running' }, [
    ...['init', '--title', 'Ship the strip', '--total', '4', '--done', '0'],
  ]);
  await follow('step', { ...quiet, item: 'Write tests', width: '25%', state: 'running' }, [
    ...['step', '--done', '1', '--current', 'Write tests'],
  ]);
  await follow('ask', { decision: true, verified: false, state: 'blocked' }, [
    ...['put', '--ask', 'Ship today?', '--choice', 'yes=Yes', '--choice', 'no=No'],
  ]);
  await follow('answered', { ...quiet, state: 'running' }, ['resolve', 'withdraw', 'running']);
  await follow('last step', { ...quiet, width: '100%' }, ['step', '--done', '4']);
  await follow('prove', { verified: true, state: 'running' }, [
    ...['prove', '--', process.execPath, '-e', 'console.log("ok")'],
  ]);
  await follow('done', { verified: true, decision: false, state: 'done' }, [
    ...['put', '--state', 'done'],
  ]);
  assert.equal(await page.evaluate('window.__sameDocument'), true, 'never reloaded');

  const chat = (session) => `#native?sessionId=${session}&executionNodeId=local`;
  await open({ page }, chat(lane.id));
  await drive.reach((s) => s.strips.some((e) => e.verified && e.state === 'done'), 'chat header');
  await drive.shot('header');
  await open({ page }, '#sessions');
  await drive.click("id('sessions-workbench-enable-btn')");
  const bench = await drive.reach((s) => s.rows && s.strips.length === 1, 'workbench row');
  assert.equal(bench.strips[0].verified, true);
  await drive.shot('workbench');
  // The same evidence says nothing about another commit.
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'second');
  await drive.reach((s) => s.strips[0]?.verified === false, 'a new commit drops Verified');
  await drive.shot('workbench-stale-proof');
  log('new commit', 'Verified gone without a reload');

  await resize(page, 375, 812, true);
  await open({ page }, '#sessions');
  await drive.reach((s) => s.strips.length === 1, 'phone width');
  await drive.shot('phone');

  await resize(page, 1280, 860, false);
  await open({ page }, chat(parent.id));
  const bare = await drive.reach(
    (s) => s.options !== undefined && s.hash.includes(parent.id),
    'parent chat',
  );
  await drive.shot('plain-header');
  assert.deepEqual(
    bare.strips.filter((strip) => !strip.row.includes('Child lane')),
    [],
    'a plain chat has no strip',
  );

  // Only an account without farm access gets the switcher in its chat header.
  const standby = await call('principal.create', {
    subject: { type: 'service', displayName: 'Standby admin' },
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  });
  await call('credential.issue', { principalId: standby.principal.id, displayName: 'standby' });
  await call('principal.revokeRole', {
    principalId: env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID,
    role: 'admin',
    scope: { kind: 'global' },
  });
  await page.session.call('Page.navigate', { url: `${ui}/?solo=1${chat(lane.id)}` });
  await drive.click("id('native-session-select')?.shadowRoot.querySelector('.trigger')");
  const picker = await drive.reach((s) => s.options.length >= 2, 'switcher');
  await drive.shot('switcher');
  const option = (name) => picker.options.find((entry) => entry.text.includes(name));
  assert.match(option('Child lane').text, /4\/4 · Ship the strip —.*Done ?idle/);
  assert.equal(option('Child lane').width, '100%');
  assert.doesNotMatch(option('Plain parent').text, /Ship the strip/);
  assert.equal(option('Plain parent').width, null);

  log('switcher', option('Child lane').text);
  return { live };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
