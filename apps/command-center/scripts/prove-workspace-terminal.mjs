// The Terminal tab beside a chat, and the folder of a new CLI terminal, end to end at 1280x860 and
// 375x812: a private gateway, node and tmux server, a chat on the fixture runner, real clicks and
// keys, and tmux itself as the witness.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-workspace-terminal.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import {
  fixture,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const box=all.find(e=>e.tagName==='WORKSPACE-TERMINAL'&&shown(e));
  const view=box?.shadowRoot.querySelector('terminal-view')??all.find(e=>e.tagName==='TERMINAL-VIEW'&&shown(e));
  const buffer=view?._terminal?.buffer.active;
  const tab=all.find(e=>e.matches('.ws-tablist [aria-selected=true]')&&shown(e));
  return {tab:text(tab),box:Boolean(box),empty:Boolean(id('workspace-terminal-empty')),
    links:ids('workspace-terminal-link').map(text),target:text(id('workspace-terminal-target')),
    options:ids('workspace-terminal-option').map(text),alert:text(box?.shadowRoot.querySelector('[role=alert]')),
    panel:text(box),status:text(box?.shadowRoot.querySelector('[role=status]')),phase:view?._attachPhase,
    screen:buffer?Array.from({length:buffer.length},(_,i)=>buffer.getLine(i)?.translateToString(true)??'').join('\\n'):'',
    form:text(all.find(e=>e.tagName==='TERMINAL-LAUNCH-VIEW'&&shown(e))),
    chat:text(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e))),
    copied:window.__copied??''};`;

const byId = (name) => `id(${JSON.stringify(name)})`;
const tab = (name) =>
  `all.find(e=>e.matches('.ws-tablist [role=tab]')&&text(e).startsWith(${JSON.stringify(name)})&&shown(e))`;
const linkNamed = (name) =>
  `ids('workspace-terminal-link').find(e=>text(e).startsWith(${JSON.stringify(name)}))`;
const optionNamed = (name) =>
  `ids('workspace-terminal-option').find(e=>text(e).startsWith(${JSON.stringify(name)}))`;
const sessions = () => tmux('list-sessions', '-F', '#{session_name}').trim().split('\n');
const folderOf = (target) =>
  tmux('display-message', '-p', '-t', target, '#{pane_current_path}').trim();

/** Presses End tmux, reads the browser's own question and answers it. */
async function endTmux({ page, drive }, accept) {
  let asked = '';
  const stop = page.session.on('Page.javascriptDialogOpening', ({ message }) => {
    asked = message;
    void page.session.call('Page.handleJavaScriptDialog', { accept });
  });
  await drive.click(byId('workspace-terminal-end'));
  await until(() => asked, 'confirmation');
  stop();
  return asked;
}

async function pairedChat(ctx) {
  const { page, drive, chat } = ctx;
  const { click, reach, shot } = drive;
  const cwd = realpathSync(fixture.cwd);
  await open(ctx, `#native?sessionId=${chat.id}&executionNodeId=${chat.executionNodeId}`);
  await click(byId('native-workspace-toggle'));
  await reach((s) => s.tab.startsWith('Changes'), 'workspace');
  await click(tab('Files'));
  await reach((s) => s.tab === 'Files' && !s.box, 'files');
  await click(tab('Terminal'));
  await reach((s) => s.tab === 'Terminal' && s.empty, 'no linked pane yet');
  await shot('1-empty');

  await click(byId('workspace-terminal-start'));
  const live = await reach((s) => s.phase === 'live' && s.links.length === 1, 'started terminal');
  const session = live.target.split(':')[0];
  assert.match(session, /^cc-terminal-/);
  assert.equal(folderOf(session), cwd, 'the terminal starts in the chat folder');
  log('started in the chat folder', live.target);

  // The operator types here; an agent types through tmux. Both show up without a reload.
  await click("all.find(e=>e.classList.contains('xterm-screen')&&shown(e))");
  await page.session.call('Input.insertText', { text: 'echo typed-$((40+2))' });
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await reach((s) => s.screen.includes('typed-42'), 'typed command');
  tmux('send-keys', '-t', live.target, 'echo agent-$((50+5))', 'Enter');
  await reach((s) => s.screen.includes('agent-55'), 'command driven through tmux');
  await shot('2-live');

  for (const name of ['Changes', 'Files', 'Terminal']) await click(tab(name));
  await reach((s) => s.phase === 'live' && s.screen.includes('agent-55'), 'back on the terminal');

  await page.evaluate(`navigator.clipboard.writeText=async(value)=>{window.__copied=value}`);
  await click(byId('workspace-terminal-copy'));
  const paneId = tmux('display-message', '-p', '-t', live.target, '#{pane_id}').trim();
  await reach((s) => s.copied === paneId && /Copied/.test(s.status), 'copied pane id');
  await click(byId('workspace-terminal-send'));
  await reach(
    (s) =>
      s.chat.includes(`tmux pane \`${live.target}\``) && /tmux send-keys -t '%\d+'/.test(s.chat),
    'message in the chat',
  );
  await shot('3-sent');

  // A pane something else already runs.
  tmux('new-session', '-d', '-s', 'agent-pane', '-c', cwd);
  tmux('send-keys', '-t', 'agent-pane', 'echo step-$((6*7))', 'Enter');
  await click(byId('workspace-terminal-pick'));
  await reach((s) => s.options.some((o) => o.startsWith('agent-pane:')), 'pane in the picker');
  await shot('4-picker');
  await click(optionNamed('agent-pane:'));
  const attached = await reach(
    (s) => s.target.startsWith('agent-pane:') && s.screen.includes('step-42'),
    'attached pane',
  );
  assert.equal(attached.links.length, 2);
  assert.match(attached.hash, /nativeTerminal=/);
  // A reload closes Workspace for every tab; opening it again finds the same tab and pane.
  await reload(ctx);
  await click(byId('native-workspace-toggle'));
  await reach((s) => s.target === attached.target && s.phase === 'live', 'same pane after reload');
  await shot('5-attached');

  await resize(page, 375, 812, true);
  await reach((s) => s.target === attached.target, 'phone');
  await shot('6-phone');
  await resize(page, 1280, 860, false);

  await click(byId('workspace-terminal-unlink'));
  await reach((s) => s.links.length === 1 && s.target === live.target, 'unlinked');
  assert(sessions().includes('agent-pane'), 'unlinking keeps tmux running');

  await click(linkNamed(session));
  await reach((s) => s.phase === 'live', 'first terminal again');
  assert.match(await endTmux(ctx, false), new RegExp(`End tmux session "${session}"`));
  assert(sessions().includes(session), 'a declined question ends nothing');
  await endTmux(ctx, true);
  await reach((s) => s.empty, 'ended and unlinked');
  assert(!sessions().includes(session));
  assert(sessions().includes('agent-pane'), 'only the confirmed session ended');

  // A shell that exits by itself leaves its link, which says so; Refresh asks the machine again.
  await click(byId('workspace-terminal-start'));
  const brief = await reach((s) => s.phase === 'live' && s.links.length === 1, 'second terminal');
  tmux('send-keys', '-t', brief.target, 'exit', 'Enter');
  await reach((s) => s.panel.includes('This pane is not running'), 'exited pane');
  const reads = [];
  await page.session.call('Network.enable');
  const stopReads = page.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (response.payloadData.includes('tmux.worker.list')) reads.push(response.payloadData);
  });
  await click(byId('workspace-refresh'));
  await until(() => reads.length, 'Refresh reads the tmux panes', 5_000);
  stopReads();
  await shot('6b-exited');
  await click(byId('workspace-terminal-unlink'));
  await reach((s) => s.empty, 'exited pane unlinked');
  log('chat terminal');
}

