// The whole path of a dictation: keys, a real recorder process, real HTTP, and the composer.
import assert from 'node:assert/strict';
import test from 'node:test';

import { type GatewayVoiceSttCapability, Methods } from '@farmslot/protocol';
import { decodeVoiceTranscriptionContext } from '@farmslot/protocol/voice';

import type { GatewayConnection } from '../../gateway-client.js';
import {
  makeSession,
  makeSubscribeResult,
  screenText,
  startTrackedChatPiTui,
  VirtualTerminal,
  waitForScreen,
} from '../chat-pi-tui.test-support.js';
import { createChatSlashAutocompleteProvider } from '../chat-pi-tui-components.js';

import type { RecorderCommand } from './recorder.js';
import {
  isAlive,
  sendRefusal,
  sendTranscript,
  speechServer,
  testRecorder,
  type TestScope,
} from './voice.test-support.js';

const ALT_V = '\x1bv';
const ENTER = '\r';
const ESCAPE = '\x1b';
const LEFT = '\x1b[D';

function openChat(
  t: TestScope,
  gatewayUrl: string,
  recorders: RecorderCommand[],
  voiceStt: Partial<GatewayVoiceSttCapability> = { enabled: true, maxBytes: 25_000_000 },
) {
  const session = makeSession();
  const sent: unknown[] = [];
  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) return makeSubscribeResult(session) as T;
      if (method === Methods.NATIVE_SESSION_SEND) sent.push((params as { text: string }).text);
      if (method === Methods.GATEWAY_STATUS) return { voiceStt } as T;
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [session] } as T;
      return { submitted: true, accepted: true, state: 'accepted' } as T;
    },
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    currentCredentials: async () => ({ token: 'fsa_test' }),
    close: () => undefined,
  };
  const terminal = new VirtualTerminal(110, 24);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl,
    initialSession: session,
    terminal,
    voiceRecorders: recorders,
  });
  return { handle, terminal, sent };
}

test('Alt+V records, Enter stops, and the transcript joins the draft without being sent', async (t) => {
  const { gatewayUrl, requests } = await speechServer(t, (res) =>
    sendTranscript(res, 'the login page'),
  );
  const source = testRecorder(t);
  const { handle, terminal, sent } = openChat(t, gatewayUrl, [source.command]);
  terminal.type('fix today');
  for (let i = 0; i < ' today'.length; i += 1) terminal.send(LEFT);
  terminal.send(ALT_V);
  const recording = await waitForScreen(handle, /● REC 0:0[1-9] \/ 2:00 [▁▂▃▄▅▆▇█]{16}/u, 200);
  assert.match(recording, /fix today/u);
  assert.match(recording, /[▅▆▇]{4}/u, 'a loud tone raises the meter');
  terminal.send(ENTER);
  terminal.send(ENTER); // A second Enter waits for the text instead of sending the draft.
  const done = await waitForScreen(handle, /fix the login page today/u, 200);
  assert.match(done, /transcript added/u);
  assert.doesNotMatch(done, /● REC|Transcribing/u);
  assert.equal(isAlive(await source.pid()), false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.body.toString('ascii', 0, 4), 'RIFF');
  const context = decodeVoiceTranscriptionContext(requests[0]?.url.searchParams.get('context'));
  assert.ok(context.keywords?.includes('lead'), 'the name of the conversation');
  assert.deepEqual(sent, []);
  terminal.send(ENTER);
  await waitForScreen(handle, /accepted/u);
  assert.deepEqual(sent, ['fix the login page today']);
});

