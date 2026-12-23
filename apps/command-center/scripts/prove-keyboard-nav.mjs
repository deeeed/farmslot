// Command Center from the keyboard, end to end on the built bundle at 1280x860: a private gateway,
// local native chats on the fixture runner and a real tmux pane. After sign-in every step is a key
// press; the mouse is used only to turn the workbench on and to press the dialog's backdrop.
// Each shortcut is also broken on purpose once, and its own check must then fail.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-keyboard-nav.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { log, open, resize, runProof, tmux, until } from './lib/sessions-proof-stack.mjs';
import { pointerGestureEvents } from './cdp-pointer.mjs';

const STATE = `const deep=r=>{const a=r.activeElement;return a?.shadowRoot?.activeElement?deep(a.shadowRoot):a;};
  const at=deep(document);const chat=at?.getRootNode()?.host;
  const row=all.find(e=>e.classList?.contains('wb-row')&&e.classList.contains('selected'));
  const bench=all.find(e=>e.tagName==='SESSIONS-WORKBENCH');
  return {
    focus:at?.dataset?.testid==='native-message'?'composer':at?.closest?.('.xterm')?'terminal'
      :at?.dataset?.testid==='workbench-search-input'?'search':at?.dataset?.workbenchRow?'row'
      :!at||at===document.body?'page':at.tagName.toLowerCase(),
    chat:chat?.selectedId??'',draft:at?.value??'',caret:at?.selectionStart??-1,
    composer:ids('native-message').some(e=>!e.disabled),
    live:all.some(e=>e.tagName==='TERMINAL-VIEW'&&e._attachPhase==='live'),
    bench:Boolean(bench),rows:all.filter(e=>e.dataset?.workbenchRow).map(e=>e.dataset.workbenchRow),
    row:row?.dataset.workbenchRow??'',rowShown:Boolean(row&&hitRow(row)),
    query:id('workbench-search-input')?.value??'',
    pane:all.find(e=>e.getAttribute('role')==='tab'&&e.getAttribute('aria-selected')==='true'&&shown(e))?.dataset.testid??'',
    shortcuts:Boolean(id('keyboard-shortcuts-modal')?.open),groups:[...(id('keyboard-shortcuts-modal')?.querySelectorAll('h3')??[])].map(e=>e.textContent),
    chunk:performance.getEntriesByType('resource').some(e=>e.name.includes('keyboard-shortcuts-modal')),
    palette:Boolean(id('cc-command-palette')),steps:history.length,
    hints:{composer:text(id('native-focus-hint')),terminal:text(all.find(e=>e.tagName==='KBD'&&e.classList.contains('key-hint')&&shown(e))),sidebar:text(id('sidebar-shortcuts-help'))},
  };
  function hitRow(e){const b=e.getBoundingClientRect(),l=e.closest('.wb-list').getBoundingClientRect();return b.top>=l.top-1&&b.bottom<=l.bottom+1;}`;

const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const KEYS = {
  Escape: ['Escape', 27],
  Enter: ['Enter', 13, '\r'],
  Tab: ['Tab', 9],
  ArrowDown: ['ArrowDown', 40],
  ArrowUp: ['ArrowUp', 38],
  '/': ['Slash', 191, '/'],
  '?': ['Slash', 191, '?'],
  ',': ['Comma', 188, ','],
  '[': ['BracketLeft', 219, '['],
  ']': ['BracketRight', 221, ']'],
};

function keyboard(page) {
  /** One real key press, `Shift+Escape` style. Bare printable keys also type their character. */
  return async (...chords) => {
    for (const chord of chords) {
      const names = chord.split('+');
      const key = names.pop();
      const modifiers = names.reduce((bits, name) => bits | MODIFIERS[name], 0);
      const digit = /^\d$/.test(key);
      const [code, keyCode, text] = KEYS[key] ?? [
        `${digit ? 'Digit' : 'Key'}${key.toUpperCase()}`,
        key.toUpperCase().charCodeAt(0),
        key,
      ];
      const event = {
        key: modifiers & MODIFIERS.Shift && !digit && key.length === 1 ? key.toUpperCase() : key,
        code,
        modifiers,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      };
      const typed = text && !modifiers ? { text } : {};
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...typed });
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    }
  };
}

