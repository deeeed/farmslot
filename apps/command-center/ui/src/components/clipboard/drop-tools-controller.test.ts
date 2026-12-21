import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { html } from 'lit';

import type { DropArtifactContentType, DropItem } from '@farmslot/protocol';

import '../../testing/page-globals.js';

import { MAX_PREVIEW_BYTES } from '../../artifact-response.js';
import { litBinding, litBindings, litButtonClick, litText } from '../../testing/lit-text.js';

import { ClipboardPanel } from './clipboard-panel.js';
import { dropArtifactKey } from './clipboard-panel-model.js';
import { DropDiagramEditor } from './drop-diagram-editor.js';
import { DropToolsController } from './drop-tools-controller.js';
import { renderDropActions, renderDropBody } from './drop-tools-renderers.js';

const MARKDOWN = '# Plan\n```mermaid\ngraph TD\n  A --> B\n```\n';
const HTML = '<pre class="mermaid">graph TD\n  A --&gt; B</pre>';

const dropAt = (
  sha256: string,
  {
    id = 'd1',
    contentType = 'text/html' as DropArtifactContentType,
    byteLength = 10,
    previous = false,
  } = {},
): DropItem => ({
  id,
  kind: 'artifact',
  text: 'Plan',
  slug: id,
  principalId: 'p',
  createdAt: '',
  artifact: { contentType, byteLength, sha256, path: '' },
  ...(previous && {
    previous: { sha256: 'old', contentType: 'text/html', byteLength, pushedAt: '' },
  }),
});

/** A drop's tools, with the text each SHA-256 reads as. */
function setup(texts: Record<string, string> = {}) {
  const reads: string[] = [];
  const panel = new ClipboardPanel();
  Reflect.set(panel, 'renderRoot', { querySelector: () => null });
  const tools = new DropToolsController(panel, async (_url, sha256) => {
    reads.push(sha256);
    const text = texts[sha256];
    if (text === undefined) throw new Error('unreachable');
    return new TextEncoder().encode(text);
  });
  /** What the host does on each update: again once the read settled. */
  const show = async (drop: DropItem | undefined, markdown?: string) => {
    tools.sync({ drop, contentUrl: '/content', markdown });
    await delay(0);
    tools.sync({ drop, contentUrl: '/content', markdown });
    return tools.tools;
  };
  const press = (key: string, inside = true) => {
    const seen: string[] = [];
    Reflect.get(
      tools,
      'onKeyDown',
    )({
      key,
      composedPath: () => (inside ? [panel] : []),
      preventDefault: () => seen.push('prevented'),
      stopImmediatePropagation: () => seen.push('stopped'),
    });
    return seen;
  };
  return { panel, tools, reads, show, press };
}

test('a drop offers Changes with an earlier revision and Edit diagram with a diagram', async () => {
  const { show, reads } = setup({ plain: '<p>mermaid</p>', diagram: HTML });
  assert.deepEqual(await show(dropAt('plain')), []);
  assert.deepEqual(await show(dropAt('plain', { previous: true })), ['changes']);
  assert.deepEqual(await show(dropAt('diagram')), ['diagram']);
  assert.deepEqual(await show(dropAt('diagram', { previous: true })), ['changes', 'diagram']);
  assert.deepEqual(reads, ['plain', 'diagram'], 'each version is read once');

  const markdown = { contentType: 'text/markdown' as const };
  assert.deepEqual(await show(dropAt('m1', markdown)), [], 'not read yet');
  assert.deepEqual(await show(dropAt('m1', markdown), MARKDOWN), ['diagram']);
  assert.deepEqual(await show(dropAt('m2', markdown), '# Plan'), []);
  assert.deepEqual(await show(dropAt('big', { byteLength: MAX_PREVIEW_BYTES + 1 })), []);
  assert.deepEqual(await show(dropAt('shot', { contentType: 'image/png' })), []);
  assert.deepEqual(await show(undefined), []);
  assert.deepEqual(reads, ['plain', 'diagram'], 'the preview reads Markdown; the rest is not read');
  assert.deepEqual(await show(dropAt('gone')), [], 'an unreadable file offers no editor');
});

test('an open tool follows new versions of its drop, and closes with it', async () => {
  const { show, tools } = setup({ v1: HTML, v2: '<p>none</p>', other: HTML });
  await show(dropAt('v1'));
  tools.toggle('diagram');
  assert.deepEqual(await show(dropAt('v2')), ['diagram'], 'the editor may hold a draft');
  assert.equal(tools.open, 'diagram');
  tools.toggle('diagram');
  assert.deepEqual(tools.tools, []);

  await show(dropAt('v1', { previous: true }));
  tools.toggle('changes');
  await show(dropAt('v2', { previous: true }));
  assert.equal(tools.open, 'changes');
  await show(dropAt('v2'));
  assert.equal(tools.open, undefined, 'nothing left to compare');

  await show(dropAt('v1'));
  tools.toggle('diagram');
  await show(dropAt('other', { id: 'd2' }));
  assert.equal(tools.open, undefined, 'another drop starts on its preview');
});

