import {
  formatChoiceCardReply,
  Methods,
  type NativeCommandReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
  validateInteractiveCard,
} from '@farmslot/protocol';

import type { NativeSessionFixture } from '../components/chat/native-session-view.js';
import type { NativeSessionApi } from '../components/chat/native-workspace.js';

const rollout = {
  kind: 'choice',
  id: 'rollout',
  title: 'Pick rollout',
  questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }, { label: 'Fleet' }] }],
};

/**
 * `#dev/native-session?replay=chat-ux`: a running turn inside a long Bash call, a choice card
 * reissued with the same id whose reply waits in the queue behind another client's message, a
 * steered message the runner has not accepted yet (Runner accepts steer plays the acceptance), and running, finished and failed subagents on a node that
 * predates subagent reads. Seeds only the dev fixture namespace. No live gateway calls.
 */
export type NativeChatUxFixture = NativeSessionApi &
  NativeSessionFixture & {
    /** Plays the runner taking the steered message in, as `command.accepted` reports it. */
    acceptSteer(): void;
  };

export function createNativeChatUxFixture(base: NativeSessionInfo): NativeChatUxFixture {
  const session: NativeSessionInfo = {
    ...base,
    id: 'fixture-chat-ux',
    state: 'running',
    capabilities: { ...base.capabilities, steer: true },
  };
  const model = session.model ?? '';
  localStorage.setItem('farmslot-native:fixture:selected', session.id);
  const card = validateInteractiveCard(rollout);
  const reply = card?.kind === 'choice' ? formatChoiceCardReply(card, { track: ['Canary'] }) : '';
  const cardText = ['```farmslot-card', JSON.stringify(rollout), '```', ''].join('\n');
  let sequence = 0;
  const event = (type: NativeSessionEvent['type'], extra: Partial<NativeSessionEvent> = {}) => ({
    sessionId: session.id,
    generation: session.generation,
    sequence: ++sequence,
    at: `2026-12-17T10:00:${String(sequence).padStart(2, '0')}Z`,
    type,
    ...extra,
  });
  const subagent = (id: string, type: NativeSessionEvent['type']) =>
    event(type, { nativeId: id, subagent: { id, label: id } });
  const events: NativeSessionEvent[] = [
    event('command.submitted', { commandId: 'start', text: 'Plan the rollout.' }),
    event('turn.started', { commandId: 'start' }),
    event('text.delta', {
      commandId: 'start',
      text: `Choose a track.\n\n${cardText}`,
    }),
    subagent('reviewer-live', 'subagent.started'),
    subagent('docs-done', 'subagent.started'),
    subagent('docs-done', 'subagent.completed'),
    subagent('lint-failed', 'subagent.started'),
    subagent('lint-failed', 'subagent.failed'),
    event('tool.started', { commandId: 'start', nativeId: 'read', tool: { name: 'Read' } }),
    event('tool.completed', { commandId: 'start', nativeId: 'read', tool: { name: 'Read' } }),
    event('text.delta', {
      commandId: 'start',
      text: `Still need the track.\n\n${cardText}`,
    }),
    event('tool.started', {
      nativeId: 'sleep',
      tool: { name: 'Bash', input: { command: 'sleep 590' } },
    }),
    event('command.submitted', {
      commandId: 'steered',
      text: 'Also check the logs.',
      data: { directSteer: true },
    }),
  ];
  const receipt = (commandId: string, extra: Partial<NativeCommandReceipt>) => ({
    generation: session.generation,
    commandId,
    state: 'pending' as const,
    submitted: false,
    accepted: false,
    ...extra,
  });
  const commands: NativeCommandReceipt[] = [
    receipt('other-client', { queued: true, text: 'Follow-up from another client' }),
    receipt('card-reply', { queued: true, text: reply }),
    receipt('steered', { state: 'unknown', submitted: true, steered: true }),
  ];
  return {
    acceptSteer() {
      commands[2] = { ...commands[2]!, accepted: true, state: 'accepted' };
      events.push(event('command.accepted', { commandId: 'steered' }));
    },
    async catalog() {
      return {
        runners: [
          {
            runner: session.runner,
            models: [model],
            defaultModel: model,
            modes: ['default'],
          },
        ],
        contexts: [{ cwd: session.cwd, label: 'Chat UX fixture' }],
      };
    },
    async list() {
      return { sessions: [session] };
    },
    async read({ after = 0 }) {
      return {
        session,
        cursor: sequence,
        hasMore: false,
        pendingRequests: [],
        commands,
        events: events.filter((item) => item.sequence > after),
      };
    },
    async request(method) {
      // A node on an older runtime rejects subagent reads exactly like this.
      if (method === Methods.NATIVE_SESSION_SUBAGENT_READ)
        throw new Error('Unknown native session method');
      throw new Error('Chat UX preview accepts reads only; use a live session to send.');
    },
  };
}
