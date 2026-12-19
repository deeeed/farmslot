import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';
import type { CopilotPromptRequestDetail } from '../chat/copilot-handoff-prompts.js';

const calls: Array<{ method: string; params: unknown }> = [];
let respond: () => unknown = () => ({ graph: { graph: { id: 'wg-new' } } });
let copilot = true;

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return respond();
      },
    },
  },
});
mock.module('../../utils/feature-flags.js', {
  namedExports: {
    FEATURE_FLAGS_CHANGED: 'flags-changed',
    getFeatureFlags: () => ({ copilot }),
  },
});

const { PlanPromptBar } = await import('./plan-prompt-bar.js');

function bar(fields: Record<string, unknown> = {}) {
  const element = Object.create(PlanPromptBar.prototype) as Record<string, unknown>;
  const events: CustomEvent[] = [];
  const all = {
    projects: ['demo-app'],
    preferredProject: '',
    ready: true,
    _text: '',
    _project: '',
    _busy: false,
    _error: '',
    _copilotEnabled: copilot,
    dispatchEvent: (event: CustomEvent) => events.push(event) > 0,
    ...fields,
  };
  for (const [key, value] of Object.entries(all))
    Object.defineProperty(element, key, { value, writable: true, configurable: true });
  const call = (name: string, ...args: unknown[]) =>
    (Reflect.get(element, name) as (...params: unknown[]) => unknown).call(element, ...args);
  return { element, events, call, markup: () => litText(call('render')) };
}

const submitEvent = { preventDefault: () => undefined };

test('submitting sends the description to Co-Pilot as a board request', () => {
  const { events, call } = bar({ _text: ' Ship login\nthen billing. token=supersecretvalue ' });
  call('_submit', submitEvent);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, 'copilot-prompt-request');
  const detail = events[0]!.detail as CopilotPromptRequestDetail;
  assert.equal(detail.submit, true);
  assert.equal(detail.intent, 'general');
  assert.equal(detail.sourceSurface, 'plan');
  assert.match(detail.prompt, /`workGraph\.create`/);
  assert.match(detail.prompt, /Project: demo-app/);
  assert.match(detail.prompt, /Ship login\nthen billing/);
  assert.doesNotMatch(detail.prompt, /supersecretvalue/);
});

test('nothing is sent without a description, a ready gateway or Co-Pilot', () => {
  for (const fields of [{ _text: '   ' }, { ready: false }, { _copilotEnabled: false }]) {
    const { events, call } = bar({ _text: 'Ship login', ...fields });
    call('_submit', submitEvent);
    assert.deepEqual(events, []);
  }
  assert.match(bar({ _copilotEnabled: false }).markup(), /Co-Pilot is turned off/);
});

test('Blank plan creates a draft with its own id and reports it', async () => {
  calls.length = 0;
  const { events, call } = bar();
  await call('_createBlank');
  assert.equal(calls[0]!.method, Methods.WORK_GRAPH_CREATE);
  const params = calls[0]!.params as { id: string; project: string; title: string };
  assert.match(params.id, /^wg_blank-plan-[a-z0-9]+$/);
  assert.equal(params.project, 'demo-app');
  assert.deepEqual(
    events.map((event) => [event.type, event.detail]),
    [['plan-created', { graphId: 'wg-new' }]],
  );

  respond = () => {
    throw new Error('create refused');
  };
  const failed = bar();
  await failed.call('_createBlank');
  assert.deepEqual(failed.events, []);
  assert.match(failed.markup(), /create refused/);
});

test('several projects need an explicit choice unless the page already filters one', async () => {
  calls.length = 0;
  const projects = ['demo-app', 'demo-web'];
  const open = bar({ projects });
  await open.call('_createBlank');
  assert.equal(calls.length, 0);
  assert.match(open.markup(), /Choose a project/);
  respond = () => ({ graph: { graph: { id: 'wg-new' } } });
  await bar({ projects, preferredProject: 'demo-web' }).call('_createBlank');
  assert.equal((calls[0]!.params as { project: string }).project, 'demo-web');
});
