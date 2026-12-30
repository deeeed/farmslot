import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing, type ReactiveControllerHost } from 'lit';

import { litBinding, litText } from '../../../testing/lit-text.js';
import { VoiceDictationController } from '../voice-dictation-controller.js';

import { renderVoiceDictationBar, renderVoiceDictationButton } from './voice-dictation-view.js';
import { gatewayVoiceEngine, localVoiceEngine, type VoiceEngine } from './voice-engine.js';

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

const gateway = gatewayVoiceEngine({
  enabled: true,
  maxDurationSec: 30,
  maxBytes: 1024,
  acceptedMimeTypes: ['audio/webm'],
  provider: 'openai-compatible',
});

function composer(engines: readonly VoiceEngine[], disabled = false) {
  const host: ReactiveControllerHost = {
    addController() {},
    removeController() {},
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  const controller = new VoiceDictationController(host);
  const started: string[] = [];
  const button = () =>
    renderVoiceDictationButton({
      engines,
      controller,
      target: 'draft',
      disabled,
      testId: 'mic',
      onStart: ({ id }) => started.push(id),
    });
  const bar = () => litText(renderVoiceDictationBar({ controller, target: 'draft' }));
  return { controller, started, button, bar };
}

const buttonCount = (text: string) => text.match(/<button/g)?.length ?? 0;

test('the composer has one microphone button and no engine buttons', () => {
  stored.clear();
  const { button, started } = composer([localVoiceEngine, gateway]);
  const text = litText(button());
  assert.equal(buttonCount(text), 1);
  assert.match(text, /<svg/);
  assert.match(text, /aria-label="Voice dictation"/);
  assert.match(text, /data-tooltip=Voice dictation: Gateway \(Ctrl\+Alt\+V\)/);
  assert.doesNotMatch(text, /choice-button|>\s*(On device|Gateway|Voice)\s*</);
  litClick(button())?.();
  assert.deepEqual(started, ['gateway']);

  stored.set('farmslot.cc.voiceEngine', 'local');
  assert.match(litText(button()), /Voice dictation: On device \(/);
  assert.equal(composer([]).button(), nothing);
});

test('while it records, the button is a pressed Stop', () => {
  stored.clear();
  const { button, controller } = composer([gateway], true);
  assert.equal(litBinding(button(), '?disabled='), true);
  controller.target = 'draft';
  controller.phase = 'recording';
  const text = litText(button());
  assert.match(text, /voice-btn--recording/);
  assert.match(text, /aria-pressed=true/);
  assert.equal(litBinding(button(), '?disabled='), false, 'Stop works while offline');
  assert.match(text, /Stop recording and transcribe \(Ctrl\+Alt\+V\)/);
});

test('an on-device choice that does not run here points to Settings, never to the gateway', () => {
  stored.set('farmslot.cc.voiceEngine', 'local');
  const { button, bar, controller, started } = composer([gateway]);
  assert.equal(buttonCount(litText(button())), 1);
  litClick(button())?.();
  assert.deepEqual(started, []);
  assert.equal(controller.problem?.kind, 'engine-unavailable');
  assert.match(bar(), /native-voice-engine-settings/);
  assert.doesNotMatch(bar(), /native-voice-try-again/);
  controller.retry();
  assert.equal(controller.phase, 'error', 'nothing to repeat');
});

/** The click handler of the only button, whose test id is bound rather than written out. */
function litClick(rendered: ReturnType<typeof renderVoiceDictationButton>) {
  if (rendered === nothing || typeof rendered === 'symbol') return undefined;
  const at = rendered.strings.findIndex((part) => part.trimEnd().endsWith('@click='));
  const handler = rendered.values[at];
  return typeof handler === 'function' ? () => Reflect.apply(handler, undefined, []) : undefined;
}
