import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

const OLD = 'aaaaaaaaaaaa';
const NEW = 'cccccccccccc';
const COMMITS: Array<[string, string]> = [
  [NEW, 'feat(ui): show node badge'],
  ['bbbbbbbbbbbb', 'fix(ui): preview PDFs'],
  [OLD, 'chore: older build'],
  ['999999999999', 'chore: ancient'],
];
// Vite `define` globals for the reloaded build.
Object.assign(globalThis, {
  __FARMSLOT_BUILD_SHA__: NEW,
  __FARMSLOT_UI_COMMITS__: COMMITS,
  __FARMSLOT_RELEASE_NOTE_COUNT__: 3,
});

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });

const { dismissWhatsNew, maybeOpenWhatsNew, readWhatsNewSeenBuild, whatsNewHasContent } =
  await import('../app-shell/modals-controller.js');
const { COMMAND_CENTER_RELEASE_NOTES, computeUiUpdateDelta, WhatsNewModal } =
  await import('./whats-new-modal.js');

function boot(hash = '') {
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash } });
  const host = { whatsNewOpen: false };
  maybeOpenWhatsNew(host);
  return host;
}

test('reload delta lists only oldSha..newSha and degrades when history is missing', () => {
  assert.deepEqual(computeUiUpdateDelta(COMMITS, OLD, NEW), {
    status: 'commits',
    from: OLD,
    to: NEW,
    commits: COMMITS.slice(0, 2),
  });
  assert.deepEqual(computeUiUpdateDelta(COMMITS, NEW, NEW), { status: 'none' });
  assert.deepEqual(computeUiUpdateDelta(COMMITS, '', NEW), { status: 'none' });
  assert.equal(computeUiUpdateDelta(COMMITS, 'deadbeef0000', NEW).status, 'unavailable');
  assert.equal(computeUiUpdateDelta([], OLD, NEW).status, 'unavailable');
});

test('boot records the loaded build, opens on an advanced build, and never on #dev routes', () => {
  store.clear();
  store.set('farmslot:whats-new-seen-version', COMMAND_CENTER_RELEASE_NOTES.version);
  assert.equal(boot().whatsNewOpen, false, 'a first boot only records the build');
  assert.equal(readWhatsNewSeenBuild(), NEW);

  store.set('farmslot:whats-new-seen-build', OLD);
  assert.equal(boot('#dev/chat').whatsNewOpen, false, '#dev routes stay unobstructed');
  const host = boot('#fleet');
  assert.equal(host.whatsNewOpen, true, 'the pre-reload build differs from the loaded one');
  assert.equal(readWhatsNewSeenBuild(), OLD, 'the old SHA survives until dismissal');
  dismissWhatsNew(host);
  assert.equal(host.whatsNewOpen, false);
  assert.equal(readWhatsNewSeenBuild(), NEW);
  assert.equal(boot('#fleet').whatsNewOpen, false);
});

test('modal shows the build delta first and keeps the full release notes collapsed', () => {
  store.set('farmslot:whats-new-seen-build', OLD);
  const modal = new WhatsNewModal();
  modal.open = true;
  const text = litText(modal.render());
  assert.match(text, /What changed in this UI update/);
  assert.match(text, new RegExp(`${OLD}\\.\\.${NEW}`));
  assert.match(text, /show node badge[\s\S]*preview PDFs/);
  assert.doesNotMatch(text, /older build|ancient/);
  const deltaAt = text.indexOf('data-testid="whats-new-delta"');
  const notesAt = text.indexOf('<details data-testid="whats-new-release-notes">');
  assert.ok(deltaAt > 0 && notesAt > deltaAt, 'notes sit below the delta');
  assert.doesNotMatch(text, /<details[^>]*\sopen/);

  modal.delta = { status: 'none' };
  const plain = litText(modal.render());
  assert.doesNotMatch(plain, /whats-new-delta|<details/);
  assert.match(plain, new RegExp(`Command Center v${COMMAND_CENTER_RELEASE_NOTES.version}`));
});

test('with no release notes and no build delta the modal never opens, even when forced', () => {
  Object.assign(globalThis, { __FARMSLOT_RELEASE_NOTE_COUNT__: 0 });
  try {
    store.clear();
    store.set('farmslot:whats-new-seen-build', NEW);
    assert.equal(whatsNewHasContent(), false);
    const host = { whatsNewOpen: false };
    maybeOpenWhatsNew(host, true);
    assert.equal(host.whatsNewOpen, false, 'nothing to render, so Escape is not swallowed');
    store.set('farmslot:whats-new-seen-build', OLD);
    assert.equal(whatsNewHasContent(), true, 'a build delta alone is content');
    maybeOpenWhatsNew(host, true);
    assert.equal(host.whatsNewOpen, true);
  } finally {
    Object.assign(globalThis, { __FARMSLOT_RELEASE_NOTE_COUNT__: 3 });
  }
});