test('an editor with no diagram and no draft left closes; one with a draft does not', async () => {
  const { show, tools } = setup({ v1: HTML, v2: '<p>none</p>' });
  const notes = Reflect.get(new ClipboardPanel(), 'notes');
  await show(dropAt('v1'));
  tools.toggle('diagram');
  await show(dropAt('v2'));
  const empty = litBinding(renderDropBody(tools, notes, html``), '@drop-diagram-empty=');
  assert.ok(typeof empty === 'function');
  empty();
  assert.deepEqual([tools.open, tools.tools], [undefined, []]);

  const editor = new DropDiagramEditor();
  let fired = 0;
  editor.addEventListener('drop-diagram-empty', () => fired++);
  editor.drop = dropAt('v2');
  const controller = Reflect.get(editor, 'editor');
  const settle = () => Reflect.get(editor, 'updated').call(editor);
  settle();
  assert.equal(fired, 0, 'still loading');
  controller.status = 'ready';
  controller.draft = {};
  settle();
  assert.equal(fired, 0, 'a draft is open');
  controller.draft = undefined;
  settle();
  assert.equal(fired, 1);
});

test('an image or an oversized file reads as no diagram, so a clean editor closes', async () => {
  const editor = new DropDiagramEditor();
  const controller = Reflect.get(editor, 'editor');
  const image = { contentType: 'image/png' as const };
  for (const drop of [dropAt('png', image), dropAt('big', { byteLength: MAX_PREVIEW_BYTES + 1 })]) {
    controller.open(drop);
    await delay(0);
    assert.deepEqual([controller.status, controller.draft], ['ready', undefined]);
  }
});

test('the same bytes under another content type are looked at again', async () => {
  const { show } = setup({ same: MARKDOWN });
  assert.deepEqual(await show(dropAt('same')), []);
  assert.deepEqual(await show(dropAt('same', { contentType: 'text/markdown' }), MARKDOWN), [
    'diagram',
  ]);
  assert.notEqual(
    dropArtifactKey(dropAt('same')),
    dropArtifactKey(dropAt('same', { contentType: 'text/markdown' })),
  );
});

test('Escape in the preview closes the open tool before anything around it', async () => {
  const { show, tools, press } = setup({ v1: HTML });
  await show(dropAt('v1'));
  assert.deepEqual(press('Escape'), [], 'nothing is open');
  tools.toggle('diagram');
  assert.deepEqual(press('a'), []);
  assert.deepEqual(press('Escape', false), []);
  assert.equal(tools.open, 'diagram');
  assert.deepEqual(press('Escape'), ['prevented', 'stopped']);
  assert.equal(tools.open, undefined);
});

test('without tools the preview renders as before; an open one covers it, still mounted', async () => {
  const { show, tools, panel } = setup({ v1: HTML });
  const notes = Reflect.get(panel, 'notes');
  const target = { sessionId: 's1', executionNodeId: 'n1' };
  notes.defaultTarget = target;
  const drop = dropAt('v1', { previous: true });
  const body = () => renderDropBody(tools, notes, html`PREVIEW`);

  await show(dropAt('none'));
  assert.doesNotMatch(litText(renderDropActions(tools, notes)), /drop-tool/);
  assert.equal(litBinding(body(), '?data-covered='), false);
  assert.doesNotMatch(litText(body()), /<drop-/);

  await show(drop);
  notes.setSubject({ drop, surface: 'overlay', title: 'Plan', reviewable: false });
  const actions = renderDropActions(tools, notes);
  assert.match(litText(actions), /Changes[\s\S]*Edit diagram[\s\S]*Annotate/);
  assert.ok(litButtonClick(actions, 'dn-annotate'));
  tools.toggle('changes');
  assert.equal(litBinding(body(), '?data-covered='), true);
  assert.match(litText(body()), /PREVIEW[\s\S]*<drop-changes-view/);
  assert.equal(litBinding(body(), '.drop='), drop);
  const open = renderDropActions(tools, notes);
  assert.deepEqual(litBindings(open, 'aria-pressed='), [true, false]);
  assert.doesNotMatch(litText(open), /Annotate/);

  tools.toggle('diagram');
  assert.match(litText(body()), /PREVIEW[\s\S]*<drop-diagram-editor/);
  assert.partialDeepStrictEqual(litBinding(body(), '.defaultTarget='), target);
  // A new version of another kind keeps the session chosen for the notes; another drop does not.
  notes.setSubject({ drop, surface: 'overlay', title: 'Plan', reviewable: false });
  notes.targetKey = 'n1/closed';
  notes.setSubject({ drop, surface: 'markdown', title: 'Plan', reviewable: false });
  assert.equal(notes.targetKey, 'n1/closed');
  assert.equal(litBinding(body(), '.defaultTarget='), null, 'the chosen session is gone');
  notes.setSubject({
    drop: { ...drop, id: 'd2' },
    surface: 'markdown',
    title: '',
    reviewable: false,
  });
  assert.equal(notes.targetKey, '');
});

test('the editor proposes to the session chosen for the notes, not to the author', () => {
  const editor = new DropDiagramEditor();
  editor.drop = { ...dropAt('v1'), source: 'author' };
  const session = (id: string) => ({
    id,
    name: id,
    runner: 'codex',
    executionNodeId: 'n1',
    state: 'idle',
  });
  Reflect.get(editor, 'sessions').state = {
    status: 'ready',
    data: { sessions: [session('author'), session('chosen')] },
  };
  const selected = () => {
    const view = Reflect.get(editor, 'renderSend').call(editor);
    const at = litBindings(view, '?selected=').indexOf(true);
    return litBindings(view, 'value=').filter((value) => typeof value === 'string')[at];
  };
  assert.equal(selected(), 'n1/author');
  editor.defaultTarget = { sessionId: 'chosen', executionNodeId: 'n1' };
  assert.equal(selected(), 'n1/chosen');
  editor.defaultTarget = null;
  assert.equal(selected(), undefined, 'the reader chooses again');
});
