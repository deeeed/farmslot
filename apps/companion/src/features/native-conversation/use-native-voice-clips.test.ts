import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import type { VoiceClip } from '../voice-clips/voice-clip';
import {
  createTestVoiceClips,
  flush,
  TEST_CLIP_OWNER,
  TEST_RECORDING,
} from '../voice-clips/voice-clips.fixtures';

import type { useNativeVoiceClips } from './use-native-voice-clips';
import type { VoiceSendOutcome } from './voice-send-outcome';

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });

const connection = {
  status: 'connected',
  activeProfileId: TEST_CLIP_OWNER.gatewayKey,
  gatewayUrl: 'ws://gateway',
  principalId: TEST_CLIP_OWNER.principalId,
};
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: (select: (state: typeof connection) => unknown) => select(connection),
  },
});
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: { getItem: async () => null, setItem: async () => undefined },
});
mock.module('../voice-clips/components/VoiceClipCell', { namedExports: {} });
let answers: string[] = [];
const { store, removed } = createTestVoiceClips({
  transcribeOnGateway: async () => {
    const transcript = answers.shift();
    return transcript
      ? { status: 'transcript_ready', transcript, message: '' }
      : { status: 'error', transcript: '', message: 'Failed to connect' };
  },
});
mock.module('../voice-clips/voice-clips', { namedExports: { voiceClips: store } });

type Params = Parameters<typeof useNativeVoiceClips>[0];

async function withConversation(
  run: (app: {
    show: (scope: string, vm?: Partial<Params['vm']>) => Promise<void>;
    current: () => ReturnType<typeof useNativeVoiceClips>;
    sent: VoiceClip[];
    drafts: string[];
    restored: unknown[];
    dropped: string[];
    failSaves: (fail: boolean) => void;
    answerSend: (outcome: VoiceSendOutcome) => void;
  }) => Promise<void>,
) {
  const { useNativeVoiceClips: useClips } = await import('./use-native-voice-clips');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const sent: VoiceClip[] = [];
  const drafts: string[] = [];
  const restored: unknown[] = [];
  const dropped: string[] = [];
  let saveFails = false;
  let outcome: VoiceSendOutcome = { status: 'sent' };
  let result!: ReturnType<typeof useNativeVoiceClips>;
  const actions: Params['actions'] = {
    sendVoice: async (clip: VoiceClip) => {
      sent.push(clip);
      return outcome;
    },
    addVoiceText: (clip: VoiceClip) => void drafts.push(clip.transcript ?? ''),
    voiceOutboxKey: () => 'this-route',
    saveVoiceText: async () => {
      if (saveFails) throw new Error('disk full');
    },
    dropVoiceCommand: async (clip: VoiceClip) => void dropped.push(clip.commandId),
    restoreFromVoice: (held: unknown) => void restored.push(held),
  };
  const Host = ({ scope, vm }: { scope: string; vm: Params['vm'] }) => {
    result = useClips({ vm, actions, sessionScope: scope, selected: true });
    return null;
  };
  try {
    await run({
      show: (scope, vm) =>
        act(async () => {
          root.render(
            React.createElement(Host, {
              scope,
              vm: {
                events: [],
                commands: [],
                writable: true,
                canSendInput: true,
                busy: false,
                ...vm,
              },
            }),
          );
          await flush();
        }),
      current: () => result,
      sent,
      drafts,
      restored,
      dropped,
      failSaves: (fail) => (saveFails = fail),
      answerSend: (next) => (outcome = next),
    });
  } finally {
    await act(async () => root.unmount());
    dom.restore();
    for (const clip of store.getSnapshot()) store.discard(clip.id);
    await store.settled();
    removed.length = 0;
    answers = [];
  }
}
const add = (change: object = {}) =>
  act(async () => {
    await store.add({ ...TEST_RECORDING, ...change });
    await flush();
  });
const HERE = TEST_CLIP_OWNER.scope;

test('a transcribed clip is sent once, and its recording deleted only after the send succeeded', async () => {
  await withConversation(async ({ show, current, sent, answerSend }) => {
    await show(HERE);
    answers = ['ship it'];
    answerSend({ status: 'failed', error: 'Not confirmed', rejected: false });
    await add();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.transcript, 'ship it');
    assert.deepEqual(sent[0]!.outboxKeys, ['this-route']);
    const [clip] = store.getSnapshot();
    assert.deepEqual([clip?.stage, clip?.error], ['failed', 'Not confirmed']);
    assert.equal(current().clipIds, clip!.id);
    assert.deepEqual(removed, []);

    answerSend({ status: 'sent' });
    await act(async () => {
      store.retry(clip!.id);
      await flush();
    });
    assert.equal(sent.length, 2, 'no second upload: the text is known');
    assert.equal(sent[1]!.commandId, sent[0]!.commandId, 'the same command, so never twice');
    assert.equal(current().clipIds, '');
    assert.deepEqual(removed, [TEST_RECORDING.fileUri]);
  });
});