async function launchFolder(ctx) {
  const { page, drive } = ctx;
  const { click, type, reach, shot } = drive;
  const folder = path.join(temporary, 'with space');
  mkdirSync(folder);
  await open(ctx, '#terminal?view=new&transport=tmux');
  await type(byId('terminal-launch-cwd'), `${folder}-missing`);
  const before = sessions().length;
  await click(byId('terminal-create'));
  const refused = await reach((s) => s.form.includes('does not exist'), 'missing folder refused');
  assert.doesNotMatch(refused.form, /Check the session list/);
  assert.equal(sessions().length, before, 'nothing was started');
  await shot('7-refused');
  await open(ctx, `#terminal?view=new&transport=tmux&cwd=${encodeURIComponent(folder)}`);
  await click(byId('terminal-create'));
  await until(() => page.evaluate("location.hash.includes('worker=')"), 'opened terminal');
  const made = sessions().find((name) => name.startsWith('cc-terminal-'));
  assert.equal(folderOf(made), realpathSync(folder));
  await reach((s) => s.phase === 'live', 'terminal viewer');
  await shot('8-launched');
  log('launch folder');
}

await runProof(
  'apps/command-center/scripts/sessions-workbench-proof-fixture.mts',
  STATE,
  async (ctx) => {
    await resize(ctx.page, 1280, 860, false);
    const { session: chat } = await until(
      () => ctx.create({ name: 'proof-paired-terminal' }),
      'chat',
      90_000,
    );
    await until(async () => (await ctx.call('nodes.list', {})).nodes.length > 0, 'node', 60_000);
    await pairedChat({ ...ctx, chat });
    await launchFolder(ctx);
    return { chat: chat.id };
  },
  { built: true },
);
