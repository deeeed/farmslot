// Sidebar icons, route-jump keys and the layered close key, end to end on the built bundle: a
// private gateway, local native chats on the fixture runner and a real tmux pane. Every key is a
// real CDP key press with the code and the character a Mac keyboard sends for it.
// Each part is also broken on purpose once, and its own check must then fail.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-sidebar-and-close-keys.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { BLUR, closes, proveStacks } from './lib/close-key-stacks.mjs';
import {
  env,
  log,
  open,
  resize,
  runProof,
  source,
  temporary,
  tmux,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';
import {
  APP_WINDOW_STUB,
  keyboard,
  proveRealAppWindow,
  setAppWindow,
  STATE,
} from './lib/sidebar-close-keys-page.mjs';

env.XDG_STATE_HOME = path.join(temporary, 'state');
delete env.OBSERVABLE_WORK_ROOT;

const ROUTES = ['fleet', 'decisions', 'terminal', 'plan', 'runs', 'prs', 'drops'];
/** The numbered links. Home leads the sidebar and has no digit. */
const numbered = (s) => s.links.slice(1);

async function proveSidebar({ page, drive, keys }) {
  const { reach, shot } = drive;
  await open({ page }, '#fleet?panels=sidebar');
  const wide = await reach((s) => s.expanded && s.links.length === 8, 'expanded sidebar');
  assert.deepEqual(
    wide.links.map((link) => link.route),
    ['home', ...ROUTES],
  );
  for (const { route, svg, stroke, glyph, gap } of wide.links) {
    assert.deepEqual([svg, stroke, glyph], ['16x16', '1.5px', ''], route);
    if (route === 'home') continue;
    assert.ok(gap >= 6 && gap <= 16, `${route} key at the right edge: ${gap}`);
  }
  const hints = (s) =>
    numbered(s)
      .map((link) => link.hint)
      .join(' ');
  assert.equal(wide.links[0].hint, '');
  assert.equal(hints(wide), '⌥1 ⌥2 ⌥3 ⌥4 ⌥5 ⌥6 ⌥7');
  await shot('1-expanded-tab');
  await setAppWindow(page, true);
  await reach((s) => hints(s) === '⌘1 ⌘2 ⌘3 ⌘4 ⌘5 ⌘6 ⌘7', 'Cmd hints in an app window');
  await shot('2-expanded-app');

  await keys.press('Meta+b');
  await reach(
    (s) =>
      !s.expanded &&
      s.links.every((l) => l.centered && !l.hint) &&
      numbered(s).every((l) => l.key.endsWith(':0')),
    'Cmd+B collapses to centered icons',
  );
  await shot('3-collapsed');
  // Timed in the page: this process may wait longer than the hold for its next turn.
  await page.evaluate(`(()=>{let down=0;
    window.addEventListener('keydown',()=>{down=performance.now();},true);
    new MutationObserver(()=>{window.proofHoldMs=performance.now()-down;}).observe(document.querySelector('farm-app'),{attributeFilter:['data-jump-held']});})()`);
  for (const [appWindow, modifier, mark] of [
    [true, 'Meta', 'Mod'],
    [false, 'Alt', 'Alt'],
  ]) {
    await setAppWindow(page, appWindow);
    const shown = (s) => s.held === mark && numbered(s).every((l, i) => l.key === `${i + 1}:1`);
    await keys.hold(modifier);
    await reach(shown, `holding ${modifier} shows the digits`);
    const waited = await page.evaluate('window.proofHoldMs');
    assert.ok(waited >= 149 && waited < 1_000, `digits after ${waited} ms`);
    await shot(`4-hold-${modifier}`);
    await keys.release(modifier);
    await reach((s) => !s.held && numbered(s).every((l) => l.key.endsWith(':0')), 'keyup clears');
    for (const [name, fire] of [
      ['blur', "window.dispatchEvent(new Event('blur'))"],
      ['visibilitychange', "document.dispatchEvent(new Event('visibilitychange'))"],
    ]) {
      await keys.hold(modifier);
      await reach(shown, `held again for ${name}`);
      await page.evaluate(fire);
      await reach((s) => !s.held, `${name} clears`);
      await keys.release(modifier);
    }
    // The other modifier jumps too but is not the one shown, and a quick chord flashes nothing.
    await keys.hold(modifier);
    await keys.press(`${modifier}+2`);
    await delay(250);
    const quick = await drive.state();
    assert.deepEqual([quick.held, quick.hash.split('?')[0]], ['', '#decisions']);
    await keys.release(modifier);

    const hover = await page.evaluate(
      `(()=>{const b=document.querySelector('[data-sidebar-section=fleet]').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`,
    );
    await page.session.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...hover });
    const key = appWindow ? '⌘' : '⌥';
    const tip = await reach((s) => s.tipShown, 'tooltip on hover');
    assert.deepEqual(tip.tipShown, { text: `Fleet · ${key}1`, clear: true, level: true });
    await shot(`5-tooltip-${modifier}`);
    await page.session.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 500 });
    await reach((s) => !s.tipShown, 'tooltip goes');
    await page.evaluate("document.querySelector('.fa-palette-trigger').focus()");
    await keys.press('Tab');
    await reach((s) => s.tipShown?.text === 'Home', 'Home has a tooltip and no key');
    await keys.press('Tab');
    await reach((s) => s.tipShown?.text === `Fleet · ${key}1`, 'tooltip on keyboard focus');
    await page.evaluate('document.activeElement.blur()');
  }
  log('sidebar');
}