test('a failed clip stays with its conversation while another one is shown', async () => {
  await withConversation(async ({ show, current }) => {
    await show(HERE);
    await add();
    const id = store.getSnapshot()[0]!.id;
    await show('local:other-session');
    assert.equal(current().clipIds, '');
    await show(HERE);
    assert.equal(current().clipIds, id);
    assert.equal(current().cells.clips[0]?.stage, 'failed');
    assert.deepEqual(removed, []);
  });
});

test('a clip transcribed while its conversation is away waits for it', async () => {
  await withConversation(async ({ show, sent }) => {
    await show('local:other-session');
    answers = ['for the first one'];
    await add();
    assert.equal(sent.length, 0);
    await show(HERE);
    assert.equal(sent.length, 1);
  });
});

test('clips go out in the order they were spoken, and a failed one holds up none', async () => {
  await withConversation(async ({ show, sent }) => {
    await show(HERE, { canSendInput: false });
    answers = ['one', '', 'three'];
    await add();
    await add();
    await add();
    assert.equal(sent.length, 0);
    await show(HERE);
    assert.deepEqual(
      sent.map((clip) => clip.transcript),
      ['one', 'three'],
    );
  });
});

test('a recording for the draft is kept until the draft is saved', async () => {
  await withConversation(async ({ show, sent, drafts, failSaves }) => {
    await show(HERE);
    answers = ['and spoken'];
    failSaves(true);
    await add({ intent: 'draft' });
    const [clip] = store.getSnapshot();
    assert.match(clip?.error ?? '', /could not be saved: disk full/);
    assert.equal(clip?.textAdded, true, 'so the draft can tell a repeat');
    assert.deepEqual(removed, []);
    failSaves(false);
    await act(async () => {
      store.retry(clip!.id);
      await flush();
    });
    assert.deepEqual([sent.length, drafts], [0, ['and spoken', 'and spoken']]);
    assert.deepEqual([store.getSnapshot(), removed], [[], [TEST_RECORDING.fileUri]]);
  });
});

test('only proof that the agent has the message ends its clip', async () => {
  await withConversation(async ({ show, current, sent, answerSend }) => {
    await show(HERE);
    const receipt = (commandId: string, change: object) => ({
      commandId,
      generation: 'g',
      state: 'pending' as const,
      submitted: true,
      accepted: false,
      ...change,
    });
    answers = ['first', 'second'];
    answerSend({ status: 'unconfirmed' });
    await add();
    const first = store.getSnapshot()[0]!;
    assert.equal(first.stage, 'unconfirmed');
    await show(HERE, { commands: [receipt(first.commandId, {})] });
    assert.deepEqual(removed, [], 'submitted is not accepted');

    // The agent refused it: the clip can go out again, as a new command.
    await show(HERE, { commands: [receipt(first.commandId, { state: 'failed' })] });
    const refused = store.getSnapshot()[0]!;
    assert.equal(refused.stage, 'failed');
    assert.notEqual(refused.commandId, first.commandId);
    assert.deepEqual(removed, []);
    await act(async () => {
      store.retry(refused.id);
      await flush();
    });
    assert.equal(sent.at(-1)?.commandId, refused.commandId);
    await show(HERE, { commands: [receipt(refused.commandId, { accepted: true })] });
    assert.equal(current().clipIds, '');
    assert.deepEqual(removed, [TEST_RECORDING.fileUri]);
  });
});

test('Discard gives back what the composer held; a message that did arrive ends its clip', async () => {
  await withConversation(async ({ show, current, restored, dropped, answerSend }) => {
    const held = { draft: 'typed first', pastes: [], files: [] };
    await show(HERE);
    await add({ held });
    const discarded = store.getSnapshot()[0]!;
    await act(async () => current().cells.onDiscard(discarded.id));
    assert.deepEqual(restored, [held]);
    assert.deepEqual(dropped, [discarded.commandId], 'and its copy in the saved outbox');
    assert.deepEqual(store.getSnapshot(), []);

    answers = ['arrived'];
    answerSend({ status: 'failed', error: 'No answer', rejected: false });
    await add();
    const { commandId } = store.getSnapshot()[0]!;
    const receipt = {
      commandId,
      generation: 'g',
      state: 'completed' as const,
      submitted: true,
      accepted: true,
    };
    await show(HERE, { commands: [receipt] });
    assert.deepEqual(store.getSnapshot(), []);
  });
});
