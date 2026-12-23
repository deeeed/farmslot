// The Quick Shell part of prove-front-door.mjs: from the shortcut to a shell without a mouse, on two
// nodes, and the layers that open over it.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

import { BLUR, closes } from './close-key-stacks.mjs';
import { at, visit } from './front-door-stack.mjs';
import { OTHER } from './second-node.mjs';
import { log, tmux, until } from './sessions-proof-stack.mjs';

const HERE = hostname();
export const START = 'quick-shell-start';
export const FOLDERS = ['one', 'two', 'three', 'four'].map((name) => at('shell', name));
const OTHER_FOLDER = at('shell', 'other');
for (const folder of [...FOLDERS, OTHER_FOLDER]) mkdirSync(folder, { recursive: true });

/** The last launches, as CLI Terminal or New Chat would have left them: four folders here. */
export const seedLaunches = ({ client }) =>
  client.call('operator.prefs.set', {
    preferences: {
      'launch.memory': {
        lastNodeId: HERE,
        recentFolders: [
          ...FOLDERS.map((path) => ({ nodeId: HERE, path })),
          { nodeId: OTHER, path: OTHER_FOLDER },
        ],
      },
    },
  });

/** The launcher: the last node and folder, and every way to pick another without a mouse. */
async function proveLauncher(ctx) {
  const { drive, keys } = ctx;
  const { reach, click } = drive;
  const [one, two, three] = FOLDERS;
  await seedLaunches(ctx);
  await keys.press('Meta+Shift+t');
  const on = (node, path, label) =>
    reach((s) => s.shellTarget === `${node} · ${path}` && s.focus === START, label);
  const opened = await on(HERE, one, 'Start shell has the keyboard, on the last node and folder');
  assert.deepEqual([...opened.shellNodes].sort(), [`${HERE}*`, OTHER].sort());
  assert.deepEqual(opened.shellFolders, [`${one}*`, two, three], 'the last three folders');
  assert.equal(opened.shellSelects, 0, 'no select');
  await drive.shot('10-quick-shell-launcher');
  await keys.press('2');
  await on(HERE, two, '2 picks the second folder');
  await keys.press('ArrowDown');
  await on(HERE, three, 'Down picks the next');
  await keys.press('ArrowRight');
  await on(OTHER, OTHER_FOLDER, 'an arrow switches node');
  await click(`id('quick-shell-node-${HERE}')`);
  await on(HERE, one, 'one press on a node switches back');
  await keys.press('Escape');
  await reach((s) => !s.shell && s.focus === 'page', 'Escape hides it');
}

