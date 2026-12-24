// The IDE layout of Slot View, for prove-slot-workbench.mjs: what the page shows, and the checks.
import assert from 'node:assert/strict';

import { ALT, META } from './proof-keyboard.mjs';
import { resize, until } from './sessions-proof-stack.mjs';
import {
  changedFile,
  chatText,
  clickTerminalText,
  drag,
  inChat,
  quickOpen,
  STATE as CHAT_STATE,
  testid,
} from './slot-workbench-page.mjs';

/** What the IDE layout shows, or null in Chat mode. */
const IDE_STATE = `(()=>{const ide=id('slot-ide');if(!ide)return null;
  const box=n=>{const b=id(n)?.getBoundingClientRect();return b?{width:Math.round(b.width),height:Math.round(b.height),left:Math.round(b.left),top:Math.round(b.top)}:null;};
  const tool=n=>[...(id(n)?.querySelectorAll('.sv-ide-body')??[])].find(shown)?.dataset.tool??'';
  const panes=ids('slot-editor-pane').map(pane=>{
    const tabs=[...pane.querySelector('tab-bar').shadowRoot.querySelectorAll('[role=tab]')];
    const viewer=pane.querySelector('code-viewer');
    return {tabs:tabs.map(t=>(t.querySelector('.diff-indicator')?'diff:':'')+t.dataset.path+(t.classList.contains('preview')?'?':'')+(t.classList.contains('active')?'*':'')).join(' '),
      caret:viewer?._editor?.getPosition()?.lineNumber??0,
      text:walk(pane).filter(e=>!e.children.length&&!/^(STYLE|SCRIPT)$/.test(e.tagName)&&shown(e)).map(text).filter(Boolean).join(' ').slice(0,900),
      width:Math.round(pane.getBoundingClientRect().width)};});
  return {area:ide.dataset.area,sidebar:tool('slot-sidebar'),panel:tool('slot-panel'),
    dock:ide.querySelector('.sv-ide-main').dataset.dock,panes,editors:panes.map(p=>p.tabs).join(' | '),
    panelTabs:[...(id('slot-panel')?.querySelectorAll('[role=tab]')??[])].map(t=>t.dataset.testid.slice(11)).join(' '),
    streams:all.find(e=>e.tagName==='RESOURCE-GRID'&&shown(e))?.streams?.map(s=>s.resourceId).join()??(id('slot-streams')?'open':''),
    gate:all.some(e=>e.tagName==='READY-WORKSPACE'&&shown(e)),
    changes:text(id('slot-activity-changes')),
    box:{sidebar:box('slot-sidebar'),editor:box('slot-editor'),streams:box('slot-streams'),panel:box('slot-panel')}};})()`;

/** What the page shows in either mode. */
export const STATE = CHAT_STATE.replace(/\};$/, `,ide:${IDE_STATE}};`);

const activity = (tool) => testid(`slot-activity-${tool}`);
const panelTab = (tool) => testid(`slot-panel-${tool}`);
/** The last element on screen with this text, in the sidebar. */
const inSidebar = (label) =>
  `[...walk(id('slot-sidebar'))].filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()===${JSON.stringify(label)}).at(-1)`;
const editorTab = (path, part = '') =>
  `ids('workspace-open-tab').find(e=>e.dataset.path===${JSON.stringify(path)})${part}`;

