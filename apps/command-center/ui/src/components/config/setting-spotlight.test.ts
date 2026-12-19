import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { ReactiveController } from 'lit';

import {
  findSettingElement,
  SETTING_SPOTLIGHT_CSS,
  SETTING_SPOTLIGHT_MS,
  SettingSpotlightController,
  type SettingSpotlightOptions,
  settingsTabRedirect,
  settingsTargetForHash,
} from './setting-spotlight.js';

const DELIVERY = '[data-setting-id="chat.composer.delivery"]';
const COMPOSER = '[data-settings-section="chat-composer"]';

class Row {
  readonly dataset: DOMStringMap;
  readonly attributes = new Set<string>();
  readonly scrolls: unknown[] = [];
  tabIndex = 0;
  focused = 0;
  constructor(selector: string) {
    this.dataset = selector.includes('setting-id') ? { settingId: selector } : {};
  }
  scrollIntoView(options?: unknown) {
    this.scrolls.push(options);
  }
  setAttribute(name: string) {
    this.attributes.add(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  focus() {
    this.focused += 1;
  }
  get highlighted() {
    return this.attributes.has('data-setting-spotlight');
  }
}

/** A settings page at `hash`; `render` runs one host update plus the next animation frame. */
function page(t: TestContext, hash: string, options: SettingSpotlightOptions, reduced = false) {
  const rows = new Map<string, Row>();
  const controllers: ReactiveController[] = [];
  const events = new EventTarget();
  const location = { hash };
  let frames: (() => void)[] = [];
  let updates = 0;
  const globals: Record<string, unknown> = {
    window: Object.assign(events, { matchMedia: () => ({ matches: reduced }) }),
    location,
    history: {
      replaceState: (_state: unknown, _title: string, next: string) => {
        location.hash = next;
      },
    },
    requestAnimationFrame: (frame: () => void) => frames.push(frame),
    cancelAnimationFrame: () => {
      frames = [];
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, name, saved);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  new SettingSpotlightController(
    {
      addController: (controller) => controllers.push(controller),
      removeController() {},
      requestUpdate() {
        updates += 1;
      },
      updateComplete: Promise.resolve(true),
      renderRoot: { querySelector: (selector: string) => rows.get(selector) ?? null },
    },
    options,
  );
  for (const controller of controllers) controller.hostConnected?.();
  return {
    location,
    events,
    updates: () => updates,
    add(selector: string) {
      const row = new Row(selector);
      rows.set(selector, row);
      return row;
    },
    render() {
      for (const controller of controllers) controller.hostUpdated?.();
      const ready = frames;
      frames = [];
      for (const frame of ready) frame();
    },
    disconnect() {
      for (const controller of controllers) controller.hostDisconnected?.();
    },
  };
}

test('only settings hashes carry a settings target', () => {
  const delivery = { section: 'chat-composer', setting: 'chat.composer.delivery' };
  for (const route of ['#config', '#config/settings', '#config/interface']) {
    assert.deepEqual(settingsTargetForHash(`${route}?setting=chat.composer.delivery`), delivery);
  }
  for (const hash of [
    '#config/settings',
    '#config?setting=unknown',
    '#config/pool/mac-1?setting=chat.composer.delivery',
    '#native?section=notifications',
  ]) {
    assert.equal(settingsTargetForHash(hash), null, hash);
  }
});

test('a settings link moves to the tab that renders the setting', () => {
  for (const [hash, redirect] of [
    ['#config?setting=chat.composer.delivery', '#config/settings?setting=chat.composer.delivery'],
    ['#config?section=notifications', '#config/settings?section=notifications'],
    ['#config/settings?setting=ui.density', '#config/interface?setting=ui.density'],
    ['#config/interface?setting=ui.density&machines=a', null],
    ['#config/settings?section=quick-asks', null],
    ['#config?setting=unknown', null],
    ['#config', null],
    ['#config/pool/mac-1?setting=ui.density', null],
  ] as const) {
    assert.equal(settingsTabRedirect(hash), redirect, hash);
  }
});

test('a target without its own row resolves to its section', () => {
  const section = new Row(COMPOSER);
  const root = { querySelector: (selector: string) => (selector === COMPOSER ? section : null) };
  assert.equal(
    findSettingElement(root, { section: 'chat-composer', setting: 'chat.composer.delivery' }),
    section,
  );
  assert.equal(findSettingElement(root, { section: 'dispatch' }), null);
});

test('a setting link centres, focuses and highlights the exact row, then clears it', (t) => {
  const view = page(t, '#config?setting=chat.composer.delivery', { sections: ['chat-composer'] });
  view.render();
  assert.equal(view.location.hash, '#config/settings?setting=chat.composer.delivery');
  const section = view.add(COMPOSER);
  const row = view.add(DELIVERY);
  view.render();
  assert.deepEqual(row.scrolls, [{ block: 'center', behavior: 'smooth' }]);
  assert.equal(row.highlighted, true);
  assert.equal(row.focused, 1);
  assert.equal(section.highlighted, false);

  view.render();
  assert.equal(row.scrolls.length, 1, 'later renders do not scroll again');
  t.mock.timers.tick(SETTING_SPOTLIGHT_MS - 1);
  assert.equal(row.highlighted, true);
  t.mock.timers.tick(1);
  assert.equal(row.highlighted, false);
  assert.ok(SETTING_SPOTLIGHT_MS >= 2_000 && SETTING_SPOTLIGHT_MS <= 3_000);
});

test('Reduce Motion jumps instead of scrolling smoothly and keeps a static highlight', (t) => {
  const view = page(
    t,
    '#config/settings?setting=chat.composer.delivery',
    { sections: ['chat-composer'] },
    true,
  );
  const row = view.add(DELIVERY);
  view.render();
  assert.deepEqual(row.scrolls, [{ block: 'center', behavior: 'auto' }]);
  assert.equal(row.highlighted, true);
  const reduced = SETTING_SPOTLIGHT_CSS.split('prefers-reduced-motion: reduce')[1] ?? '';
  assert.match(reduced, /animation: none/);
  assert.doesNotMatch(reduced, /outline: none/);
});

test('components ignore targets they do not own or when disabled', (t) => {
  const other = page(t, '#config/settings?setting=chat.composer.delivery', {
    sections: ['notifications'],
  });
  const otherRow = other.add(DELIVERY);
  other.render();
  assert.equal(otherRow.highlighted, false);
  t.mock.timers.reset();

  const popover = page(t, '#config/settings?setting=chat.composer.delivery', {
    sections: ['chat-composer'],
    enabled: () => false,
  });
  const popoverRow = popover.add(DELIVERY);
  popover.render();
  assert.equal(popoverRow.highlighted, false);
});

test('a new link or reopening the same card link highlights again', async (t) => {
  const view = page(t, '#config/settings', { sections: ['chat-composer'] });
  const row = view.add(DELIVERY);
  view.render();
  assert.equal(row.scrolls.length, 0);

  view.location.hash = '#config/settings?setting=chat.composer.delivery';
  view.events.dispatchEvent(new Event('hashchange'));
  view.render();
  assert.equal(row.scrolls.length, 1);

  view.events.dispatchEvent(new Event('card-navigate'));
  await Promise.resolve();
  assert.equal(view.updates(), 2);
  view.render();
  assert.equal(row.scrolls.length, 2);

  view.disconnect();
  assert.equal(row.highlighted, false);
  view.events.dispatchEvent(new Event('hashchange'));
  assert.equal(view.updates(), 2, 'a disconnected page stops listening');
});