async function chatComposer({ page, drive, press }, chat) {
  const { reach, shot } = drive;
  await open({ page }, `#sessions?nativePanes=${encodeURIComponent(`local:${chat.id}`)}`);
  const ready = await reach((s) => s.composer, 'composer');
  assert.notEqual(ready.focus, 'composer', 'opening a page does not take focus');
  assert.equal(ready.hints.sidebar, '?');
  assert.equal(ready.hints.composer, 'i focus · Shift+Esc leave');

  const composer = (label) => reach((s) => s.focus === 'composer' && s.chat === chat.id, label);
  await press('i');
  assert.equal((await composer('i focuses the composer')).draft, '', 'i is not typed');
  await page.session.call('Input.insertText', { text: 'draft' });
  await press('i', '/', 'g', 'f', '?');
  const typed = await composer('bare keys are text in a composer');
  assert.equal(typed.draft, 'drafti/gf?');
  await press('Shift+Escape');
  await reach((s) => s.focus === 'page', 'Shift+Escape leaves the composer');
  await press('Shift+Escape');
  assert.equal((await composer('Shift+Escape returns')).caret, typed.draft.length, 'caret at end');
  await press('Shift+Escape', '/');
  await composer('/ focuses the composer');
  await press('Shift+Escape', 'Meta+Shift+l');
  await composer('Cmd+Shift+L focuses the composer');
  await shot('1-composer');
  log('composer');
}

const pane = () => tmux('capture-pane', '-p', '-t', 'kb-shell');

