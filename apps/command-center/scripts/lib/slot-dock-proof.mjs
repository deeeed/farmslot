// Slot View's chat docked on every side, for prove-slot-workbench.mjs.
import assert from 'node:assert/strict';

import { resize } from './sessions-proof-stack.mjs';
import {
  activity,
  dockButton,
  drag,
  editorTab,
  inSidebar,
  panelTab,
  testid,
} from './slot-workbench-page.mjs';

/** The checks by name; the caller chooses which to run. */
export function dockParts(ctx, { visit, reloaded, log }) {
  const { drive, keys, page, runs } = ctx;
  const ide = (check, label) => drive.reach((s) => s.ide && check(s.ide, s), label);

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
    const first = await ide((s) => s.panel === 'task' && s.chat, 'Task below');
    assert.match((await drive.state()).hash, /tab=task/, 'which the address names');
    assert.equal(first.ide.panelTabs, 'host-terminal task problems', 'and no second Chat');
    await drive.click(panelTab('host-terminal'));
    await ide((s) => s.panel === 'host-terminal' && s.chat, 'Terminal beside the chat');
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
    assert.equal(await drive.read(`return ids('slot-divider-right').length`), 0, 'nothing to size');
    await drive.click(testid('slot-rail-editor'));
    await ide((s) => s.box.editor && !s.sidebar && s.panel, 'the file again');
    await resize(page, 1600, 1000, false);
    // An address of the former Chat layout shows the one there is, and is not kept.
    const old = await visit('wb-chat', '?layout=chat&workbench=split&tab=diff');
    assert.deepEqual([old.ide.sidebar, old.ide.panel], ['branch', 'session']);
    assert.doesNotMatch(old.hash, /layout|workbench/);
    log('ide room');
  }

  return { docks, columns, room };
}
