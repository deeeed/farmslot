// The last machine and recent folders that CLI Terminal and New Chat share, on a private gateway
// with two node daemons, a real tmux server and the fixture runner. Every step is a real click or
// key. Run it against the built bundle:
//   yarn --cwd apps/command-center/ui build
//   FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-launch-memory.mjs
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';

import { addSecondPool, OTHER, withSecondNode } from './lib/second-node.mjs';
import {
  fixture,
  log,
  open,
  resize,
  runProof,
  temporary,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';

const HERE = hostname();
const FORM = '#terminal?view=new&transport=tmux';
const CHAT = '#terminal?view=new&transport=native';
const folders = ['alpha', 'beta'].map((name) => path.join(temporary, 'work', name));
const [alpha, beta] = folders;
for (const folder of folders) mkdirSync(folder, { recursive: true });
addSecondPool([
  {
    id: 'proof-b-1',
    enabled: true,
    mode: 'manual',
    session: 'proof-b-1',
    repo: path.join(temporary, 'slot-b'),
  },
]);

const STATE = `const choices=(name)=>all.filter(e=>e.tagName==='BUTTON'&&e.dataset?.testid?.startsWith(name+'-')&&e.dataset.choiceValue&&shown(e))
    .map(e=>e.dataset.choiceValue+(e.getAttribute('aria-pressed')==='true'?'*':'')+(e.disabled?'!':''));
  const field=id('terminal-launch-cwd'),trigger=id('native-workspace-trigger');
  return {
    machines:all.filter(e=>e.dataset?.testid?.startsWith('terminal-launch-machine-')&&e.tagName==='BUTTON'&&shown(e))
      .map(e=>e.textContent.trim()+(e.getAttribute('aria-pressed')==='true'?'*':'')),
    cwd:field?.value??null,
    recents:all.filter(e=>e.classList?.contains('recent-folder')&&shown(e))
      .map(e=>e.dataset.folderPath+(e.getAttribute('aria-pressed')==='true'?'*':'')),
    home:id('terminal-launch-home')?.getAttribute('aria-pressed')??null,
    notice:all.find(e=>e.classList?.contains('notice')&&shown(e))?.textContent.trim()??'',
    chat:trigger?text(trigger):null,
    chips:all.filter(e=>e.classList?.contains('root-chip')&&shown(e)).map(e=>e.title),
    nodes:choices('native-launch-node'),
    approvals:choices('native-approval-mode'),
    runners:choices('review-dispatch-runner').map(r=>r.replace('*','')),
    filter:all.find(e=>e.dataset?.nodePill&&e.getAttribute('aria-pressed')==='true'&&shown(e))?.dataset.nodePill??null,
    session:Boolean(id('native-message')&&shown(id('native-message'))),
    startable:Boolean(id('terminal-create')&&!id('terminal-create').disabled),
  };`;

const MACHINE = (name) => `id('terminal-launch-machine-${name}')`;
const RECENT = (folder) =>
  `all.find(e=>e.dataset?.folderPath===${JSON.stringify(folder)}&&shown(e))`;
const sorted = [HERE, OTHER];
const pressed = (name, state) =>
  state.machines.length === 2 &&
  state.machines.every((m) => m.endsWith('*') === (m === `${name}*`));

const panes = () =>
  tmux('list-panes', '-a', '-F', '#{session_name} #{pane_current_path}')
    .split('\n')
    .filter((line) => line.startsWith('cc-terminal-'))
    .map((line) => line.slice(line.indexOf(' ') + 1));

async function prove({ call, client, create, page, drive }) {
  // The first chat starts the native host. The page waits 15 s for one, a busy machine needs more.
  await until(() => create(), 'the native host', 180_000);
  await resize(page, 1280, 860, false);
  const result = await withSecondNode(call, () => steps({ call, client, page, drive }));
  // The second node is gone now: its button stays, disabled and saying so.
  await open({ page }, CHAT);
  await drive.reach((s) => s.nodes.join() === `local*,${OTHER}!`, 'a node that left', 60_000);
  assert.match(await drive.read(`return text(id('native-launch-node-${OTHER}'));`), /unavailable/);
  await drive.shot('7-node-gone');
  return result;
}

/** The node buttons over the folder bar and the tool approvals, each a single press. */
async function proveNodeButtons({ page, drive, name, key }) {
  const { click, reach, read, shot } = drive;
  const param = (state, key) => new URLSearchParams(state.hash.split('?')[1]).get(key);
  const first = await reach((s) => s.nodes.join() === `local*,${OTHER}`, 'both nodes', 120_000);
  assert.ok(first.runners.includes('codex'), 'the runners are listed');
  assert.ok(!first.runners.includes('claude-acp'), 'claude-acp is gone');
  assert.equal(await read("return text(id('native-launch-node-local'));"), HERE);
  await click(`id('native-launch-node-${OTHER}')`);
  const there = await reach((s) => s.nodes.join() === `local,${OTHER}*`, 'one press switches node');
  assert.equal(param(there, 'executionNodeId'), OTHER);
  assert.equal(param(there, 'cwd'), alpha, 'the folder last used there');
  await shot('4-node-buttons');
  await click("id('native-workspace-trigger')");
  await click("id('native-tab-workspaces')");
  await reach((s) => s.filter === OTHER, 'the picker opens on that node');
  await click("all.find(e=>e.getAttribute?.('aria-label')==='Close'&&shown(e))");
  await click("id('native-launch-node-local')");
  await reach(
    (s) => s.chat?.includes(name) && param(s, 'executionNodeId') === 'local',
    'and back, to its own folder',
  );

  const color = () =>
    read("return getComputedStyle(id('native-approval-mode-bypass')).borderTopColor;");
  await reach((s) => s.approvals.join() === 'ask,bypass*', 'the default');
  const warned = await color();
  await click("id('native-approval-mode-ask')");
  await reach(
    (s) => s.approvals.join() === 'ask*,bypass' && param(s, 'approvalMode') === 'ask',
    'Ask',
  );
  // The border fades between colors, so wait for it to leave the warning tint.
  await until(async () => (await color()) !== warned, 'only a chosen Bypass is tinted');
  await click("id('native-approval-mode-bypass')");
  await reach((s) => s.approvals.join() === 'ask,bypass*' && !param(s, 'approvalMode'), 'Bypass');
  assert.equal(await read("return all.filter(e=>e.tagName==='SELECT'&&shown(e)).length;"), 0);
  // Keys pick in the group that has the focus, and are plain text in the prompt.
  await key('ArrowLeft', 'ArrowLeft', 37);
  await reach((s) => s.approvals.join() === 'ask*,bypass', 'an arrow picks Ask');
  await key('2', 'Digit2', 50, '2');
  await reach((s) => s.approvals.join() === 'ask,bypass*', 'and 2 picks Bypass');
  // Tab to the other button, then the arrow back: it goes to Ask, not on to Bypass.
  await click("id('native-approval-mode-ask')");
  await reach((s) => s.approvals.join() === 'ask*,bypass', 'Ask again');
  await key('Tab', 'Tab', 9);
  await key('ArrowLeft', 'ArrowLeft', 37);
  await until(
    () => read("return id('native-approval-mode-ask').matches(':focus');"),
    'the arrow moves back to Ask',
  );
  const kept = await reach((s) => s.approvals.length === 2, 'the approvals after the arrow');
  assert.equal(kept.approvals.join(), 'ask*,bypass', 'and never picks Bypass');
  await click("id('native-approval-mode-bypass')");
  await reach((s) => s.approvals.join() === 'ask,bypass*', 'Bypass again');
  await click("id('native-prompt')");
  await key('1', 'Digit1', 49, '1');
  await until(() => read("return id('native-prompt').value==='1';"), 'the prompt gets the number');
  const typed = await reach((s) => s.nodes.length === 2, 'the form after typing');
  assert.deepEqual([typed.approvals.join(), typed.nodes[0]], ['ask,bypass*', 'local*']);
  await key('Backspace', 'Backspace', 8);
  await click("id('native-launch-node-local')");
  await key('ArrowRight', 'ArrowRight', 39);
  await reach((s) => s.nodes.join() === `local,${OTHER}*`, 'an arrow switches node');
  await key('1', 'Digit1', 49, '1');
  await reach((s) => s.nodes.join() === `local*,${OTHER}`, 'and 1 switches back');

  await resize(page, 375, 812, true);
  await shot('4-node-buttons-phone');
  await resize(page, 1280, 860, false);
  log('node buttons and tool approvals');
}

async function steps({ call, page, drive }) {
  const { click, reach, read, shot, type } = drive;
  const memory = async () => (await call('operator.prefs.get', {})).preferences['launch.memory'];
  const saved = (check, label) => until(async () => check(await memory()), label);
  const key = async (name, code, windowsVirtualKeyCode, text = name === 'Enter' ? '\r' : '') => {
    for (const kind of ['keyDown', 'keyUp'])
      await page.session.call('Input.dispatchKeyEvent', {
        type: kind,
        key: name,
        code,
        windowsVirtualKeyCode,
        ...(kind === 'keyDown' && text ? { text } : {}),
      });
  };
  const launch = async (label) => {
    const before = panes().length;
    await click("id('terminal-create')");
    await reach((state) => state.hash.includes('worker='), `${label} opens its terminal`);
    assert.equal(panes().length, before + 1, `${label} made one terminal`);
  };

  // Nothing remembered: the first machine, the home folder, no list.
  await open({ page }, FORM);
  const first = await reach((s) => s.startable && s.machines.length === 2, 'the empty form');
  assert.deepEqual([first.cwd, first.recents], ['', []]);
  assert.equal(await read("return all.some(e=>e.tagName==='CHOICE-PICKER'&&shown(e));"), false);
  await shot('1-empty');
  log('empty form');

  // Clicking the machine already selected chooses it, so New Chat starts there too.
  const shown = first.machines.find((m) => m.endsWith('*')).slice(0, -1);
  await click(MACHINE(shown));
  await reach((s) => s.hash.includes(`executionNodeId=${shown}`), 'the click is in the address');
  await click("id('terminal-launch-transport-native')");
  const chatNode = shown === HERE ? 'local' : shown;
  await reach(
    (s) => s.chat && s.hash.includes(`executionNodeId=${chatNode}`) && s.hash.includes('cwd='),
    'New Chat starts on the clicked machine',
  );
  assert.deepEqual((await memory()).recentFolders, [], 'a click alone is not a launch');
  await open({ page }, FORM);
  await reach((s) => s.startable && s.machines.length === 2, 'the empty form again');
  log(`clicking the selected machine keeps ${shown === HERE ? 'this machine' : shown} in Chat`);

  // Machine button by keyboard, a typed folder, and both survive a new document.
  await click(MACHINE(HERE));
  const step = sorted.indexOf(OTHER) > 0 && first.machines[0].startsWith(OTHER) ? 'back' : 'next';
  for (const kind of ['keyDown', 'keyUp'])
    await page.session.call('Input.dispatchKeyEvent', {
      type: kind,
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      modifiers: step === 'back' ? 8 : 0,
    });
  await key('Enter', 'Enter', 13);
  await reach((s) => pressed(OTHER, s), 'Enter picks the focused machine');
  await type("id('terminal-launch-cwd')", alpha);
  await launch('a typed folder');
  await saved((m) => m.lastNodeId === OTHER && m.recentFolders[0]?.path === alpha, 'saved');
  await open({ page }, FORM);
  await reach(
    (s) => pressed(OTHER, s) && s.cwd === alpha && s.recents.join() === `${alpha}*`,
    'machine and folder are back after a reload',
  );
  await shot('2-remembered');
  log('typed folder remembered across reload');

  // The ~ button, then the remembered folder from the list.
  await click("id('terminal-launch-home')");
  await reach((s) => s.cwd === '~' && s.home === 'true', '~ fills in home');
  await launch('home');
  await saved((m) => m.recentFolders[0]?.path === '~', 'home saved');
  assert.ok(panes().includes(realpathSync(homedir())), 'the terminal is in the home folder');
  await open({ page }, FORM);
  await reach((s) => s.cwd === '~' && s.recents.join() === alpha, 'home is the default now');
  await click(RECENT(alpha));
  await reach(
    (s) => s.cwd === alpha && s.recents.join() === `${alpha}*`,
    'the list picks a folder',
  );
  await launch('a listed folder');
  await saved(
    (m) => m.recentFolders[0]?.path === alpha && m.recentFolders.length === 2,
    'moved up',
  );
  log('home button and recent list');

  // The gateway's own machine, which chat calls `local`.
  await open({ page }, FORM);
  await reach((s) => pressed(OTHER, s), 'the last machine');
  await click(MACHINE(HERE));
  await reach((s) => pressed(HERE, s) && s.cwd === alpha, 'the global folder on a new machine');
  await click("id('terminal-launch-cwd')");
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', commands: ['selectAll'] });
  await page.session.call('Input.insertText', { text: fixture.cwd });
  await launch('the local machine');
  await saved((m) => m.lastNodeId === HERE, 'local machine saved');
  await open({ page }, CHAT);
  const name = path.basename(fixture.cwd);
  await reach(
    (s) => s.chat?.includes(name) && s.hash.includes('executionNodeId=local'),
    'New Chat',
  );
  await shot('3-new-chat');
  const chatTarget = (state) => {
    const params = new URLSearchParams(state.hash.split('?')[1]);
    return ['executionNodeId', 'cwd', 'custom'].map((key) => params.get(key)).join(' ');
  };
  const before = chatTarget(await reach((s) => s.hash.includes('cwd='), 'the chat address'));
  await click("id('terminal-launch-transport-tmux')");
  await reach((s) => pressed(HERE, s) && s.cwd === fixture.cwd, 'the same folder in a terminal');
  await click("id('terminal-launch-transport-native')");
  const after = await reach((s) => s.chat?.includes(name), 'back in New Chat');
  assert.equal(chatTarget(after), before, 'a look at CLI Terminal changes nothing');
  log(`Chat to Terminal and back keeps ${before.split(' ')[0]}`);
  await click("id('native-workspace-trigger')");
  await click("id('native-tab-custom')");
  await reach((s) => s.chips.includes(fixture.cwd) && s.chips.includes(alpha), 'the same folders');
  await shot('4-new-chat-folders');
  log('New Chat starts where the terminal did');

  await click("all.find(e=>e.getAttribute?.('aria-label')==='Close'&&shown(e))");
  await proveNodeButtons({ page, drive, name, key });
  await click("id('native-workspace-trigger')");
  await click("id('native-tab-custom')");

  // A chat in another folder moves CLI Terminal's default too.
  await click("id('native-modal-custom-cwd')");
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', commands: ['selectAll'] });
  await page.session.call('Input.insertText', { text: beta });
  await click("id('native-modal-custom-confirm')");
  await reach((s) => s.chat?.includes('beta'), 'the chat folder');
  // The fixture runner: the default would start a real one.
  await click("id('review-dispatch-runner-codex')");
  await type("id('native-prompt')", 'hello');
  await click("id('native-create')");
  await reach((s) => /sessionId=[^&]/.test(s.hash), 'the chat starts', 90_000);
  await saved((m) => m.lastNodeId === HERE && m.recentFolders[0]?.path === beta, 'chat saved');
  // The same two buttons in the header of the live session.
  await reach((s) => s.session && s.approvals.join() === 'ask,bypass*', 'an idle session', 90_000);
  await click("id('native-approval-mode-ask')");
  await reach((s) => s.approvals.join() === 'ask*,bypass', 'one press asks before tools', 30_000);
  const { sessions } = await call('native.session.list', {});
  const started = sessions.find((session) => session.cwd === beta);
  assert.equal(started?.approvalMode, 'ask', 'the host has it');
  await shot('5-session-approvals');
  log('tool approvals in the session header');
  await open({ page }, FORM);
  await reach((s) => pressed(HERE, s) && s.cwd === beta, 'the terminal follows the chat');
  await shot('5-after-chat');
  log('CLI Terminal starts where the chat did');

  // A folder picked for one machine stays on that machine when the form becomes a chat.
  await click(MACHINE(OTHER));
  await reach((s) => pressed(OTHER, s), 'the other machine');
  await click(RECENT(beta));
  await reach((s) => s.cwd === beta, 'a folder for it');
  await click("id('terminal-launch-transport-native')");
  await reach(
    (s) => s.chat?.includes('beta') && s.chat.includes(OTHER) && s.hash.includes(OTHER),
    'the chat keeps machine and folder',
  );
  await open({ page }, FORM);
  log('switching to Chat keeps machine and folder');

  // Another device's launch, a machine that is gone, and a phone.
  const now = await memory();
  await call('operator.prefs.set', {
    preferences: { 'launch.memory': { ...now, lastNodeId: OTHER } },
  });
  await reach((s) => pressed(OTHER, s), 'another device moves the default');
  await call('operator.prefs.set', {
    preferences: { 'launch.memory': { ...now, lastNodeId: 'retired' } },
  });
  await reach((s) => s.startable && s.machines.some((m) => m.endsWith('*')), 'a machine is chosen');
  await resize(page, 375, 812, true);
  await shot('6-phone');
  log('sync, a removed machine and a phone');
  return { memory: await memory() };
}

await runProof('apps/command-center/scripts/launch-memory-proof-seed.mts', STATE, prove, {
  built: true,
});
