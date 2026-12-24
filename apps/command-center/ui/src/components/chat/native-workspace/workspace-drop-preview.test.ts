import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createViewStateContext, type DropItem, dropLinksUrl } from '@farmslot/protocol';

import { litBinding, litBindings, litButtonClick, litText } from '../../../testing/lit-text.js';
import { PAGE_ORIGIN as ORIGIN } from '../../../testing/page-globals.js';

import { dropPreviewTargets, WorkspaceDropPreview } from './workspace-drop-preview.js';
import { type WorkspaceDropHost, WorkspaceDropState } from './workspace-drop-state.js';

const base = { principalId: 'bot', createdAt: '2026-12-03T10:00:00.000Z' };
const page: DropItem = {
  ...base,
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'artifact',
  label: 'Farm Board',
  text: 'Farm Board',
  slug: 'farm-board',
  artifact: {
    contentType: 'text/html',
    byteLength: 64,
    sha256: 'a'.repeat(64),
    path: '/api/drops/board/content',
  },
};
const grant = {
  contentUrl: `${ORIGIN}/api/drops/board/content?_fs_drop=secret`,
  viewerUrl: `${ORIGIN}/drops/farm-board?_fs_drop=secret`,
};
const web: DropItem = { ...base, id: 'l1', kind: 'link', text: 'https://example.com/a' };
const deep: DropItem = { ...base, id: 'l2', kind: 'link', text: 'farmslot://view/#runs' };
const text: DropItem = { ...base, id: 't1', kind: 'text', text: 'All green' };

function previewOf(key: string, drops?: DropItem[]) {
  const preview = new WorkspaceDropPreview();
  preview.dropKey = key;
  if (drops) Reflect.get(preview, 'drops').state = { status: 'ready', data: { drops } };
  return preview;
}

test('copied links carry no grant, and only web addresses open outside', () => {
  assert.equal(dropPreviewTargets(page, ORIGIN, grant).copyText, `${ORIGIN}/drops/farm-board`);
  assert.equal(dropPreviewTargets(page, ORIGIN, grant).openUrl, grant.viewerUrl);
  assert.equal(dropPreviewTargets(page, ORIGIN).openUrl, undefined);
  assert.equal(dropPreviewTargets(web, ORIGIN).openUrl, 'https://example.com/a');
  assert.equal(dropPreviewTargets(deep, ORIGIN).openUrl, undefined);
  assert.equal(dropPreviewTargets(text, ORIGIN).copyLabel, 'Copy text');
});

test('the preview finds a drop by slug or id and links its full page', () => {
  for (const key of ['farm-board', page.id]) {
    const view = previewOf(key, [text, page]).render();
    assert.match(litText(view), /HTML[\s\S]*Farm Board[\s\S]*Open full page/);
    assert.equal(litBinding(view, 'href='), `#drops?drop=${page.id}`);
  }
  assert.match(litText(previewOf('gone', [page]).render()), /The selected drop is unavailable/);
  assert.match(litText(previewOf('farm-board').render()), /Loading drops…/);
  assert.match(litText(previewOf('t1', [text]).render()), /All green/);
});

test('a page drop renders in an opaque sandbox: no same-origin, forms or top navigation', () => {
  const preview = previewOf('farm-board', [page]);
  Reflect.set(preview, 'grant', grant);
  const view = Reflect.get(preview, 'renderBody').call(preview, page, 'Farm Board');
  assert.equal(litBinding(view, 'src='), dropLinksUrl(grant.contentUrl));
  assert.equal(
    litBinding(view, 'sandbox='),
    'allow-scripts allow-popups allow-popups-to-escape-sandbox',
  );
});

function stateFor(overrides: Partial<WorkspaceDropHost> = {}) {
  const events: string[] = [];
  const host: WorkspaceDropHost = {
    hasUpdated: true,
    updateComplete: Promise.resolve(true),
    selected: '',
    externalPath: '',
    disableUrlSync: false,
    expandable: false,
    expanded: false,
    requestUpdate: () => undefined,
    dispatchEvent: (event) => events.push(event.type) > 0,
    ...overrides,
  };
  return { state: new WorkspaceDropState(host), events };
}

test('the drop covers the workspace without removing it, and Close uncovers it', async () => {
  const { state, events } = stateFor();
  assert.equal(litBinding(state.renderOver('FILES'), '?hidden='), false);
  await state.open('farm-board', false);
  const covered = state.renderOver('FILES');
  assert.match(litText(covered), /FILES[\s\S]*<workspace-drop-preview/);
  assert.equal(litBinding(covered, '?hidden='), true);
  assert.equal(litBinding(covered, '.dropKey='), 'farm-board');
  await state.close();
  assert.doesNotMatch(litText(state.renderOver('FILES')), /<workspace-drop-preview/);
  assert.deepEqual(events, [], 'a drawer that was already open stays open');
});