export async function proveIde(ctx, { visit, reloaded, settled, askForLinks, goTo, log }) {
  const { drive, keys, page, call, runs } = ctx;
  const ide = (check, label) => drive.reach((s) => s.ide && check(s.ide, s), label);

  /** Shows a list in the sidebar; a click on the open one would close it. */
  async function sidebar(tool) {
    if ((await drive.state()).ide.sidebar !== tool) await drive.click(activity(tool));
    await ide((s) => s.sidebar === tool, tool);
  }

  /** Every slot opens with its files, an empty editor and its chat or terminal. */
  async function firstLook() {
    for (const slot of ['wb-chat', 'wb-ready', 'wb-review', 'wb-tmux']) {
      const s = await visit(slot);
      const chat = slot !== 'wb-tmux';
      assert.deepEqual(
        [s.ide?.sidebar, s.ide?.editors, s.ide?.panel, s.ide?.dock, s.ide?.streams],
        ['files', '', 'session', 'right', ''],
        slot,
      );
      assert.ok(!/layout|tab=|workbench/.test(s.hash), `no default in the address: ${s.hash}`);
      await drive.reach((n) => Boolean(n.chat) === chat && n.terminal === !chat, `${slot} session`);
      assert.deepEqual([s.gateCard, s.badge], slot.startsWith('wb-re') ? [true, '1'] : [false, '']);
      const { sidebar, editor, panel } = s.ide.box;
      assert.ok(sidebar.left < editor.left && editor.left < panel.left, 'left to right');
      assert.ok(editor.width > 500, `the editor has room: ${editor.width}`);
      await drive.shot(`ide-1-${slot}`);
    }
    log('ide first look');
  }

  /** Whatever opens a file, the sidebar and the panel stay as they are. */
  async function openers() {
    await askForLinks('');
    await drive.click(chatText('src/app.ts:42'));
    const opened = await ide((s) => s.editors === 'src/app.ts?*', 'a chat link opens the file');
    assert.deepEqual([opened.ide.sidebar, opened.ide.panel], ['files', 'session'], 'beside both');
    await ide((s) => s.panes[0].caret === 42, 'at its line');

    await drive.click(activity('changes'));
    const changes = await ide((s) => s.sidebar === 'changes', 'Source Control');
    assert.match(changes.ide.changes, /^[1-9]/, 'its icon counts the changes');
    await drive.click(inSidebar('app.ts'));
    const diff = await ide((s) => s.editors === 'diff:src/app.ts?*', 'a change opens its diff');
    assert.deepEqual([diff.ide.sidebar, diff.ide.panel], ['changes', 'session']);
    await drive.click(`ids('slot-editor-body')[0].querySelector('.sv-mode-toggle')`);
    await ide((s) => s.editors === 'src/app.ts?*', 'Code shows the file');

    await drive.click(activity('search'));
    await ide((s) => s.sidebar === 'search', 'Search');
    await drive.click(`document.querySelectorAll('.sv-search-mode-btn')[1]`);
    await drive.click(`document.querySelector('.sv-search-input')`);
    await keys.type('committed on the branch');
    await keys.press('Enter');
    await drive.click(`document.querySelector('.sv-search-match')`);
    const found = await ide(
      (s) => /src\/committed\.ts\?\*/.test(s.editors),
      'a result, as a preview',
    );
    assert.deepEqual([found.ide.sidebar, found.ide.panel], ['search', 'session']);

    await drive.click(activity('branch'));
    await drive.click(
      `[...walk(all.find(e=>e.tagName==='BRANCH-CHANGED-FILES').shadowRoot)].filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()==='committed.ts').at(-1)`,
    );
    await ide((s) => /diff:branch:.*committed\.ts/.test(s.editors), 'a branch change');
    await drive.click(chatText('proof notes'));
    await ide(
      (s, all) =>
        /drop:proof-notes\??\*/.test(s.editors) && /first point/.test(all.ide.panes[0].text),
      'a drop',
    );
    await drive.click(chatText('step output'));
    await ide((s) => /run-step:monitor\??\*/.test(s.editors), 'a run step');
    await drive.click(chatText('live device'));
    const live = await ide((s) => s.streams === 'ios-sim', 'a device, beside the editor');
    assert.deepEqual([live.ide.panel, live.ide.sidebar], ['session', 'branch']);
    await drive.shot('ide-2-streams');
    // The narrowest window that still shows everything, with everything open.
    await resize(page, 1024, 900, false);
    const tight = await ide((s) => s.streams && s.box.streams, 'all of it at 1024px');
    const { sidebar: list, editor, streams, panel } = tight.ide.box;
    for (const [left, right] of [
      [list, editor],
      [editor, streams],
      [streams, panel],
    ])
      assert.ok(
        left.width >= 100 && left.left + left.width <= right.left,
        JSON.stringify(tight.ide.box),
      );
    assert.ok(panel.left + panel.width <= 1024 - 40 && !tight.overflow, JSON.stringify(panel));
    await drive.shot('ide-2-streams-1024');
    // A wide app sidebar leaves no room for all of it, so one part has the width.
    const hash = await page.evaluate('location.hash');
    await goTo(`${hash}&panels=sidebar&sidebarWidth=420`);
    const cramped = await ide((s) => s.area, 'one part at a time');
    assert.equal(cramped.overflow, 0, 'and nothing is cut off');
    await drive.shot('ide-2-cramped');
    await goTo(hash);
    await ide((s) => !s.area, 'all of it again');
    await resize(page, 1600, 1000, false);
    await drive.click(testid('slot-rail-streams'));
    await ide((s) => !s.streams, 'and away');

    await quickOpen(ctx, 'app');
    await keys.press('Enter');
    await ide((s) => /src\/app\.ts\??\*/.test(s.editors), 'Quick Open');
    await drive.click(
      inChat("e.tagName==='SUMMARY'&&e.parentElement.querySelector('.turn-files')"),
    );
    await drive.click(changedFile('app.ts'));
    await ide((s) => /diff:src\/app\.ts\??\*/.test(s.editors), 'a file the turn changed');
    log('ide openers');
  }

  /** The tab bar: preview, pin, close, a new file, and two editors side by side. */
  async function tabs() {
    await visit('wb-tmux');
    await sidebar('files');
    await clickTerminalText(ctx, 'src/app.ts:42');
    await ide((s) => s.editors === 'src/app.ts?*' && s.panes[0].caret === 42, 'a terminal link');
    await drive.click(inSidebar('README.md'));
    await ide((s) => s.editors === 'README.md?*', 'a preview takes the place of the last one');
    const at = await drive.read(
      `const b=${editorTab('README.md')}.getBoundingClientRect();return {x:b.left+20,y:b.top+10}`,
    );
    for (const clickCount of [1, 2])
      for (const type of ['mousePressed', 'mouseReleased'])
        await page.session.call('Input.dispatchMouseEvent', {
          type,
          ...at,
          button: 'left',
          clickCount,
        });
    await ide((s) => s.editors === 'README.md*', 'a double click keeps it');
    await clickTerminalText(ctx, 'src/app.ts:42', ALT);
    const split = await ide((s) => s.editors === 'README.md* | src/app.ts?*', 'Alt+click splits');
    assert.ok(
      split.ide.panes.every(({ width }) => width > 200),
      'two editors with room',
    );
    const [left] = split.ide.panes;
    await drag(ctx, testid('slot-divider-split'), 90, 0);
    await ide((s) => s.panes[0].width > left.width + 60, 'the divider between them moves');
    await quickOpen(ctx, 'committed');
    await keys.press('Enter');
    await ide(
      (s) => /^README\.md\* \| src\/committed\.ts\??\*$/.test(s.editors),
      'the editor in use',
    );
    await drive.read(`${editorTab('README.md')}.focus()`);
    await keys.press('Delete');
    await ide((s) => s.editors === 'src/committed.ts?*', 'Delete closes a tab');
    await until(
      () =>
        drive.read(
          `const e=${editorTab('src/committed.ts')};return e.getRootNode().activeElement===e`,
        ),
      'the focus on the tab that is left',
    );
    await keys.press('w', META);
    await ide((s) => s.editors === '', 'Cmd+W closes the file on screen');
    await until(
      () => drive.read(`return document.activeElement===${testid('slot-new-file-tab')}`),
      'the focus stays in the editor',
    );
    await drive.click(testid('slot-new-file-tab'));
    await until(() => drive.read(`return document.activeElement?.matches('.sv-new-file-input')`));
    await keys.type('missing/new.md');
    await keys.press('Enter');
    await until(
      () =>
        drive.read(
          `const e=document.querySelector('.sv-new-file-error');return Boolean(e)&&shown(e)&&/missing/.test(text(e))`,
        ),
      'why it could not be created',
    );
    await drive.read(`document.querySelector('.sv-new-file-input').select()`);
    await keys.type('new.md');
    await keys.press('Enter');
    await ide((s) => /^new\.md\*$/.test(s.editors), 'a new file opens');
    await drive.click(editorTab('new.md', `.querySelector('[data-testid=workspace-tab-close]')`));
    await ide((s) => s.editors === '', 'its close button');
    log('ide tabs');
  }

  /** Sidebar and panel: collapse, dock, sizes, and what a reload and another slot keep. */
  async function layout() {
    await visit('wb-tmux');
    await sidebar('changes');
    const { width } = (await drive.state()).ide.box.sidebar;
    await drag(ctx, testid('slot-divider-sidebar'), 100, 0);
    const wide = (await ide((s) => s.box.sidebar.width > width + 80, 'wider')).ide.box.sidebar
      .width;
    await drive.click(panelTab('task'));
    await ide((s) => s.panel === 'task', 'Task');
    await drive.click(testid('slot-panel-dock-bottom'));
    const below = await ide(
      (s) => s.dock === 'bottom' && s.box.panel.top > s.box.editor.top + 100,
      'below',
    );
    await drag(ctx, testid('slot-divider-bottom'), 0, -80);
    await ide((s) => s.box.panel.height > below.ide.box.panel.height + 60, 'taller');
    const kept = await reloaded('wb-tmux');
    assert.deepEqual(
      [kept.ide.sidebar, kept.ide.panel, kept.ide.dock],
      ['changes', 'task', 'bottom'],
    );
    assert.ok(Math.abs(kept.ide.box.sidebar.width - wide) <= 2, 'with its size');
    const other = await visit('wb-ready');
    assert.deepEqual(
      [other.ide.sidebar, other.ide.panel, other.ide.dock],
      ['changes', 'session', 'bottom'],
    );
    await drive.click(activity('changes'));
    await ide((s) => !s.sidebar, 'the active icon closes the sidebar');
    await keys.press('B', META | 8);
    await ide((s) => s.sidebar === 'changes', 'the shortcut opens it again');
    await drive.click(testid('slot-panel-close'));
    const hidden = await ide((s) => !s.panel, 'the panel closes');
    assert.equal(hidden.badge, '1', 'its gate still shows a count');
    assert.equal((await reloaded('wb-ready')).ide.panel, '', 'closed after a reload');
    await drive.click(testid('slot-rail-chat'));
    await ide((s) => s.panel === 'session', 'one click opens it');
    await drive.click(testid('slot-panel-dock-right'));
    await ide((s) => s.dock === 'right', 'beside the editor');
    await visit('wb-tmux');
    await drive.click(panelTab('session'));
    await drive.click(activity('files'));
    await ide((s) => s.sidebar === 'files' && s.panel === 'session', 'as it was');
    log('ide layout');
  }

  /** A gate waits with a count and is decided in the panel, over no file. */
  async function gate() {
    await visit('wb-ready');
    await sidebar('files');
    await drive.click(inSidebar('README.md'));
    await ide((s) => s.editors === 'README.md?*', 'a file');
    await drive.click(testid('slot-gate-open'));
    const open = await drive.reach((s) => s.ide.gate && s.ide.panel === 'gate', 'the gate');
    assert.deepEqual([open.ide.editors, open.ide.sidebar], ['README.md?*', 'files']);
    await drive.shot('ide-3-gate');
    const again = await reloaded('wb-ready');
    assert.deepEqual(
      [again.ide.panel, again.ide.editors, again.ide.sidebar],
      ['gate', 'README.md?*', 'files'],
    );
    await drive.click(panelTab('session'));
    await ide((s) => s.panel === 'session', 'back in the chat');
    assert.equal(
      (await call('run.get', { runId: runs['wb-ready'] })).run.decisions[0].resolvedAction,
      undefined,
    );
    log('ide gate');
  }

  /** The two layouts keep their own tabs, and the file on screen comes along. */
  async function modes() {
    await visit('wb-chat');
    if ((await drive.state()).ide.editors) {
      await drive.click(chatText('src/app.ts:42'));
      await ide((s) => /src\/app\.ts\??\*/.test(s.editors), 'the file');
    }
    await drive.click(`id('native-message')`);
    await keys.type('half a thought');
    await drive.click(testid('slot-mode-chat'));
    const chat = await drive.reach(
      (s) => !s.ide && s.position === 'side' && s.composer,
      'Chat mode',
    );
    assert.equal(chat.shows, 'file:src/app.ts');
    assert.match(chat.hash, /layout=chat/);
    assert.equal(
      await drive.read(`return id('native-message').value`),
      'half a thought',
      'the draft',
    );
    await drive.read(`id('native-message').select()`);
    await keys.press('Backspace');
    await drive.shot('arthur-3-chat-mode');
    await goTo('#runs');
    await drive.reach((s) => !s.slot, 'Runs');
    await goTo('#slot/wb-chat');
    assert.equal((await settled('wb-chat')).ide, null, 'the choice is kept');
    await visit('wb-tmux', '?layout=ide');
    assert.ok((await drive.state()).ide, 'an address can ask for the other one');
    assert.equal((await visit('wb-tmux')).ide, null, 'for that visit');
    await drive.click(testid('slot-mode-ide'));
    await ide(() => true, 'IDE mode');
    log('ide modes');
  }

  /** What Arthur gets to see. */
  async function pictures() {
    await visit('wb-chat');
    await sidebar('changes');
    await drive.click(chatText('the module'));
    await ide(
      (s) => s.sidebar === 'changes' && /export const app22/.test(s.panes[0].text),
      'a file',
    );
    await drive.shot('arthur-1-ide');
    await drive.click(`${inSidebar('app.ts')}`);
    await ide((s) => /diff:src\/app\.ts\??\*/.test(s.editors), 'its diff');
    await quickOpen(ctx, 'committed');
    await keys.press('Enter', META);
    await ide(
      (s) => s.panes.length === 2 && /src\/committed\.ts\??\*/.test(s.panes[1].tabs),
      'beside it',
    );
    await drive.click(testid('slot-panel-dock-bottom'));
    await ide((s) => s.dock === 'bottom', 'the chat below');
    await drive.shot('arthur-2-ide-bottom-split');
    await drive.click(testid('slot-panel-dock-right'));
    log('ide pictures');
  }

  /** A phone shows one part at a time, each with the whole width. */
  async function phone() {
    await resize(page, 390, 844, true);
    const first = await visit('wb-chat');
    assert.deepEqual([first.ide.area, Boolean(first.composer)], ['panel', true], 'the chat first');
    await drive.shot('arthur-4-phone');
    for (const [open, area, box] of [
      [activity('files'), 'sidebar', 'sidebar'],
      [testid('slot-rail-editor'), 'editor', 'editor'],
      [testid('slot-rail-chat'), 'panel', 'panel'],
    ]) {
      await drive.click(open);
      const seen = await ide((s) => s.area === area && s.box[box]?.width >= 310, area);
      assert.equal(Object.values(seen.ide.box).filter(Boolean).length, 1, `${area} alone`);
      await drive.shot(`ide-4-phone-${area}`);
    }
    await drive.click(chatText('src/app.ts:42'));
    await ide(
      (s) => s.panes.length === 1 && s.panes[0].width >= 310 && s.panes[0].caret === 42,
      'a link shows the editor',
    );
    await drive.shot('ide-4-phone-file');
    assert.equal((await reloaded('wb-chat')).ide.area, 'editor', 'after a reload too');
    await drive.click(testid('slot-rail-chat'));
    await drive.reach((s) => s.composer, 'the chat again');
    await resize(page, 1600, 1000, false);
    const wide = await visit('wb-chat');
    assert.deepEqual([wide.ide.sidebar, wide.ide.panel], ['files', 'session'], 'both back');
    log('ide phone');
  }

  for (const part of [firstLook, openers, tabs, layout, gate, pictures, modes, phone]) await part();
  await until(async () => (await drive.state()).ide, 'IDE mode at the end');
}
