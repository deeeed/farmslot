import type { Command } from 'commander';

import {
  Methods,
  type NativeSessionContinueWorkerParams,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';

import { summarizeChatSession } from './chat-summary.js';

export function registerChatContinue(chat: Command) {
  chat
    .command('continue <runId>')
    .description('Continue a completed native worker conversation in a new chat')
    .option('--context <id>', 'Select an exact worker context')
    .action(async (runId: string, opts: { context?: string }, cmd: Command) => {
      const { output, client } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const params: NativeSessionContinueWorkerParams = { runId, contextId: opts.context };
        const { session } = await client.call<{ session: NativeSessionInfo }>(
          Methods.NATIVE_SESSION_CONTINUE_WORKER,
          params,
        );
        if (emit.machine) emit.ok({ session: summarizeChatSession(session) });
        else output.write(`Continue with: farmslot chat ${session.id}\n`);
      } catch (error) {
        emit.fail(error);
      }
    });
}