export async function proveShell(ctx) {
  const { page, drive, keys } = ctx;
  const { reach, click } = drive;
  const names = () => tmux('list-sessions', '-F', '#S').trim().split('\n');
  const before = names();
  const started = () => names().filter((name) => !before.includes(name));
  const folderOf = (name) =>
    tmux('display-message', '-p', '-t', name, '#{pane_current_path}').trim();
  const live = (label) =>
    reach((s) => s.shell && !s.overlay && s.live && s.focus === 'terminal', label, 60_000);
  await visit(ctx, '#fleet');
  await proveLauncher(ctx);
  assert.deepEqual(started(), [], 'choosing starts nothing');
  await keys.press('Meta+k');
  await reach((s) => s.focus === 'command-bar-input', 'the bar');
  await page.session.call('Input.insertText', { text: '>' });
  await reach((s) => s.submit === 'Open shell', '>');
  await keys.press('Enter');
  await reach((s) => s.focus === START, 'the launcher from the bar');
  await keys.press('Escape');
  await reach((s) => !s.shell, 'hidden');
  await page.evaluate(BLUR);
  await keys.press('Meta+Shift+t');
  await reach((s) => s.focus === START, 'Start shell');
  await keys.press('Enter');
  await live('Enter starts it');
  const [session] = started();
  assert.equal(folderOf(session), FOLDERS[0], 'in the last folder');
  const screen = () => tmux('capture-pane', '-p', '-t', session);
  await page.session.call('Input.insertText', { text: 'stty raw -echo; exec cat -uv' });
  await keys.press('Enter');
  await until(async () => {
    await keys.press('x');
    return /^x+$/m.test(screen());
  }, 'the shell takes keys');
  // Echo can precede `cat`, which may then drop a key: press until it shows one.
  await until(async () => {
    await keys.press('Control+w');
    return screen().includes('^W');
  }, 'Ctrl+W reaches the shell');
  assert.ok((await drive.state()).shell, 'and closes nothing');
  await drive.shot('10-quick-shell');

  // The bar opens over the shell from inside it, and each press takes one layer.
  await keys.press('Meta+k');
  await reach((s) => s.overlay && s.shell && s.focus === 'command-bar-input', 'bar over the shell');
  await closes(ctx, 'Meta+w', 'the Command Bar', (s) => !s.bar && s.shell);
  await page.evaluate(BLUR);
  await keys.press('Meta+h');
  await reach((s) => s.nodes > 0 && s.shell, 'Fleet Health over the shell');
  await closes(ctx, 'Alt+w', 'Fleet Health', (s) => !s.fleet && s.shell);
  await click("all.find(e=>e.classList?.contains('xterm-screen')&&shown(e))");
  await reach((s) => s.focus === 'terminal', 'terminal focus');
  await closes(ctx, 'Meta+w', 'the Quick Shell', (s) => !s.shell && s.hash.startsWith('#fleet'));
  assert.ok(names().includes(session), 'the tmux session keeps running');
  await page.evaluate(BLUR);
  await keys.press('Meta+Shift+t');
  await reach((s) => s.shell && s.live, 'the same shell again', 60_000);
  assert.deepEqual(started(), [session]);
  await reach((s) => s.focus === 'terminal', 'and it has the keyboard');
  // Used, it stays, even when a launch elsewhere becomes the last one.
  await keys.press('x');
  await ctx.client.call('operator.prefs.set', {
    preferences: {
      'launch.memory': {
        lastNodeId: OTHER,
        recentFolders: [{ nodeId: OTHER, path: OTHER_FOLDER }],
      },
    },
  });
  await delay(500);
  const used = await drive.state();
  assert.deepEqual([used.live, used.focus], [true, 'terminal'], 'the shell in use stays');
  assert.ok(used.shellNodes.includes(`${HERE}*`));
  // A second folder, beside the first and without a mouse.
  await keys.press('Shift+Escape');
  await reach((s) => s.focus.startsWith('quick-shell-folder-'), 'Shift+Escape leaves the shell');
  await keys.press('2');
  await reach((s) => s.shellTarget.endsWith(FOLDERS[1]) && s.focus === START, 'another folder');
  await keys.press('Enter');
  await live('a second shell');
  const [second] = started().filter((name) => name !== session);
  assert.equal(folderOf(second), FOLDERS[1]);
  // The folder just used is now first.
  await reach((s) => s.shellFolders[0] === `${FOLDERS[1]}*`, 'remembered');
  await page.evaluate('window.confirm=()=>true');
  await click("id('quick-shell-end')");
  await until(() => !names().includes(second), 'End shell ends it');
  await reach((s) => !s.shell, 'and hides the drawer');
  await page.evaluate(BLUR);
  await keys.press('Meta+Shift+t');
  await live('the first shell is still there');
  await click("id('quick-shell-end')");
  await until(() => !names().includes(session), 'End shell ends it');

  await visit(ctx, '#fleet');
  await keys.press('Meta+k');
  await reach((s) => s.focus === 'command-bar-input', 'the bar');
  await page.session.call('Input.insertText', { text: `> ${OTHER}` });
  await keys.press('Enter');
  await live('`> node` opens its shell at once');
  const [named] = started();
  assert.equal(folderOf(named), OTHER_FOLDER);
  assert.ok((await drive.state()).shellNodes.includes(`${OTHER}*`));
  await drive.shot('10-quick-shell-node');

  await visit(ctx, '#home');
  await click("id('command-bar-input')");
  await keys.press('Meta+Shift+t');
  await reach((s) => s.focus === START, 'the launcher over Home');
  await click("id('quick-shell-cwd')");
  await page.session.call('Input.insertText', { text: FOLDERS[3] });
  await keys.press('Enter');
  await live('a typed folder over Home');
  assert.equal(folderOf(started().find((name) => name !== named)), FOLDERS[3]);
  await click("id('quick-shell-close')");
  await reach((s) => !s.shell && s.focus === 'command-bar-input', 'focus is back in the bar');
  log('quick shell');
}