async function proveJumps({ page, drive, keys }) {
  for (const modifier of ['Alt', 'Meta']) {
    await open({ page }, '#config');
    for (const [index, route] of ROUTES.entries()) {
      await keys.press(`${modifier}+${index + 1}`);
      // The Runs list opens as a view of Sessions.
      const at = {
        terminal: /^#(terminal|sessions)(?!.*kind=run)/,
        runs: /^#sessions\?(.*&)?kind=run\b/,
      }[route];
      await drive.reach(
        (s) => (at ?? new RegExp(`^#${route}`)).test(s.hash),
        `${modifier}+${index + 1}`,
      );
    }
  }
  log('jumps');
}

async function proveOverlays(ctx) {
  const { page, drive, keys } = ctx;
  const { reach } = drive;
  await open({ page }, '#fleet');
  for (const chord of ['Alt+w', 'Meta+w']) {
    await page.evaluate('document.activeElement.blur()');
    await keys.press('?');
    const list = await reach((s) => s.shortcuts, 'shortcuts');
    assert.deepEqual(list.closeKeys, ['Cmd+W', 'Option+W', 'Cmd+1', 'Option+1']);
    if (chord === 'Alt+w') await drive.shot('6-shortcuts');
    await closes(ctx, chord, 'the shortcuts list', (s) => !s.shortcuts);
    await keys.press('Meta+Shift+k');
    await reach((s) => s.palette && s.focus === 'cc-command-palette-input', 'palette');
    await closes(ctx, chord, 'the palette, from its box', (s) => !s.palette);
    await drive.click("id('cc-copilot-overlay-trigger')");
    await reach((s) => s.quick, 'quick actions');
    await closes(ctx, chord, 'quick actions', (s) => !s.quick);
    await keys.press('Meta+Shift+j');
    await reach((s) => s.copilot, 'Co-Pilot drawer');
    await page.evaluate('document.activeElement.blur()');
    await keys.press('?');
    await reach((s) => s.shortcuts, 'shortcuts over the drawer');
    await closes(ctx, chord, 'the list over the drawer', (s) => !s.shortcuts && s.copilot);
    await closes(ctx, chord, 'the Co-Pilot drawer', (s) => !s.copilot);
  }
  await drive.shot('7-overlays-closed');
  log('overlays and Co-Pilot drawer');
}