async function terminal(ctx) {
  const { page, drive, press, client } = ctx;
  const { reach, shot } = drive;
  const worker = await until(async () => {
    const { workers } = await client.call('tmux.worker.list', {});
    return workers.find((candidate) => candidate.ref.session === 'kb-shell');
  }, 'tmux inventory');
  const { nodeId, session, target } = worker.ref;
  const link = new URLSearchParams({ worker: JSON.stringify({ nodeId, session, target }) });
  await open({ page }, `#sessions?${link}`);
  await reach((s) => s.live && s.focus === 'terminal', 'terminal attached', 60_000);
  await press('Shift+Escape');
  const left = await reach((s) => s.focus === 'page', 'Shift+Escape leaves the terminal');
  assert.equal(left.hints.terminal, 'Shift+Esc');
  for (const key of ['i', '/', 'Shift+Escape', 'Meta+Shift+l']) {
    await press(key);
    await reach((s) => s.focus === 'terminal', `${key} focuses the terminal`);
    await press('Shift+Escape');
    await reach((s) => s.focus === 'page', `left after ${key}`);
  }
  assert.doesNotMatch(pane(), /[^\s]/, 'no shortcut reached the shell');
  await press('i');
  await reach((s) => s.focus === 'terminal', 'terminal again');
  // `cat -v` on a raw tty shows every byte it gets.
  await press('i', '/', 'j', 'k', 'g', 'f', '?', '1', 'Escape');
  await until(() => pane().includes('i/jkgf?1^['), 'bare keys and Escape reach the shell');
  await press('Control+c');
  await until(() => pane().includes('^[^C'), 'Ctrl+C reaches the shell');
  assert.equal((await drive.state()).focus, 'terminal');
  await shot('2-terminal');
  await press('Meta+Shift+l');
  await reach((s) => s.focus === 'page', 'Cmd+Shift+L leaves the terminal');
  assert.match(pane(), /i\/jkgf\?1\^\[\^C\s*$/, 'leaving sends nothing');
  // A connection that drops and returns is nobody's request: focus stays where the operator left it.
  assert.equal(await reconnect(ctx), 'page', 'a recovered terminal leaves focus alone');
  await open({ page }, `#sessions?${link}`);
  await reach((s) => s.live && s.focus === 'terminal', 'opened again');
  assert.equal(await reconnect(ctx), 'terminal', 'and returns it to the terminal they were in');
  await press('Shift+Escape');
  await reach((s) => s.focus === 'page', 'left the recovered terminal');
  log('terminal');
}

/** Drops the page's gateway connection, and answers where focus is once the terminal is back. */
async function reconnect({ drive }) {
  await drive.read(
    "window.proofView=all.find(e=>e.tagName==='TERMINAL-VIEW');window.proofSockets.forEach(s=>s.close());return true;",
  );
  // A tmux pane gets a new view once the connection is back.
  await until(
    () =>
      drive.read(
        "return all.some(e=>e.tagName==='TERMINAL-VIEW'&&e!==window.proofView&&e._attachPhase==='live');",
      ),
    'terminal recovered',
    30_000,
  );
  return (await drive.state()).focus;
}

async function workbench({ page, drive, press, create }, [alpha, beta]) {
  const { reach, shot, click } = drive;
  const keyOf = (chat) => `native:local/${chat.id}`;
  // Open chat panes are restored with the page and take the place of the rail.
  await press('Alt+Shift+w');
  await reach((s) => !s.composer && !s.hash.includes('nativePanes=local'), 'panes closed');
  await click("id('sessions-workbench-enable-btn')");
  await open({ page }, '#sessions');
  const start = await reach((s) => s.rows.includes(keyOf(beta)), 'rail');
  assert.equal(start.focus, 'page');

  await press('j');
  await reach((s) => s.row === start.rows[0] && s.focus === 'row', 'j selects the first row');
  for (const [key, index] of [
    ['j', 1],
    ['ArrowDown', 2],
    ['k', 1],
    ['ArrowUp', 0],
    ['Alt+]', 1],
    ['Alt+[', 0],
  ]) {
    await press(key);
    await reach((s) => s.row === start.rows[index] && s.rowShown, `${key} steps the rail`);
  }
  assert.equal((await drive.state()).steps, start.steps, 'stepping adds no Back entries');

  const stepTo = async (key) => {
    for (const _ of start.rows) {
      if ((await drive.state()).row === key) return;
      await press('j');
      await drive.state();
    }
    await reach((s) => s.row === key, `step to ${key}`);
  };
  await stepTo(keyOf(beta));
  await press('2');
  await reach((s) => s.pane === 'workbench-tab-diff-prs', '2 opens the second pane');
  await press('1');
  await reach((s) => s.pane === 'workbench-tab-chat', '1 opens the first pane');
  await shot('3-workbench');
  await press('Enter');
  const opened = await reach((s) => s.focus === 'composer', 'Enter focuses the session');
  assert.equal(opened.chat, beta.id);
  assert.equal(opened.draft, '', 'Enter sent and typed nothing');

  await press('Shift+Escape', 'g', 's');
  await reach((s) => s.bench && s.rows.length > 0, 'g s returns to the rail');
  // Tab moves focus between rows without selecting. Enter opens the row in focus.
  await stepTo(keyOf(beta));
  await press('Tab', 'Enter');
  const tabbed = await reach((s) => s.focus === 'composer', 'Enter after Tab');
  assert.equal(tabbed.chat, alpha.id, 'the row in focus, not the one selected');
  await press('Shift+Escape', 'g', 's');
  await reach((s) => s.bench && s.rows.length > 0, 'the rail after Tab');
  // Escape while Enter still waits for its results: they must not open anything.
  await press('f');
  await reach((s) => s.focus === 'search', 'f for a slow search');
  await drive.read('window.proofListDelay=700;return true;');
  await page.session.call('Input.insertText', { text: 'kb-alpha' });
  await press('Enter', 'Escape');
  const dropped = await reach((s) => s.rows.length === 1, 'the slow results');
  assert.ok(dropped.bench && dropped.focus !== 'composer', 'Escape drops a waiting Enter');
  await open({ page }, '#sessions');
  await reach((s) => s.rows.length > 1, 'the rail unfiltered');
  await press('f');
  await reach((s) => s.focus === 'search', 'f focuses search');
  await page.session.call('Input.insertText', { text: 'kb-beta' });
  await reach((s) => s.rows.length === 1, 'search narrows the rail');
  // A session arriving in the background re-renders the rail under the search box.
  await create({ name: 'kb-beta-late' });
  const late = await reach((s) => s.rows.length === 2, 'a new session arrives', 60_000);
  assert.equal(late.focus, 'search', 'background updates do not move focus');
  await press('Escape');
  const kept = await reach((s) => s.focus !== 'search', 'Escape leaves search');
  assert.equal(kept.query, 'kb-beta', 'Escape keeps the search');
  await press('j');
  await reach((s) => s.focus === 'row', 'the rail steps again');
  await press('f');
  await reach((s) => s.focus === 'search', 'f again');
  await page.session.call('Input.insertText', { text: 'kb-alpha' });
  // At once, before the typing pause: the rows on screen still answer the previous search.
  await press('Enter');
  const found = await reach((s) => s.focus === 'composer', 'Enter opens the first match');
  assert.equal(found.chat, alpha.id);

  await press('Shift+Escape', 'g', 's');
  await reach((s) => s.bench && s.rows.length > 0, 'the rail again');
  await press('f');
  await reach((s) => s.bench && s.focus === 'search', 'search for the terminal');
  await page.session.call('Input.insertText', { text: 'kind:terminal kb-shell' });
  await press('Enter');
  await reach((s) => s.live && s.focus === 'terminal', 'Enter opens a terminal row', 60_000);
  await press('Shift+Escape');
  await reach((s) => s.focus === 'page', 'and Shift+Escape leaves it');
  log('workbench');
}

async function shell({ page, drive, press }, alpha) {
  const { reach, shot } = drive;
  await press('g', 'f');
  await reach((s) => s.hash.startsWith('#fleet'), 'g f');
  for (const [key, route] of [
    ['d', 'decisions'],
    ['p', 'prs'],
    ['r', 'drops'],
    [',', 'config'],
    ['s', 'sessions'],
  ]) {
    await press('g', key);
    await reach((s) => s.hash.startsWith(`#${route}`), `g ${key}`);
  }
  await reach((s) => s.rows.length > 0, 'rail');
  await press('j');
  const before = await reach((s) => s.focus === 'row', 'on a row');
  assert.equal(before.chunk, false, 'the reference is not loaded until asked for');
  await press('?');
  const shown = await reach((s) => s.shortcuts, '? opens the reference');
  assert.equal(shown.chunk, true, 'from its own chunk');
  assert.deepEqual(shown.groups, [
    'Global',
    'Navigation',
    'Find',
    'Sessions & Input',
    'Terminal',
    'Slot View',
  ]);
  await shot('4-shortcuts');
  await press('j', 'g', 'f');
  assert.equal((await drive.state()).row, before.row, 'keys stay in the dialog');
  await press('Escape');
  await reach((s) => !s.shortcuts && s.focus === 'row', 'Escape closes it and restores focus');
  await press('?');
  await reach((s) => s.shortcuts, 'open again');
  for (const event of pointerGestureEvents({ x: 8, y: 430 }))
    await page.session.call('Input.dispatchMouseEvent', event);
  await reach((s) => !s.shortcuts && s.focus === 'row', 'the backdrop closes it');

  await press('Meta+Shift+k');
  await reach((s) => s.palette && s.focus === 'input', 'palette');
  await page.session.call('Input.insertText', { text: 'focus session search' });
  await press('Enter');
  await reach((s) => !s.palette && s.focus === 'search', 'palette focuses session search');
  await press('Escape');
  await open({ page }, `#native?sessionId=${alpha.id}&executionNodeId=local`);
  await reach((s) => s.composer, 'chat');
  for (const [query, check] of [
    ['focus message', (s) => s.focus === 'composer'],
    ['keyboard shortcuts', (s) => s.shortcuts],
  ]) {
    await press('Meta+Shift+k');
    await reach((s) => s.palette && s.focus === 'input', 'palette again');
    await page.session.call('Input.insertText', { text: query });
    await press('Enter');
    await reach((s) => !s.palette && check(s), `palette: ${query}`);
  }
  await press('Escape');
  await reach((s) => !s.shortcuts, 'closed');
  log('shell');
}

/** Breaks one piece in the page, and requires the check that covers it to fail. */
async function breakChecks({ page, drive, press }, alpha) {
  const proto = (tag) => `customElements.get('${tag}').prototype`;
  const chat = `#native?sessionId=${alpha.id}&executionNodeId=local`;
  const breaks = [
    [
      'focusComposer',
      chat,
      (s) => s.composer,
      `${proto('native-session-view')}.focusComposer=()=>false;`,
      ['i'],
      (s) => s.focus === 'composer',
    ],
    [
      'focusSearch',
      '#sessions',
      (s) => s.rows.length > 0,
      `all.find(e=>e.tagName==='SESSIONS-WORKBENCH')._keyboard.focusSearch=()=>false;`,
      ['f'],
      (s) => s.focus === 'search',
    ],
    [
      'stepToRow',
      '#sessions',
      (s) => s.rows.length > 0,
      `${proto('sessions-workbench')}.stepToRow=()=>{};`,
      ['j'],
      (s) => s.row !== '',
    ],
    [
      'focusedRow',
      '#sessions',
      (s) => s.rows.length > 2,
      `all.find(e=>e.tagName==='SESSIONS-WORKBENCH')._keyboard.focusedRow=()=>undefined;`,
      ['j', 'Tab', 'j'],
      (s) => s.row === s.rows[2],
    ],
    [
      'page shortcuts',
      '#sessions',
      (s) => s.rows.length > 0,
      "window.addEventListener('keydown',e=>{if(e.key==='g'||e.key==='?')e.stopImmediatePropagation();},true);",
      ['g', 'f', 'Escape', '?'],
      (s) => s.hash.startsWith('#fleet') || s.shortcuts,
    ],
  ];
  const broken = [];
  for (const [name, route, ready, damage, keys, check] of breaks) {
    for (const damaged of [true, false]) {
      await open({ page }, route);
      await drive.reach(ready, `${name} page`);
      if (damaged) await drive.read(`${damage}return true;`);
      await press(...keys);
      const worked = await until(async () => check(await drive.state()), name, 1_500).then(
        () => true,
        () => false,
      );
      assert.equal(worked, !damaged, `${name} ${damaged ? 'broken' : 'restored'}`);
    }
    broken.push(name);
  }
  log('break checks', broken.join(', '));
  return broken;
}

/** The xterm must hand the key back: with its handler gone, Shift+Escape goes to the shell. */
async function breakTerminal({ drive, press }) {
  await press('i');
  await drive.reach((s) => s.focus === 'terminal', 'terminal');
  const swap = (handler) =>
    drive.read(`const t=all.find(e=>e.tagName==='TERMINAL-VIEW')._terminal;${handler}return true;`);
  await swap('window.kept=t._core._customKeyEventHandler;t.attachCustomKeyEventHandler(()=>true);');
  await press('Shift+Escape');
  await until(() => /\^\[\s*$/.test(pane()), 'without its handler the shell gets the key');
  assert.equal((await drive.state()).focus, 'terminal', 'and focus stays');
  await swap('t.attachCustomKeyEventHandler(window.kept);');
  await press('Shift+Escape');
  await drive.reach((s) => s.focus === 'page', 'restored');
  log('terminal break check');
}

async function prove({ client, create, page, drive }) {
  await resize(page, 1280, 860, false);
  tmux('new-session', '-d', '-s', 'kb-shell', 'stty raw -echo; exec cat -v');
  // Lets the proof drop the gateway connection and slow the session list down.
  await page.session.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.proofSockets=new Set();const send=WebSocket.prototype.send;
      WebSocket.prototype.send=function(data){window.proofSockets.add(this);
        if(window.proofListDelay&&String(data).includes('workbench.list'))setTimeout(()=>send.call(this,data),window.proofListDelay);
        else send.call(this,data);};`,
  });
  const chats = [];
  for (const name of ['kb-alpha', 'kb-beta'])
    chats.push((await until(() => create({ name }), name, 90_000)).session);
  const ctx = { client, create, page, drive, press: keyboard(page) };
  await chatComposer(ctx, chats[0]);
  await terminal(ctx);
  await breakTerminal(ctx);
  await workbench(ctx, chats);
  await shell(ctx, chats[0]);
  const broken = await breakChecks(ctx, chats[0]);
  return { broken: ['terminal key handler', ...broken] };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