test('Esc cancels a recording and an upload, and keeps the draft', async (t) => {
  let aborted = false;
  const { gatewayUrl, requests } = await speechServer(t, (res) => {
    res.once('close', () => (aborted = true)); // Never answered.
  });
  const source = testRecorder(t);
  const { handle, terminal } = openChat(t, gatewayUrl, [source.command]);
  terminal.type('keep me');
  terminal.send(ALT_V);
  await waitForScreen(handle, /● REC 0:0[1-9]/u, 200);
  const pid = await source.pid();
  terminal.send(ESCAPE);
  const cancelled = await waitForScreen(handle, /dictation cancelled/u);
  assert.match(cancelled, /keep me/u);
  assert.doesNotMatch(cancelled, /● REC/u);
  assert.equal(requests.length, 0);

  terminal.send(ALT_V);
  await waitForScreen(handle, /● REC 0:0[1-9]/u, 200);
  assert.equal(isAlive(pid), false);
  terminal.send(ALT_V);
  await waitForScreen(handle, /Transcribing…/u);
  for (let i = 0; i < 200 && !requests.length; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  terminal.send(ESCAPE);
  assert.match(await waitForScreen(handle, /dictation cancelled/u), /keep me/u);
  for (let i = 0; i < 200 && !aborted; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(aborted, true, 'the upload is given up');
});

test('/voice starts a recording, and a flat input is called out', async (t) => {
  const { gatewayUrl } = await speechServer(t, (res) =>
    sendRefusal(res, 422, 'No speech was detected in the audio.'),
  );
  const { handle, terminal, sent } = openChat(t, gatewayUrl, [
    testRecorder(t, { amplitude: 0 }).command,
  ]);
  terminal.type('/voice ');
  terminal.send(ENTER);
  await waitForScreen(handle, /no signal — check default mic/u, 300);
  terminal.type('draft');
  terminal.send(ENTER);
  assert.match(await waitForScreen(handle, /No speech was detected/u, 200), /draft/u);
  assert.deepEqual(sent, []);

  const suggestions = await createChatSlashAutocompleteProvider().getSuggestions(['/vo'], 0, 3, {
    signal: new AbortController().signal,
  });
  assert.deepEqual(
    suggestions?.items.map(({ value }) => value),
    ['voice'],
  );
});

test('a missing recorder and a refused upload are reported, and the draft stays', async (t) => {
  const { gatewayUrl } = await speechServer(t, (res) =>
    sendRefusal(res, 503, 'Gateway voice dictation is disabled.'),
  );
  const missing = openChat(t, gatewayUrl, [{ bin: 'farmslot-no-such-recorder', args: [] }]);
  missing.terminal.type('draft');
  missing.terminal.send(ALT_V);
  const notice = await waitForScreen(missing.handle, /No audio recorder found/u);
  assert.match(notice, /brew install sox/u);
  assert.match(notice, /draft/u);

  const refused = openChat(t, gatewayUrl, [testRecorder(t).command]);
  refused.terminal.type('draft');
  refused.terminal.send(ALT_V);
  await waitForScreen(refused.handle, /● REC 0:0[1-9]/u, 200);
  refused.terminal.send(ALT_V);
  assert.match(await waitForScreen(refused.handle, /dictation is disabled/u, 200), /draft/u);
});

test('the gateway limits the recording, and ends it when voice is disabled', async (t) => {
  const { gatewayUrl, requests } = await speechServer(t, (res) => sendTranscript(res, 'in time'));
  const limited = openChat(t, gatewayUrl, [testRecorder(t).command], {
    enabled: true,
    maxBytes: 44 + 2 * 32_000,
  });
  limited.terminal.send(ALT_V);
  await waitForScreen(limited.handle, /● REC 0:01 \/ 0:02/u, 200);
  await waitForScreen(limited.handle, /in time/u, 200);
  assert.equal(requests[0]?.body.length, 44 + 2 * 32_000);

  const source = testRecorder(t);
  const disabled = openChat(t, gatewayUrl, [source.command], { enabled: false });
  disabled.terminal.type('draft');
  disabled.terminal.send(ALT_V);
  assert.match(await waitForScreen(disabled.handle, /disabled on this gateway/u, 200), /draft/u);
  assert.equal(requests.length, 1);
});

test('Alt+V does nothing while the transcript search or the picker owns the keys', async (t) => {
  const { gatewayUrl } = await speechServer(t, (res) => sendTranscript(res, 'x'));
  const { handle, terminal } = openChat(t, gatewayUrl, [testRecorder(t).command]);
  await waitForScreen(handle, /lead/u);
  const overlay = handle.tui.showOverlay({ render: () => ['search'], invalidate: () => undefined });
  assert.equal(handle.tui.hasOverlay(), true);
  terminal.send(ALT_V);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.doesNotMatch(screenText(handle), /● REC/u);
  overlay.hide();
  terminal.send(ESCAPE); // To the picker.
  terminal.send(ALT_V);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.doesNotMatch(screenText(handle), /● REC/u);
});

test('Ctrl+C, SIGTERM and detach leave no recorder behind', async (t) => {
  const { gatewayUrl } = await speechServer(t, (res) => sendTranscript(res, 'x'));
  for (const leave of ['ctrl+c', 'SIGTERM', 'SIGINT', 'detach'] as const) {
    const source = testRecorder(t);
    const { handle, terminal } = openChat(t, gatewayUrl, [source.command]);
    terminal.send(ALT_V);
    const pid = await source.pid();
    if (leave === 'ctrl+c') terminal.send('\x03');
    else if (leave === 'detach') handle.detach();
    else process.emit(leave);
    await handle.done;
    assert.equal(isAlive(pid), false, `after ${leave}`);
  }
});
