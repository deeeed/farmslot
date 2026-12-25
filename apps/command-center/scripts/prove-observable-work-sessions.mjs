// Observable Work of a chat, end to end on the built bundle: a private gateway, a parent chat and a
// child lane started by the real CLI, and a unit driven only by real `farmslot work` calls. Proves
// that the open Sessions page follows init, step, an open question, its answer, a captured proof and
// done without a reload, that the Work Inspector of the open chat shows the four states of a unit
// (running, needs decision, verified with a PR, none), its tabs, its step cards and its evidence,
// and turns stale when HEAD moves, that New Chat's option reaches the created session, that Verified shows only while the proof is about the current commit, that
// the workbench row, the chat header and the switcher say the same, and that the parent, a plain
// chat without a unit, shows nothing. A second chat in the same checkout keeps its own units: they
// never appear on the first one, a finished unit shrinks to a chip once a newer turn ran, and the
// drawer's buttons open the past ones.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-observable-work-sessions.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { chat, proveHistory, sessionRoot } from './lib/observable-work-history-proof.mjs';
import {
  env,
  fixture,
  log,
  open,
  resize,
  runProof,
  source,
  temporary,
  ui,
  until,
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
      height:Math.round(e.getBoundingClientRect().height),
      bar:[...r.querySelectorAll('[role=progressbar]')].map(b=>b.ariaValueNow+'/'+b.ariaValueMax)[0]??null,
      segments:[...r.querySelectorAll('.segments span')].map(b=>b.dataset.status).join(' '),
      stale:Boolean(q('work-stale')),journal:Boolean(q('work-journal')),
      pr:text(r.querySelector('work-pr-pill')),
      row:text(e.closest('.dir-row,button,.native-header')).slice(0,60)};});
  const pick=id('native-session-select');
  const panel=id('work-inspector'),rows=n=>ids(n).map(text);
  const inspector=panel?{title:text(panel.shadowRoot.querySelector('h2')),width:Math.round(panel.getBoundingClientRect().width),
    right:Math.round(innerWidth-panel.getBoundingClientRect().right),
    units:rows('work-history-unit'),
    state:text(id('work-inspector-state')),proof:text(id('work-inspector-proof')),ask:text(id('work-inspector-ask')),
    tab:all.find(e=>e.getAttribute?.('role')==='tab'&&e.ariaSelected==='true')?.id.slice(4),
    problem:text(id('work-detail-problem')),
    steps:ids('work-step').map(e=>e.dataset.status+':'+[...e.querySelector('.step-head > span:nth-child(2)').childNodes].filter(n=>n.nodeType===3).map(n=>n.data).join('').trim()),
    open:rows('work-step-detail'),binding:text(id('work-proof-binding')),reported:text(id('work-reported-checks')),
    preview:text(id('work-artifact-preview')),git:text(id('work-git')),prs:text(id('work-prs')),
    telemetry:text(id('work-telemetry')),asks:rows('work-ask-entry'),rollOver:text(id('work-roll-over'))}:null;
  // The composer keeps its place beside the drawer, never under it.
  const beside=!panel||(id('native-message')?.getBoundingClientRect().right??0)<=panel.getBoundingClientRect().left+1;
  // How much of an element the window shows, and whether that is all of it.
  const view=e=>{const b=e?.getBoundingClientRect();return b?{height:Math.round(b.height),
    seen:Math.round(Math.min(b.bottom,innerHeight)-Math.max(b.top,0)),
    whole:b.top>=0&&b.bottom<=innerHeight+1}:null;};
  const layout={strip:view(id('work-inspector-toggle')),composer:view(id('native-message')),
    timeline:view(all.find(e=>e.classList.contains('timeline')&&e.hasAttribute('data-parent-timeline')))};
  const tabs=view(id('work-tab-health')),room=all.some(e=>e.hasAttribute?.('work-inspector-open'));
  return {strips,chip:text(id('work-chip')),inspector,tabs,room,beside,toggleShown:Boolean(id('work-inspector-toggle')),layout,toggle:id('native-observable-work')?.checked??null,cards:ids('session-card-name').map(text),rows:text(id('workbench-row-list')),
    options:[...(pick?.shadowRoot?.querySelectorAll('.option')??[])].map(e=>({text:text(e),
      width:e.querySelector('.option-track span')?.style.width??null}))};`;

// The bar's own label: the press has to land on it, not inside the strip's shadow root.
const TOGGLE = "id('work-inspector-toggle')?.querySelector('.work-bar-label')";
const tab = (name) => `id('work-tab-${name}')`;

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );

/** The strip stays a thin line, with the conversation and the message box on screen below it. */
async function proveLayout(drive, label) {
  const { layout } = await drive.reach(
    ({ layout: { strip, timeline, composer } }) =>
      strip?.height > 0 &&
      strip.height < 48 &&
      [timeline, composer].every((part) => part?.whole && part.seen > 0),
    `${label}: strip under 48px, conversation and message box on screen`,
  );
  log(`layout, ${label}`, JSON.stringify(layout));
}

/** The Work Inspector of a second unit, from its first step to a proof that HEAD left behind. */
async function proveInspector({ call, page, drive, farmslot, lane, repo }) {
  let unit;
  const live = [];
  const write = async (verb, ...args) => {
    const target = unit ? [unit.id, '--if-seq', String(unit.seq)] : [];
    unit = (await farmslot('work', verb, ...target, ...args)).snapshot;
  };
  const see = async (label, check) => {
    const since = Date.now();
    await drive.shot(`inspector-${label.replaceAll(' ', '-')}`);
    const { inspector, beside } = await drive.reach(
      (s) => s.inspector && check(s.inspector),
      label,
    );
    assert.equal(inspector.problem, '', label);
    live.push({ label, shownAfter: Date.now() - since, ...inspector });
    log(label, JSON.stringify(inspector));
    await drive.shot(`inspector-${label.replaceAll(' ', '-')}`);
    return { ...inspector, beside };
  };
  await write(
    ...['init', '--title', 'Fix the redirect', '--step', 'Reproduce it'],
    ...['--step', 'Write the fix', '--step', 'Run the tests'],
  );
  await open({ page }, chat(lane));
  await page.evaluate('window.__sameDocument=true');
  await drive.reach(
    (s) => s.strips.some((e) => e.segments === 'in_progress pending pending'),
    'segments of the named steps',
  );
  await proveLayout(drive, 'named steps');

  // 1. Running: the drawer stands beside the conversation, and a step opens to what was done in it.
  await drive.click(TOGGLE);
  const running = await see('running', (i) => i.steps.length === 3 && i.state === 'Running');
  assert.deepEqual([running.width, running.right, running.beside], [410, 0, true]);
  assert.equal(running.steps[0], 'in_progress:Reproduce it');
  await write(
    ...['step', '--step', '1', '--status', 'done', '--next', '2', '--note', 'Cookie path is wrong'],
    ...['--evidence', 'curl shows two redirects', '--file', 'src/redirect.ts'],
  );
  await drive.reach((s) => s.inspector?.steps[0] === 'done:Reproduce it', 'the drawer follows');
  await drive.click(`ids('work-step')[0].querySelector('button')`);
  const [card] = (await see('step open', (i) => i.open.length === 1)).open;
  for (const part of ['Cookie path is wrong', 'curl shows two redirects', 'src/redirect.ts'])
    assert.ok(card.includes(part), `the step card shows ${part}`);
  await drive.click(`ids('work-step')[0].querySelector('button')`);
  await drive.reach((s) => s.inspector?.open.length === 0, 'the step closes');

  // 2. Needs decision: pinned over every tab, and logged once it is answered.
  await write(
    'put',
    '--ask',
    'Keep the old path?',
    '--choice',
    'yes=Keep it',
    '--choice',
    'no=Drop it',
  );
  await drive.click(tab('health'));
  const asked = await see(
    'needs decision',
    (i) => i.ask.includes('Drop it') && i.asks.length === 1,
  );
  assert.equal(asked.state, 'Blocked');
  assert.match(asked.telemetry, /Elapsed/);
  assert.doesNotMatch(asked.telemetry, /Turns/, 'no tile for a number nobody has');
  await write('resolve', 'withdraw', 'running');
  // The longest question the format allows scrolls in place: every tab stays in reach.
  const choices = Array.from(
    { length: 12 },
    (_, index) => `k${index}=${index} ${'word '.repeat(23)}`,
  );
  await write('put', '--ask', 'Why? '.repeat(102), ...choices.flatMap((c) => ['--choice', c]));
  await resize(page, 1280, 620, false);
  await see('longest question', (i) => i.ask.includes('11 word') && i.asks.length === 2);
  await drive.reach((s) => s.tabs?.whole, 'the tabs stay below the longest question');
  await resize(page, 1280, 860, false);
  await write('resolve', 'withdraw', 'running');
  await drive.reach(
    (s) => s.inspector?.ask === '' && s.inspector.asks.length === 2,
    'the log stays',
  );

  // 3. Verified with a PR: bound to this commit, the evidence opens, and Git tells what is there.
  await call('native.session.links.update', {
    sessionId: lane.id,
    executionNodeId: 'local',
    add: {
      prs: [
        {
          host: 'github.com',
          repo: 'acme/app',
          number: 7,
          url: 'https://github.com/acme/app/pull/7',
        },
      ],
    },
  });
  await write(
    ...[
      'prove',
      '--check',
      'Redirect test',
      '--break-paths',
      '2/2',
      '--review-verdict',
      'approved',
    ],
    ...['--', process.execPath, '-e', 'console.log("redirect ok")'],
  );
  await drive.click(tab('proofs'));
  const head = git(repo, 'rev-parse', 'HEAD').toString().slice(0, 7);
  const proved = await see('verified', (i) => i.proof === `Verified @ ${head}` && i.reported);
  assert.match(proved.reported, /Redirect test.*Pass.*2\/2 caught.*Approved/);
  await drive.click("id('work-artifact-open')");
  await see('artifact', (i) => i.preview.includes('redirect ok'));
  await writeFile(path.join(repo, 'draft.txt'), 'draft\n');
  await write('put', '--note', 'Draft written');
  await drive.click(tab('git'));
  const gitTab = await see(
    'git',
    (i) => i.git.includes('draft.txt') && i.prs.includes('acme/app#7'),
  );
  assert.match(gitTab.git, new RegExp(`@ ${head}.*Unsigned.*draft\\.txt`));

  // HEAD moves: nobody wrote the unit, and the pass is gone here and in the header.
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'third');
  await drive.click(tab('proofs'));
  const stale = await see('stale', (i) => i.proof === 'Stale' && i.binding.startsWith('Stale'));
  assert.ok(stale.binding.includes(head), 'names the commit that was proved');
  await drive.reach((s) => s.strips.some((e) => e.stale && !e.verified), 'the header says stale');
  assert.equal(await page.evaluate('window.__sameDocument'), true, 'never reloaded');

  // The open tab is a link: a reload and a phone both restore it.
  await open({ page }, `${chat(lane)}&workPanel=git`);
  await see('restored', (i) => i.tab === 'git' && i.git.includes('draft.txt'));
  await resize(page, 375, 812, true);
  // All of the chat view, which is the window less the navigation rail.
  const phone = await see('phone', (i) => i.tab === 'git' && i.width < 375 && i.width > 300);
  assert.equal(phone.right, 0);
  await drive.click("id('work-inspector-close')");
  await drive.reach((s) => !s.inspector && !s.hash.includes('workPanel'), 'Hide closes it');
  await proveLayout(drive, 'named steps on a phone');
  await resize(page, 1280, 860, false);

  // Over 512 MB the Health tab leads to the replace session panel the chat already has.
  growJournal(lane.id, 513 * 1024 * 1024);
  await open({ page }, `${chat(lane)}&workPanel=health`);
  await see('large log', (i) => i.rollOver === 'Replace session');
  await drive.click("id('work-roll-over')");
  await until(
    () => drive.read("return Boolean(id('native-session-rollover'))"),
    'Replace session opens its panel',
  );
  await drive.click("id('work-inspector-close')");
  return live;
}

/** Adds journal entries that record nothing until the file has `size` bytes. */
function growJournal(id, size) {
  const file = path.join(fixture.root, 'sessions', `${id}.journal`);
  const line = `{${' '.repeat(1024 * 1024 - 3)}}\n`;
  while (statSync(file).size < size) appendFileSync(file, line);
}

/** New Chat launches without the rule until its option is ticked, and forgets it afterwards. */
async function proveToggle({ call, page, drive, cwd }) {
  const launch = async (name, ticked) => {
    const params = new URLSearchParams({ cwd, executionNodeId: 'local', custom: 'true' });
    await open({ page }, `#terminal?view=new&transport=native&${params}&runner=codex`);
    await drive.reach((s) => s.toggle === false, `${name}: option is off`);
    if (ticked) {
      await drive.click("id('native-observable-work')");
      await drive.reach((s) => s.toggle === true, `${name}: option is on`);
      await drive.shot('new-chat-on');
    }
    await drive.type("id('native-session-name-input')", name);
    await drive.type("id('native-prompt')", 'hello');
    await drive.click("id('native-create')");
    await drive.reach((s) => s.hash.includes('sessionId='), `${name}: started`);
    const { sessions } = await call('native.session.list', {});
    return sessions.find((session) => session.name === name);
  };
  const plain = await launch('New plain chat', false);
  const observed = await launch('New observed chat', true);
  assert.equal(plain.observableWorkGuidance, undefined, 'no rule unless asked');
  assert.equal(observed.observableWorkGuidance, true, 'the option asks for the rule');
  log('new chat', 'the option alone turns the rule on');
}

