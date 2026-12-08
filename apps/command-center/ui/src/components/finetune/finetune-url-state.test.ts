import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';

import {
  FINETUNE_PROJECT_FIELD,
  FINETUNE_TAB_FIELD,
  type FinetuneTab,
} from './finetune-url-state.js';

test('FINETUNE_TAB_FIELD parses valid tabs, omits index default, and falls back on unknown values', () => {
  assert.equal(FINETUNE_TAB_FIELD.read(new URLSearchParams('')), 'index');
  assert.equal(FINETUNE_TAB_FIELD.read(new URLSearchParams('tab=sft')), 'sft');
  assert.equal(FINETUNE_TAB_FIELD.read(new URLSearchParams('tab=dpo')), 'dpo');
  assert.equal(FINETUNE_TAB_FIELD.read(new URLSearchParams('tab=unknown')), 'index');

  const params = new URLSearchParams('projects=demo');
  FINETUNE_TAB_FIELD.write(params, 'sft');
  assert.equal(params.toString(), 'projects=demo&tab=sft');
  FINETUNE_TAB_FIELD.write(params, 'index');
  assert.equal(params.toString(), 'projects=demo');
});

test('finetune ViewStateBindings restores and persists tab alongside finetuneProject', (t) => {
  const saved = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const loc = { hash: '#finetune?tab=dpo&finetuneProject=core&projects=demo' };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: loc });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      pushState(_data: unknown, _title: string, nextHash: string) {
        loc.hash = nextHash;
      },
      replaceState(_data: unknown, _title: string, nextHash: string) {
        loc.hash = nextHash;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  let tab: FinetuneTab = 'index';
  let projectFilter = '';
  let restores = 0;
  const host: ReactiveControllerHost = {
    addController(_controller: ReactiveController) {},
    removeController(_controller: ReactiveController) {},
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  const bindings = new ViewStateBindings(
    host,
    [
      viewBinding(
        FINETUNE_PROJECT_FIELD,
        () => projectFilter,
        (v) => (projectFilter = v),
      ),
      viewBinding(
        FINETUNE_TAB_FIELD,
        () => tab,
        (v) => (tab = v),
      ),
    ],
    () => {
      restores += 1;
    },
  );
  t.after(() => bindings.hostDisconnected());

  bindings.hostConnected();
  assert.equal(tab, 'dpo');
  assert.equal(projectFilter, 'core');
  assert.equal(restores, 1);

  tab = 'sft';
  bindings.hostUpdate();
  assert.equal(new URLSearchParams(loc.hash.split('?')[1]).get('tab'), 'sft');
  assert.equal(new URLSearchParams(loc.hash.split('?')[1]).get('projects'), 'demo');

  tab = 'index';
  bindings.hostUpdate();
  assert.equal(new URLSearchParams(loc.hash.split('?')[1]).get('tab'), null);
});
