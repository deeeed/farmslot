import type {
  createNativeConversationCache,
  NativeConversationCache,
} from '../native-conversation.js';
import type { readNativeHistory } from '../native-history-read.js';

import type { ContentStoreController } from './content-store.js';
import type { CacheMetricsController } from './metrics.js';
import type { CacheNotifier } from './notifications.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import type { CacheState } from './types.js';

export type NativeConversationsController = ReturnType<typeof createNativeConversationCache>;

/** The transcript code of a cache, apart from the cache so a client can load it on first use. */
export interface NativeConversationRuntime {
  createConversations(
    state: CacheState,
    metrics: CacheMetricsController,
    notifier: CacheNotifier,
    lifecycle: StoreLifecycleController,
    contentStore: ContentStoreController,
  ): NativeConversationsController;
  readHistory: typeof readNativeHistory;
}

export interface NativeConversationRuntimeSource {
  /** The runtime when its code is already here. */
  current(): NativeConversationRuntime | undefined;
  load(): Promise<NativeConversationRuntime>;
}

export interface ConversationsBinding extends Pick<
  NativeConversationsController,
  'connectionChanged' | 'resourcesChanged' | 'dispose'
> {
  /** Undefined until the runtime is loaded; the views that read conversations bring it. */
  readonly api: NativeConversationCache | undefined;
}

/**
 * Binds the conversations of one cache once their runtime is available. Until then no conversation
 * can be open, so the only events a later controller must learn of are the ones that still hold:
 * a store deletion that admits no conversation until the next connection, and disposal.
 */
export function bindConversations(
  source: NativeConversationRuntimeSource,
  create: (runtime: NativeConversationRuntime) => NativeConversationsController,
): ConversationsBinding {
  let controller: NativeConversationsController | undefined;
  let admitted = true;
  let disposed = false;
  const bind = (): NativeConversationsController | undefined => {
    if (controller) return controller;
    const runtime = source.current();
    if (!runtime) return undefined;
    controller = create(runtime);
    if (!admitted) controller.connectionChanged(true, false);
    // Nothing is open or saved yet, so this settles at once; it only refuses later observers.
    if (disposed) void controller.dispose(true);
    return controller;
  };
  bind();
  return {
    get api() {
      return bind()?.api;
    },
    connectionChanged(withdraw, resume = true) {
      admitted = resume;
      controller?.connectionChanged(withdraw, resume);
    },
    resourcesChanged: (payload) => controller?.resourcesChanged(payload),
    async dispose(withdraw) {
      disposed = true;
      await controller?.dispose(withdraw);
    },
  };
}