async function proveGrid(ctx, [alpha, beta]) {
  const { page, drive, keys, client } = ctx;
  const { reach } = drive;
  const pane = (chat) => `local:${chat.id}`;
  const alive = async () =>
    (await client.call('native.session.list', {})).sessions
      .filter((each) => [alpha.id, beta.id].includes(each.id))
      .map((each) => each.state);
  const before = await alive();
  for (const chord of ['Alt+w', 'Meta+w']) {
    await open(
      { page },
      `#sessions?${new URLSearchParams([alpha, beta].map((chat) => ['nativePanes', pane(chat)]))}`,
    );
    const both = await reach((s) => s.panes.length === 2 && s.composer === 2, 'two panes');
    await drive.click("ids('native-message')[1]");
    await reach((s) => s.active.includes(beta.id), 'the second pane is active');
    await page.evaluate(BLUR);
    await keys.press('Meta+f');
    // Sessions has a search box of its own; pressed there again, the find bar opens.
    await keys.press('Meta+f');
    await reach((s) => s.find && s.focus === 'page-find-input', 'find bar');
    await drive.shot(`8-layers-${chord.split('+')[0]}`);
    await closes(ctx, chord, 'the find bar', (s) => !s.find && s.panes.length === 2);
    await page.evaluate(BLUR);
    await closes(
      ctx,
      chord,
      'the active pane',
      (s) =>
        s.panes.length === 1 && s.panes[0] === both.panes.find((key) => key.includes(alpha.id)),
    );
    await drive.shot(`9-one-pane-${chord.split('+')[0]}`);
  }
  assert.deepEqual(await alive(), before, 'closing a pane leaves its session running');

  // Panes are compact; a chat's drawers open in the full conversation.
  await open({ page }, `#native?sessionId=${beta.id}&executionNodeId=local`);
  for (const chord of ['Alt+w', 'Meta+w']) {
    await drive.click("id('work-inspector-toggle')?.querySelector('.work-bar-label')");
    await reach((s) => s.inspector && s.composer === 1, 'Work Inspector');
    await drive.shot(`10-work-inspector-${chord.split('+')[0]}`);
    await closes(ctx, chord, 'the Work Inspector', (s) => !s.inspector && s.composer === 1);
  }
  await drive.click("id('native-live-plan-toggle')");
  await reach((s) => s.plan, 'Live Plan');
  await closes(ctx, 'Alt+w', 'the Live Plan', (s) => !s.plan && s.composer === 1);

  // In a message box Option+W is text; Cmd+W still closes the drawer beside it.
  await drive.click("id('native-live-plan-toggle')");
  await reach((s) => s.plan, 'Live Plan again');
  await drive.click("id('native-message')");
  await keys.press('Alt+w');
  await reach((s) => s.draft === '∑' && s.plan, 'Option+W types in a message box');
  await closes(ctx, 'Meta+w', 'the drawer from a message box', (s) => !s.plan && s.draft === '∑');

  await open({ page }, '#sessions?view=new&transport=native');
  await reach((s) => s.launcher, 'New Session');
  await page.evaluate('document.activeElement.blur()');
  await closes(ctx, 'Alt+w', 'New Session', (s) => !s.launcher && s.hash.startsWith('#sessions'));
  log('grid, chat drawers and New Session');
}

const shell = () => tmux('capture-pane', '-p', '-t', 'close-shell');