async function prove({ call, create, page, drive }) {
  const repo = path.join(temporary, 'lane');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  // A chat's agent gets this root in its environment; these calls stand in for that agent.
  const farmslotIn =
    (session) =>
    async (...args) => {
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
        {
          cwd: repo,
          env: session ? { ...env, OBSERVABLE_WORK_ROOT: sessionRoot(session) } : env,
        },
      );
      return JSON.parse(stdout).data;
    };
  // Refused until the native host is up, which takes a while on a loaded machine.
  const { session: parent } = await until(() => create({ name: 'Plain parent' }), 'chat', 90_000);
  const { session: lane } = await farmslotIn()(
    ...['chat', 'new', '--runner', 'codex', '--cwd', repo, '--name', 'Child lane'],
    ...['--parent', parent.id, '--node', 'local'],
  );
  assert.equal(lane.observableWorkGuidance, true, 'a child lane gets the rule by default');
  log('chat new --parent', 'rule on without a flag');
  const farmslot = farmslotIn(lane);

  await resize(page, 1280, 860, false);
  await open({ page }, '#sessions');
  const plain = await drive.reach((s) => s.cards.length >= 2, 'both chats listed');
  assert.deepEqual(plain.strips, [], 'no unit, no extra chrome');
  // Other tools the gateway probes, like opencode, may keep their own state beside it.
  const units = path.join(env.XDG_STATE_HOME, 'observable-work');
  assert.equal(existsSync(units), false, 'observing created nothing');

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
    assert.ok(strip.height < 48, 'a chat row is not stretched');
    live.push({ label, command: written - since, shownAfter: Date.now() - written, ...strip });
    log(label, JSON.stringify(live.at(-1)));
    await drive.shot(`row-${live.length}-${label.replaceAll(' ', '-')}`);
  };
  const quiet = { decision: false, verified: false };
  await follow('init', { ...quiet, item: 'Ship the strip', state: 'running' }, [
    ...['init', '--title', 'Ship the strip', '--total', '4', '--done', '0'],
  ]);
  await follow('step', { ...quiet, item: 'Write tests', bar: '1/4', state: 'running' }, [
    ...['step', '--done', '1', '--current', 'Write tests'],
  ]);
  await follow('ask', { decision: true, verified: false, state: 'blocked' }, [
    ...['put', '--ask', 'Ship today?', '--choice', 'yes=Yes', '--choice', 'no=No'],
  ]);
  await follow('answered', { ...quiet, state: 'running' }, ['resolve', 'withdraw', 'running']);
  await follow('last step', { ...quiet, bar: '4/4' }, ['step', '--done', '4']);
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
  await proveLayout(drive, 'counts only');
  await drive.shot('header');
  await open({ page }, '#sessions');
  await drive.click("id('sessions-workbench-enable-btn')");
  const bench = await drive.reach((s) => s.rows && s.strips.length === 1, 'workbench row');
  assert.equal(bench.strips[0].verified, true);
  assert.ok(bench.strips[0].height < 48, 'a workbench row is not stretched');
  await drive.shot('workbench');
  // The same evidence says nothing about another commit.
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'second');
  await drive.reach(
    (s) => s.strips[0]?.stale && !s.strips[0].verified,
    'a new commit turns it stale',
  );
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
  assert.deepEqual([bare.toggleShown, bare.inspector], [false, null], 'and no Work Inspector');

  live.push(...(await proveInspector({ call, page, drive, farmslot, lane, repo })));
  await proveHistory({ call, page, drive, farmslotIn, lane, repo });
  const elsewhere = path.join(temporary, 'new-chats');
  mkdirSync(elsewhere);
  await proveToggle({ call, page, drive, cwd: elsewhere });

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
  assert.match(option('Child lane').text, /1\/3 · Write the fix —.*Running/);
  assert.equal(option('Child lane').width, '33%');
  assert.doesNotMatch(option('Plain parent').text, /Fix the redirect/);
  assert.equal(option('Plain parent').width, null);

  log('switcher', option('Child lane').text);

  // One view serves every chat here: a chat without a unit takes back the room of the drawer.
  const choose = (name) =>
    drive.click(
      `[...id('native-session-select').shadowRoot.querySelectorAll('.option')].find(e=>text(e).includes('${name}'))`,
    );
  await choose('Child lane');
  await drive.click(TOGGLE);
  await drive.reach((s) => s.inspector && s.room, 'the drawer has its room');
  await drive.click("id('native-session-select')?.shadowRoot.querySelector('.trigger')");
  await choose('Plain parent');
  await drive.reach(
    (s) => s.layout.composer && !s.toggleShown && !s.inspector && !s.room,
    'a plain chat keeps no room',
  );
  log('plain chat', 'the room of the drawer is given back');
  await drive.click("id('native-new')");

  // Here one view serves every chat, so only the launch itself can have cleared the choice.
  await drive.reach((s) => s.toggle === false, 'New session: option is off');
  await drive.click("id('native-observable-work')");
  await drive.reach((s) => s.toggle === true, 'New session: option is on');
  await drive.type("id('native-prompt')", 'hello');
  await drive.click("id('native-create')");
  await drive.reach((s) => s.toggle === null, 'New session: started');
  await drive.click("id('native-new')");
  await drive.reach((s) => s.toggle === false, 'the next New session starts with the option off');
  log('new session', 'the option is forgotten after a launch');
  return { live };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
