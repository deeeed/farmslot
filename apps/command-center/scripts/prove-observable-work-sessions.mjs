// Observable Work of a chat, end to end on the built bundle: a private gateway, a parent chat and a
// child lane started by the real CLI, and a unit driven only by real `farmslot work` calls. Proves
// that the open Sessions page follows init, step, an open question, its answer, a captured proof and
// done without a reload, that named steps show as a checklist in the open chat's header and follow
// each `work step`, that New Chat's option reaches the created session, that Verified shows only while the proof is about the current commit, that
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
      height:Math.round(e.getBoundingClientRect().height),
      width:r.querySelector('.fill')?.style.width??null,
      row:text(e.closest('.dir-row,button,.native-header')).slice(0,60)};});
  const pick=id('native-session-select');
  const list=id('observable-work-checklist')?.shadowRoot;
  const popover=list?.querySelector('[data-testid=work-steps]');
  const checklist=popover?{counts:text(list.querySelector('[data-testid=observable-work]').shadowRoot.querySelector('.counts')),
    open:popover.matches(':popover-open'),
    gap:Math.round(popover.getBoundingClientRect().top-list.host.getBoundingClientRect().bottom),
    expanded:list.querySelector('[data-testid=work-steps-toggle]').getAttribute('aria-expanded'),
    steps:[...popover.querySelectorAll('li')].map(e=>e.dataset.status+':'+text(e.querySelector('.title')))}:null;
  // How much of an element the window shows, and whether that is all of it.
  const view=e=>{const b=e?.getBoundingClientRect();return b?{height:Math.round(b.height),
    seen:Math.round(Math.min(b.bottom,innerHeight)-Math.max(b.top,0)),
    whole:b.top>=0&&b.bottom<=innerHeight+1}:null;};
  const layout={strip:view(id('observable-work-checklist')),composer:view(id('native-message')),
    timeline:view(all.find(e=>e.classList.contains('timeline')&&e.hasAttribute('data-parent-timeline')))};
  return {strips,checklist,layout,toggle:id('native-observable-work')?.checked??null,cards:ids('session-card-name').map(text),rows:text(id('workbench-row-list')),
    options:[...(pick?.shadowRoot?.querySelectorAll('.option')??[])].map(e=>({text:text(e),
      width:e.querySelector('.option-track span')?.style.width??null}))};`;

// A press on the strip's own text, inside the checklist's button.
const STRIP_TEXT = `ids('observable-work').find(e=>
  e.getRootNode().host?.dataset?.testid==='observable-work-checklist')
  ?.shadowRoot.querySelector('.item')`;

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );

const chat = (session) => `#native?sessionId=${session.id}&executionNodeId=local`;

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

async function pressEscape(page) {
  for (const type of ['keyDown', 'keyUp'])
    await page.session.call('Input.dispatchKeyEvent', {
      type,
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
}

/** A second unit, with named steps, followed in the open chat's header. */
async function proveChecklist({ page, drive, farmslot, lane }) {
  let unit;
  const live = [];
  const follow = async (label, steps, [verb, ...args]) => {
    const target = unit ? [unit.id, '--if-seq', String(unit.seq)] : [];
    unit = (await farmslot('work', verb, ...target, ...args)).snapshot;
    const written = Date.now();
    const { checklist } = await drive.reach(
      (s) => JSON.stringify(s.checklist?.steps) === JSON.stringify(steps),
      label,
    );
    live.push({ label, shownAfter: Date.now() - written, ...checklist });
    log(label, JSON.stringify(live.at(-1)));
    await drive.shot(`checklist-${label.replaceAll(' ', '-')}`);
    return checklist;
  };
  await open({ page }, chat(lane));
  await page.evaluate('window.__sameDocument=true');
  await follow(
    'earlier unit',
    ['in_progress:Look around'],
    [...['init', '--title', 'Find the cause', '--step', 'Look around']],
  );
  await drive.click(STRIP_TEXT);
  await drive.reach((s) => s.checklist?.open, 'the earlier list opens');
  unit = undefined;
  const first = await follow(
    'named steps',
    ['in_progress:Reproduce it', 'pending:Write the fix', 'pending:Run the tests'],
    [
      ...['init', '--title', 'Fix the redirect', '--step', 'Reproduce it'],
      ...['--step', 'Write the fix', '--step', 'Run the tests'],
    ],
  );
  await proveLayout(drive, 'named steps');
  assert.equal(first.open, false, 'another unit starts with a closed list');
  await drive.click(STRIP_TEXT);
  await drive.reach((s) => s.checklist?.open && s.checklist.expanded === 'true', 'checklist opens');
  await drive.shot('checklist-open');
  const second = await follow(
    'next step',
    ['done:Reproduce it', 'in_progress:Write the fix', 'pending:Run the tests'],
    ['step', '--step', '1', '--status', 'done', '--next', '2'],
  );
  assert.equal(second.open, true, 'an update keeps the list open');
  assert.equal(second.gap, 2, 'the list sits right under the strip');
  await follow(
    'failed step',
    ['done:Reproduce it', 'failed:Write the fix', 'in_progress:Run the tests'],
    ['step', '--step', '2', '--status', 'failed', '--next', '3'],
  );
  await follow(
    'skipped step',
    ['done:Reproduce it', 'failed:Write the fix', 'skipped:Run the tests'],
    ['step', '--step', '3', '--status', 'skipped'],
  );
  assert.equal(live.at(-1).counts, '2/3', 'skipped work is finished, failed work is not');
  await pressEscape(page);
  await drive.reach((s) => s.checklist?.open === false, 'Escape closes the checklist');
  assert.equal(await page.evaluate('window.__sameDocument'), true, 'never reloaded');
  await resize(page, 375, 812, true);
  await open({ page }, chat(lane));
  await drive.click(STRIP_TEXT);
  await drive.reach((s) => s.checklist?.open && s.checklist.gap === 2, 'checklist at phone width');
  await drive.shot('checklist-phone');
  await proveLayout(drive, 'named steps on a phone');
  await resize(page, 1280, 860, false);
  return live;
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
  assert.equal(bare.checklist, null, 'a plain chat has no checklist');

  live.push(...(await proveChecklist({ page, drive, farmslot, lane })));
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
  assert.match(option('Child lane').text, /2\/3 · Fix the redirect —.*Running ?idle/);
  assert.equal(option('Child lane').width, '67%');
  assert.doesNotMatch(option('Plain parent').text, /Fix the redirect/);
  assert.equal(option('Plain parent').width, null);

  log('switcher', option('Child lane').text);

  // Here one view serves every chat, so only the launch itself can have cleared the choice.
  await pressEscape(page);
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