test('Close also closes a drawer that only a drop opened, after a second drop too', async () => {
  const { state, events } = stateFor();
  await state.open('farm-board', true);
  await state.open('t1', false);
  await state.close();
  assert.deepEqual(events, ['workspace-close']);
});

test('the page address reopens the drop, and closing removes it', async () => {
  let params = new URLSearchParams('sessionId=s1&nativeDrop=farm-board');
  const values = createViewStateContext({
    read: () => new URLSearchParams(params),
    write: (next) => (params = new URLSearchParams(next)),
    subscribe: () => () => undefined,
  });
  const restored = stateFor({ hasUpdated: false });
  restored.state.binding.restore(values);
  assert.equal(restored.state.key, 'farm-board');
  await restored.state.close();
  restored.state.binding.persist(values);
  assert.equal(params.toString(), 'sessionId=s1');
  assert.deepEqual(restored.events, ['workspace-close']);

  // Browser Back past a drop opened from the chat leaves no drawer behind.
  const opened = stateFor();
  await opened.state.open('farm-board', true);
  opened.state.binding.restore(values);
  assert.equal(opened.state.key, '');
  assert.deepEqual(opened.events, ['workspace-close']);

  // Back from one drop to another keeps the drawer the first one opened.
  const two = stateFor();
  await two.state.open('farm-board', true);
  two.state.binding.persist(values);
  await two.state.open('t1', false);
  two.state.binding.restore(values);
  assert.equal(two.state.key, 'farm-board');
  params.delete('nativeDrop');
  two.state.binding.restore(values);
  assert.deepEqual(two.events, ['workspace-close']);

  // Browser Back to a drop in a drawer the reader had open leaves that drawer open.
  params.set('nativeDrop', 'farm-board');
  const own = stateFor();
  own.state.binding.restore(values);
  await own.state.close();
  assert.deepEqual(own.events, [], 'the drawer was already open');

  const withFile = stateFor({ hasUpdated: false, selected: 'src/a.ts' });
  withFile.state.binding.restore(values);
  await withFile.state.close();
  assert.deepEqual(withFile.events, [], 'the file was open before the drop');
});

test('the Close control asks the workspace to close the preview', () => {
  const preview = previewOf('gone', []);
  let closed = 0;
  preview.addEventListener('drop-preview-close', () => closed++);
  litButtonClick(preview.render(), 'workspace-drop-close')?.();
  assert.equal(closed, 1);
});

test('beside Chat the preview offers Expand / Restore and Fullscreen; elsewhere only Fullscreen', async () => {
  const { state } = stateFor({ expandable: true, expanded: true });
  await state.open('farm-board', true);
  const covered = state.renderOver('FILES');
  assert.equal(litBinding(covered, '.expandable='), true);
  assert.equal(litBinding(covered, '.expanded='), true);

  const preview = previewOf('farm-board', [page]);
  assert.match(
    JSON.stringify(litBindings(preview.render(), 'data-testid=')),
    /workspace-drop-fullscreen/,
  );
  assert.doesNotMatch(litText(preview.render()), /workspace-expand-toggle/);
  preview.expandable = true;
  const asked: boolean[] = [];
  preview.addEventListener('workspace-expand-toggle', (event) => {
    if (event instanceof CustomEvent) asked.push(event.detail.expanded);
  });
  litButtonClick(preview.render(), 'workspace-expand-toggle')?.();
  preview.expanded = true;
  litButtonClick(preview.render(), 'workspace-expand-toggle')?.();
  assert.deepEqual(asked, [true, false]);
});

test('beside Chat, Changes and Edit diagram show only for a drop that has them', () => {
  const plain = previewOf('farm-board', [page]);
  Reflect.get(plain, 'tools').sync({ drop: page });
  assert.doesNotMatch(litText(plain.render()), /Changes|Edit diagram|<drop-/);

  const drop: DropItem = {
    ...page,
    artifact: { ...page.artifact!, contentType: 'text/markdown' },
    previous: {
      contentType: 'text/markdown',
      byteLength: 1,
      sha256: 'b'.repeat(64),
      pushedAt: page.createdAt,
    },
  };
  const preview = previewOf('farm-board', [drop]);
  Reflect.get(preview, 'tools').sync({ drop, markdown: '```mermaid\ngraph TD\n```\n' });
  assert.match(litText(preview.render()), /Changes[\s\S]*Edit diagram/);
  Reflect.get(preview, 'tools').toggle('diagram');
  assert.match(litText(preview.render()), /<drop-diagram-editor/);
});
