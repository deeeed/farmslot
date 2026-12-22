import { nativeConversationRuntime } from '@farmslot/protocol/client-cache';

import { installConversationRuntime } from './conversation-runtime.js';

// Import this module for its effect wherever code observes or reads a conversation, so the cache
// has its transcript code before that code runs.
installConversationRuntime(nativeConversationRuntime);

export const runtime = nativeConversationRuntime;
