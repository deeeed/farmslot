import { bundledConversationRuntime } from './cache/conversations.js';
import { createResourceCacheCore } from './cache/core.js';
import { readRefused } from './cache/types.js';
import type { GatewayResourceCache, GatewayResourceCacheOptions } from './types.js';

export { readRefused };

/** A resource cache that ships its conversation runtime. */
export function createGatewayResourceCache(
  options: GatewayResourceCacheOptions,
): GatewayResourceCache {
  return createResourceCacheCore({ ...options, conversationRuntime: bundledConversationRuntime });
}