async function proveTerminal(ctx) {
  const { page, drive, keys, client } = ctx;
  const { reach } = drive;
  const { ref } = await until(async () => {
    const { workers } = await client.call('tmux.worker.list', {});
    return workers.find((worker) => worker.ref.session === 'close-shell');
  }, 'tmux inventory');
  const worker = JSON.stringify({ nodeId: ref.nodeId, session: ref.session, target: ref.target });
  await open({ page }, `#sessions?${new URLSearchParams({ worker })}`);
  const opened = await reach((s) => s.live && s.focus === 'terminal', 'terminal', 60_000);
  // A terminal shows its screen before it takes keys: type until one arrives, then Ctrl+W once.
  await until(async () => {
    await keys.press('x');
    await delay(100);
    return shell().includes('x');
  }, 'the shell takes keys');
  await keys.press('Control+w');
  await until(() => shell().includes('^W'), 'Ctrl+W reaches the shell');
  assert.deepEqual((await drive.state()).panes, opened.panes, 'and closes nothing');
  await keys.press('Alt+1');
  await until(() => shell().includes('¡') || shell().includes('M-BM-!'), 'Option+1 is the shell’s');
  assert.equal((await drive.state()).focus, 'terminal');
  await drive.shot('11-terminal');
  const others = opened.panes.filter((key) => key !== opened.active);
  await closes(ctx, 'Meta+w', 'the terminal pane', (s) => s.panes.join() === others.join());
  assert.ok(tmux('list-sessions').includes('close-shell'), 'the tmux session keeps running');
  log('terminal');
}

async function proveSlotAndDrops(ctx) {
  const { page, drive, keys, client } = ctx;
  const { reach } = drive;
  // Chat mode has the workbench; prove-slot-workbench.mjs has these keys in IDE mode.
  await open({ page }, '#slot/proof-1?layout=chat');
  // Option+W is not for terminals, and the slot's terminal takes the focus when it connects.
  await reach(
    (s) => s.slot === false && s.live && s.focus === 'terminal',
    'the slot with its workbench closed',
  );
  await page.evaluate(BLUR);
  await keys.press('Meta+Shift+b');
  await reach((s) => s.slot === true, 'the slot files');
  await closes(ctx, 'Alt+w', 'the slot workbench', (s) => s.slot === false);
  await page.evaluate(BLUR);
  await keys.press('Meta+Shift+b');
  await reach((s) => s.slot === true, 'files back');
  await closes(ctx, 'Meta+w', 'the slot workbench', (s) => s.slot === false);

  const { drop } = await client.call('drop.push', {
    kind: 'artifact',
    label: 'close-keys',
    slug: 'close-keys',
    artifact: {
      contentType: 'text/html',
      contentBase64: Buffer.from('<h1>Drop</h1>').toString('base64'),
    },
  });
  await open({ page }, `#drops?id=${drop.id}`);
  for (const chord of ['Alt+w', 'Meta+w']) {
    await drive.click("id('dn-annotate')");
    await reach((s) => s.annotate === 'true', 'annotating');
    await drive.click("id('dn-shape-inspect')");
    await closes(ctx, chord, 'the drop inspector', (s) => s.annotate === 'false');
  }
  log('slot and drops');
}

