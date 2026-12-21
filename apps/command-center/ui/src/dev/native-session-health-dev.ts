import type { NativeSessionInfo, NativeSessionReadResult } from '@farmslot/protocol';

import type { NativeSessionFixture } from '../components/chat/native-session-view.js';
import type { NativeSessionApi } from '../components/chat/native-workspace.js';

const MIB = 1024 * 1024;

/**
 * `#dev/native-session?replay=health` (a compacting session whose log passed the warn line while
 * context is healthy: the quiet pill) and `replay=health-critical` (a 200 MB log on a runner that
 * cannot compact: the expanded red strip).
 */
export function createNativeHealthFixture(
  base: NativeSessionInfo,
  variant: 'warn' | 'critical',
  fallback: NativeSessionApi & NativeSessionFixture,
): NativeSessionApi & NativeSessionFixture {
  const session: NativeSessionInfo = {
    ...base,
    id: `fixture-health-${variant}`,
    state: 'idle',
    hostPid: 1,
    turnCount: 412,
    journalBytes: (variant === 'critical' ? 200 : 60) * MIB,
    startedAt: new Date(Date.now() - 30 * 3_600_000).toISOString(),
    capabilities: { ...base.capabilities, contextCompaction: variant === 'warn' },
  };
  localStorage.setItem('farmslot-native:fixture:selected', session.id);
  const page: NativeSessionReadResult = {
    session,
    cursor: 0,
    hasMore: false,
    commands: [],
    pendingRequests: [],
    events: [],
  };
  return {
    ...fallback,
    async list() {
      return { sessions: [session] };
    },
    async read() {
      return page;
    },
  };
}
