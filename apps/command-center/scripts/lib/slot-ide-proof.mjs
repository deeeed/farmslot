// The parts of Slot View side by side, for prove-slot-workbench.mjs.
import assert from 'node:assert/strict';

import { ALT, META } from './proof-keyboard.mjs';
import { resize, until } from './sessions-proof-stack.mjs';
import {
  activity,
  changedFile,
  chatText,
  clickTerminalText,
  dockButton,
  drag,
  editorTab,
  inChat,
  inSidebar,
  panelTab,
  quickOpen,
  testid,
} from './slot-workbench-page.mjs';

/** The checks by name; the caller chooses which to run. */
export function ideParts(ctx, { visit, reloaded, askForLinks, goTo, log }) {
  const { drive, keys, page, call, runs, sent } = ctx;
  const ide = (check, label) => drive.reach((s) => s.ide && check(s.ide, s), label);

  /** Shows a list in the sidebar; a click on the open one would close it. */
  async function sidebar(tool) {
    if ((await drive.state()).ide.sidebar !== tool) await drive.click(activity(tool));
    await ide((s) => s.sidebar === tool, tool);
  }

  /** The slot of the chat, whose worker has answered with the links. */
  async function withLinks() {
    if ((await visit('wb-chat')).links < 5) await askForLinks('');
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
      const { sidebar, editor, chat: column, panel } = s.ide.box;
      assert.ok(sidebar.left < editor.left && editor.left < column.left, 'left to right');
      assert.equal(panel, null, 'the panel is closed');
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
    assert.ok(
      sent.some(({ params }) => params?.resourceId === 'ios-sim'),
      'and its stream is asked for',
    );
    await drive.shot('ide-2-streams');
    // The narrowest window that still shows everything, with everything open.
    await resize(page, 1024, 900, false);
    const tight = await ide((s) => s.streams && s.box.streams, 'all of it at 1024px');
    const { sidebar: list, editor, streams, chat: panel } = tight.ide.box;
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
    // A wide app sidebar leaves no room for all of it: the chat stays, beside what was opened last.
    const hash = await page.evaluate('location.hash');
    await goTo(`${hash}&panels=sidebar&sidebarWidth=420`);
    const cramped = await ide((s) => s.fit === 'pair', 'two parts at a time');
    assert.equal(cramped.ide.panel, 'session');
    assert.ok(cramped.ide.box.editor && !cramped.ide.sidebar && !cramped.ide.streams, 'the file');
    assert.equal(cramped.overflow, 0, 'and nothing is cut off');
    await drive.shot('ide-2-cramped');
    await goTo(hash);
    await ide((s) => s.fit === 'all', 'all of it again');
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
    await drive.click(testid('slot-rail-panel'));
    await drive.click(panelTab('task'));
    await ide((s) => s.panel === 'task' && s.chat, 'Task, below the editor and beside the chat');
    await drive.click(testid('slot-panel-dock-bottom'));
    await ide((s) => s.panel === 'session', 'the chat joins the panel');
    await drive.click(panelTab('task'));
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
    await drive.click(dockButton('right'));
    await ide((s) => s.dock === 'right', 'beside the editor');
    await visit('wb-tmux');
    await drive.click(testid('slot-panel-close'));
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
    const open = await ide((s) => s.gate === 'ready' && s.panel === 'gate', 'the gate');
    assert.deepEqual([open.ide.editors, open.ide.sidebar], ['README.md?*', 'files']);
    await drive.shot('ide-3-gate');
    const again = await reloaded('wb-ready');
    assert.deepEqual(
      [again.ide.panel, again.ide.editors, again.ide.sidebar],
      ['gate', 'README.md?*', 'files'],
    );
    assert.ok(again.ide.chat, 'the chat stays beside it');
    await drive.click(testid('slot-panel-close'));
    await ide((s) => s.panel === 'session', 'the chat alone');
    assert.equal(
      (await call('run.get', { runId: runs['wb-ready'] })).run.decisions[0].resolvedAction,
      undefined,
    );
    log('ide gate');
  }

  /** The chat on every side: its place, its divider, its size, and what a reload keeps. */
  async function docks() {
    await visit('wb-chat');
    await drive.click(`id('native-message')`);
    await keys.type('half a thought');
    for (const [dock, by, before] of [
      ['left', [90, 0], ({ chat, activity: bar }) => chat.right <= bar.left],
      ['bottom', [0, -90], ({ panel, editor }) => panel.top >= editor.top + editor.height],
      ['right', [-90, 0], ({ chat, editor }) => chat.left >= editor.right],
    ]) {
      await drive.click(dockButton(dock));
      const at = await ide((s) => s.dock === dock && before(s.box), `docked ${dock}`);
      assert.equal(
        await drive.read(`return id('native-message').value`),
        'half a thought',
        'docking keeps what was typed',
      );
      const side = dock === 'bottom' ? 'height' : 'width';
      const part = dock === 'bottom' ? 'panel' : 'chat';
      const size = at.ide.box[part][side];
      await drag(ctx, testid(`slot-divider-${dock}`), ...by);
      const grown = await ide((s) => s.box[part][side] > size + 60, `${dock} grows away`);
      await drive.read(`${testid(`slot-divider-${dock}`)}.focus()`);
      await keys.press(
        dock === 'left' ? 'ArrowLeft' : dock === 'right' ? 'ArrowRight' : 'ArrowDown',
      );
      const kept = await ide((s) => s.box[part][side] < grown.ide.box[part][side] - 10, 'by key');
      const again = await reloaded('wb-chat');
      assert.equal(again.ide.dock, dock, 'after a reload');
      assert.ok(Math.abs(again.ide.box[part][side] - kept.ide.box[part][side]) <= 2, 'its size');
      assert.ok(before(again.ide.box), JSON.stringify(again.ide.box));
      await drive.shot(`ide-5-${dock}`);
      await drive.click(testid(dock === 'bottom' ? 'slot-panel-close' : 'slot-chat-close'));
      await ide((s) => !s.panel && s.box.rail, 'closed, with the button that opens it');
      await drive.click(testid('slot-rail-chat'));
      await ide((s) => s.panel === 'session' && s.dock === dock, 'open where it was');
      await drive.reach((s) => s.composer, 'the chat');
    }
    await drive.read(`id('native-message').select()`);
    await keys.press('Backspace');
    log('ide docks');
  }

  /** The chat in a column of its own, and the panel below the editor: each opens, sizes and stays alone. */
  async function columns() {
    await visit('wb-chat');
    await resize(page, 1440, 900, false);
    await drive.click(inSidebar('README.md'));
    await drive.click(`id('native-message')`);
    await keys.type('half a thought');
    // The very element, so a second mount of the chat cannot pass for the first.
    await drive.read(`window.__composer=id('native-message');return true`);
    const sameChat = async (label) =>
      assert.deepEqual(
        await drive.read(`const e=id('native-message');return [e.value,e===window.__composer]`),
        ['half a thought', true],
        label,
      );
    const besides = (dock) => (s) => {
      const { activity: bar, sidebar, editor, panel, chat } = s.box;
      return (
        s.dock === dock &&
        s.chat &&
        s.panel === 'task' &&
        !/session/.test(s.panelTabs) &&
        bar.right <= sidebar.left &&
        sidebar.right <= editor.left &&
        (dock === 'left' ? chat.right <= bar.left : chat.left >= editor.right) &&
        panel.top >= editor.top + editor.height &&
        Math.abs(panel.width - editor.width) <= 1 &&
        chat.top <= sidebar.top &&
        chat.top + chat.height >= panel.top + panel.height
      );
    };
    const goodPage = async () => assert.equal((await drive.state()).overflow, 0, 'no overflow');

    await drive.click(dockButton('left'));
    await drive.click(testid('slot-rail-panel'));
    const first = await ide((s) => s.panel === 'host-terminal' && s.chat, 'Terminal below');
    assert.equal(first.ide.panelTabs, 'host-terminal task problems', 'and no second Chat');
    await drive.click(panelTab('task'));
    const left = await ide(besides('left'), 'the chat left of the files, Task below the editor');
    await sameChat('docked left');
    await goodPage();
    await drive.shot('columns-left');
    await drag(ctx, testid('slot-divider-bottom'), 0, -60);
    const taller = await ide(
      (s) =>
        s.box.panel.height > left.ide.box.panel.height + 40 &&
        s.box.chat.width === left.ide.box.chat.width,
      'the panel gets taller, the chat stays',
    );

    await drive.click(dockButton('bottom'));
    const below = await ide((s) => s.dock === 'bottom' && s.panel === 'session', 'docked below');
    assert.equal(below.ide.panelTabs, 'session host-terminal task problems', 'four tabs together');
    assert.equal(
      below.ide.box.panel.height,
      taller.ide.box.panel.height,
      'at the size of the panel',
    );
    await sameChat('docked below');
    await goodPage();
    await drive.shot('columns-bottom');

    await drive.click(dockButton('right'));
    await ide(besides('right'), 'the chat on the right, Task below the editor again');
    await sameChat('docked right');
    await goodPage();
    await drive.shot('columns-right');
    await drive.click(dockButton('left'));
    await ide(besides('left'), 'left again');
    await sameChat('back on the left');

    await drive.click(testid('slot-chat-close'));
    await ide((s) => !s.chat && s.panel === 'task', 'the panel stays without the chat');
    await drive.click(testid('slot-rail-chat'));
    await ide(besides('left'), 'and the chat comes back');
    await sameChat('hidden and shown');
    const again = await reloaded('wb-chat');
    assert.ok(besides('left')(again.ide), JSON.stringify(again.ide.box));
    assert.ok(
      Math.abs(again.ide.box.panel.height - taller.ide.box.panel.height) <= 2,
      'the panel keeps its size',
    );
    await drive.click(testid('slot-panel-close'));
    await ide((s) => s.chat && !s.box.panel, 'the chat stays without the panel');
    assert.equal((await reloaded('wb-chat')).ide.box.panel, null, 'closed after a reload');

    await drive.click(testid('slot-rail-panel'));
    await ide(besides('left'), 'open with the tool it had');
    await resize(page, 390, 844, true);
    const phone = await visit('wb-chat');
    assert.deepEqual([phone.ide.fit, phone.overflow], ['one', 0], 'a phone shows one part');
    await drive.shot('columns-phone');
    await drive.click(panelTab('session'));
    await drive.reach((s) => s.composer && s.ide.box.chat.width >= 310, 'the chat of a phone');
    await goodPage();
    await drive.shot('columns-phone-chat');
    await resize(page, 1600, 1000, false);
    await ide(
      (s) => s.chat && s.dock === 'left' && s.panel === 'task' && s.box.panel,
      'the wide layout has both again',
    );
    await drive.click(testid('slot-panel-close'));
    await drive.click(dockButton('right'));
    await drive.read(`id('native-message').select()`);
    await keys.press('Backspace');
    await drive.click(
      editorTab('README.md', `.querySelector('[data-testid=workspace-tab-close]')`),
    );
    await ide((s) => s.editors === '', 'as it was');
    log('ide columns');
  }

  /** The chat and the rail are on screen beside the widest app sidebar, on every dock. */
  async function room() {
    const query = `?runId=${runs['wb-chat']}&tab=diff&panels=sidebar&sidebarWidth=420`;
    for (const [width, height, fit] of [
      [1920, 1080, 'all'],
      [1440, 900, 'all'],
      [1100, 800, 'pair'],
      [1010, 800, 'pair'],
    ]) {
      await resize(page, width, height, false);
      const seen = await visit('wb-chat', query);
      for (const dock of ['left', 'bottom', 'right']) {
        await drive.click(dockButton(dock));
        // Above the panel the other parts always have the room.
        const wanted = dock === 'bottom' ? 'all' : fit;
        const now = await ide((s) => s.dock === dock && s.fit === wanted, `${dock} at ${width}`);
        const { sidebar, chat: panel, rail } = now.ide.box;
        const boxes = JSON.stringify(now.ide.box);
        assert.deepEqual([now.ide.sidebar, now.ide.panel], ['branch', 'session'], boxes);
        assert.ok(rail.right === width && rail.width === 40 && rail.height > 300, boxes);
        assert.ok(
          panel.width >= (dock === 'bottom' ? 200 : 240) &&
            panel.left >= 420 &&
            panel.right <= rail.left &&
            (dock !== 'left' || panel.right <= sidebar.left),
          boxes,
        );
        assert.ok(sidebar.width >= 120, boxes);
        assert.equal(now.overflow, 0, 'nothing beside the page');
        await drive.shot(`ide-7-${width}-${dock}`);
      }
      assert.ok(seen.hash.includes('tab=diff'), seen.hash);
    }
    // Streams above the chat need more than the editor alone; the list gives way, never the rail.
    await drive.click(dockButton('bottom'));
    await drive.click(testid('slot-rail-streams'));
    const streaming = await ide((s) => s.box.streams, 'streams above the chat');
    const { sidebar: list, editor, streams, rail } = streaming.ide.box;
    const boxes = JSON.stringify(streaming.ide.box);
    assert.ok(list.right <= editor.left && editor.right <= streams.left, boxes);
    assert.ok(streams.width >= 120 && streams.right <= rail.left && rail.right === 1010, boxes);
    await drive.shot('ide-7-1010-streams');
    await drive.click(testid('slot-rail-streams'));
    await drive.click(dockButton('right'));
    await ide((s) => !s.box.streams && s.fit === 'pair', 'two again');
    // Two at a time: a file takes the place of the list, and the rail leads between them.
    await drive.click(inSidebar('committed.ts'));
    await ide((s) => /committed\.ts/.test(s.editors) && !s.sidebar && s.panel, 'the file');
    await drive.click(activity('files'));
    await ide((s) => s.sidebar === 'files' && !s.box.editor && s.panel, 'a list');
    await drive.click(testid('slot-rail-editor'));
    await ide((s) => s.box.editor && !s.sidebar && s.panel, 'the file again');
    await resize(page, 1600, 1000, false);
    // An address of the former Chat layout shows the one there is, and is not kept.
    const old = await visit('wb-chat', '?layout=chat&workbench=split&tab=diff');
    assert.deepEqual([old.ide.sidebar, old.ide.panel], ['branch', 'session']);
    assert.doesNotMatch(old.hash, /layout|workbench/);
    log('ide room');
  }

  /** What Arthur gets to see. */
  async function pictures() {
    await withLinks();
    await sidebar('changes');
    await drive.click(chatText('the module'));
    await ide(
      (s) => s.sidebar === 'changes' && /export const app22/.test(s.panes[0].text),
      'a file',
    );
    await drive.shot('ide-6-diff-right');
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
    await drive.shot('ide-6-split-bottom');
    await drive.click(testid('slot-panel-dock-right'));
    log('ide pictures');
  }

  /** A phone shows one part at a time, each with the whole width. */
  async function phone() {
    await withLinks();
    await resize(page, 390, 844, true);
    const first = await visit('wb-chat');
    assert.deepEqual([first.ide.area, Boolean(first.composer)], ['panel', true], 'the chat first');
    await drive.shot('ide-4-phone-first');
    for (const [open, area, box] of [
      [activity('files'), 'sidebar', 'sidebar'],
      [testid('slot-rail-editor'), 'editor', 'editor'],
      [testid('slot-rail-chat'), 'panel', 'panel'],
    ]) {
      await drive.click(open);
      const seen = await ide((s) => s.area === area && s.box[box]?.width >= 310, area);
      const { rail, chat: _chat, activity: _bar, ...parts } = seen.ide.box;
      assert.ok(rail && rail.top < seen.ide.box[box].top, 'below the row that leads to every part');
      assert.equal(Object.values(parts).filter(Boolean).length, 1, `${area} alone`);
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

  return { firstLook, openers, tabs, layout, gate, docks, columns, room, pictures, phone };
}