/** Breaks one piece in the page, and requires the check that covers it to fail. */
async function breakChecks({ page, drive, keys }, [alpha]) {
  const chat = `#sessions?nativePanes=${encodeURIComponent(`local:${alpha.id}`)}`;
  const swallow = (test) =>
    `window.addEventListener('keydown',e=>{if(${test})e.stopImmediatePropagation();},true);`;
  const breaks = [
    [
      'pane close',
      chat,
      (s) => s.composer === 1,
      "customElements.get('terminal-split-view').prototype.closeActivePane=()=>false;",
      () => keys.press('Alt+w'),
      (s) => s.panes.length === 0,
    ],
    [
      'slot workbench',
      '#slot/proof-1?layout=chat',
      (s) => s.slot !== null,
      "document.querySelector('farm-app').querySelector('slot-view')._workbench.setPosition=()=>{};",
      async () => {
        // The run before this one may have left it open.
        if (!(await drive.state()).slot) await keys.press('Meta+Shift+b');
        await drive.reach((s) => s.slot === true, 'the slot files');
        await keys.press('Alt+w');
      },
      (s) => s.slot === false,
    ],
    [
      'close key',
      '#fleet',
      (s) => s.links.length === 8,
      swallow("e.code==='KeyW'"),
      async () => {
        await keys.press('Meta+Shift+k');
        await drive.reach((s) => s.palette, 'palette');
        await keys.press('Meta+w');
      },
      (s) => !s.palette,
    ],
    [
      'jump key',
      '#fleet',
      (s) => s.links.length === 8,
      swallow("e.code==='Digit6'"),
      () => keys.press('Alt+6'),
      (s) => s.hash.startsWith('#prs'),
    ],
    [
      'hold',
      '#fleet',
      (s) => s.links.length === 8 && !s.expanded,
      "document.querySelector('farm-app').setAttribute=()=>{};",
      () => keys.hold('Alt'),
      (s) => s.held === 'Alt',
    ],
    [
      'hold clear',
      '#fleet',
      (s) => s.links.length === 8 && !s.expanded,
      "document.querySelector('farm-app').removeAttribute=()=>{};",
      async () => {
        await keys.hold('Alt');
        await drive.reach((s) => s.held, 'held');
        await keys.release('Alt');
      },
      (s) => !s.held,
    ],
  ];
  const broken = [];
  for (const [name, route, ready, damage, act, check] of breaks) {
    for (const damaged of [true, false]) {
      await open({ page }, route);
      // The hold and close code load on their own; a key pressed before them does nothing.
      await drive.reach((s) => s.keysReady && ready(s), `${name} page`);
      await delay(50);
      await page.evaluate('document.activeElement?.blur()');
      if (damaged) await drive.read(`${damage}return true;`);
      await act();
      const worked = await until(async () => check(await drive.state()), name, 1_000).then(
        () => true,
        () => false,
      );
      await keys.release('Alt');
      assert.equal(worked, !damaged, `${name} ${damaged ? 'broken' : 'restored'}`);
    }
    broken.push(name);
  }
  log('break checks', broken.join(', '));
  return broken;
}

/** A chat in its own repository with a unit of Observable Work, as the real CLI writes it. */
async function workChat(create) {
  const repo = path.join(temporary, 'lane');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=p',
        '-c',
        'user.email=p@example.org',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, stdio: 'pipe' },
    );
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const chat = await until(() => create({ name: 'close-beta', cwd: repo }), 'work chat', 90_000);
  // After the chat: a unit older than its session is not shown there.
  await promisify(execFile)(
    process.execPath,
    [
      '--import',
      fileURLToPath(import.meta.resolve('tsx')),
      path.join(source, 'packages/cli/bin/farmslot.mjs'),
      '--url',
      url,
      '--json',
      'work',
      'init',
      '--title',
      'Close keys',
      '--total',
      '2',
    ],
    {
      cwd: repo,
      env: {
        ...env,
        OBSERVABLE_WORK_ROOT: path.join(
          env.XDG_STATE_HOME,
          'observable-work/v1/sessions',
          chat.session.id,
        ),
      },
    },
  );
  return chat;
}

async function prove({ client, create, page, drive, token }) {
  await page.session.call('Page.addScriptToEvaluateOnNewDocument', { source: APP_WINDOW_STUB });
  await resize(page, 1440, 900, false);
  tmux('new-session', '-d', '-s', 'close-shell', 'stty raw -echo; exec cat -uv');
  const { session: alpha } = await until(() => create({ name: 'close-alpha' }), 'chat', 90_000);
  const { session: beta } = await workChat(create);
  const ctx = { client, page, drive, keys: keyboard(page) };
  await proveSidebar(ctx);
  await proveRealAppWindow(token);
  await proveJumps(ctx);
  await proveOverlays(ctx);
  await proveGrid(ctx, [alpha, beta]);
  await proveStacks(ctx, [alpha, beta]);
  await proveTerminal(ctx);
  await proveSlotAndDrops(ctx);
  return { broken: await breakChecks(ctx, [alpha]) };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
