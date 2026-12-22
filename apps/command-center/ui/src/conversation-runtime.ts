import type {
  NativeConversationRuntime,
  NativeConversationRuntimeSource,
} from '@farmslot/protocol/client-cache';

let installed: NativeConversationRuntime | undefined;

/** Called by conversation-runtime-bundle.ts, which the modules that read conversations import. */
export function installConversationRuntime(runtime: NativeConversationRuntime): void {
  installed = runtime;
}

/**
 * The resource cache's transcript code. The fleet page never opens a conversation, so it loads
 * with the first view that does instead of with the shell.
 */
export const lazyConversationRuntime: NativeConversationRuntimeSource = {
  current: () => installed,
  load: () => import('./conversation-runtime-bundle.js').then((bundle) => bundle.runtime),
};
